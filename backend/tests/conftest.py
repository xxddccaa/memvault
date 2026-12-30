from __future__ import annotations

import asyncio
import ipaddress
import math
import os
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from alembic.config import Config
from asgi_lifespan import LifespanManager
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncConnection, create_async_engine
from sqlalchemy.pool import NullPool

from alembic import command
from app.config import Settings, normalize_async_database_url
from app.main import create_app
from app.services.embedding import EmbeddingClient

BACKEND_DIR = Path(__file__).resolve().parent.parent
TEST_SECRET_KEY = "test-secret-key-for-memvault-at-least-32-chars"
EMBED_DIM = int(os.environ.get("MEMVAULT_EMBED_DIM", "1024"))
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _canonical_db_target(raw_url: str, *, label: str) -> tuple[str, int, str]:
    normalized = normalize_async_database_url(raw_url)
    try:
        parsed = make_url(normalized)
    except Exception as exc:
        raise RuntimeError(f"{label} is not a valid database URL") from exc
    if not parsed.drivername.startswith("postgresql"):
        raise RuntimeError(f"{label} must use a PostgreSQL URL scheme")
    host = (parsed.host or "").strip().lower()
    db_name = (parsed.database or "").strip()
    if not db_name:
        raise RuntimeError(f"{label} must specify a database name")
    port = parsed.port or 5432
    canonical_host = "loopback" if host in _LOOPBACK_HOSTS else host
    return canonical_host, port, db_name


def _is_dedicated_test_db_name(db_name: str) -> bool:
    lowered = db_name.lower()
    return lowered == "test" or lowered.startswith("test_") or lowered.endswith("_test")


def _validate_test_database_url(
    raw_test_url: str,
    raw_business_url: str | None = None,
) -> tuple[str, str]:
    """Validate test DB URL without echoing credentials or full DSNs."""
    cleaned = raw_test_url.strip()
    if not cleaned:
        raise RuntimeError("MEMVAULT_TEST_DATABASE_URL must be set to run pytest")

    test_url = normalize_async_database_url(cleaned)
    test_host, test_port, test_db = _canonical_db_target(
        test_url,
        label="MEMVAULT_TEST_DATABASE_URL",
    )
    if test_host != "loopback":
        raise RuntimeError(
            "Refusing to run destructive test fixtures against non-loopback host "
            f"for db={test_db!r}"
        )
    if not _is_dedicated_test_db_name(test_db):
        raise RuntimeError(
            f"Refusing to run destructive test fixtures against non-test database {test_db!r}"
        )
    if raw_business_url and raw_business_url.strip():
        biz_target = _canonical_db_target(raw_business_url, label="MEMVAULT_DATABASE_URL")
        if (test_host, test_port, test_db) == biz_target:
            raise RuntimeError(
                f"Refusing to run pytest: MEMVAULT_TEST_DATABASE_URL targets the same database "
                f"as MEMVAULT_DATABASE_URL ({test_db!r})"
            )
    return test_url, test_db


async def _verify_live_test_connection(
    conn: AsyncConnection,
    expected_db_name: str,
    *,
    require_installed_extensions: bool,
) -> None:
    row = (
        await conn.execute(
            text(
                "SELECT current_database(), "
                "current_setting('server_version_num')::int, "
                "inet_server_addr()::text"
            )
        )
    ).one()
    actual_db, server_version_num, server_addr = row[0], int(row[1]), row[2]
    if actual_db != expected_db_name or not _is_dedicated_test_db_name(str(actual_db)):
        raise RuntimeError(
            f"Connected database {actual_db!r} does not match expected test DB {expected_db_name!r}"
        )
    if not (170000 <= server_version_num < 180000):
        raise RuntimeError(
            f"Expected PostgreSQL 17 test server, got version_num={server_version_num}"
        )
    if server_addr is not None:
        addr = ipaddress.ip_interface(server_addr).ip
        # Port-forwarded local Docker containers (e.g. GitHub Actions postgres service)
        # report their RFC1918 bridge address via inet_server_addr() even when reached on 127.0.0.1.
        if not (addr.is_loopback or addr.is_private):
            raise RuntimeError("Refusing to touch non-local PostgreSQL server address")

    ext_table = "pg_extension" if require_installed_extensions else "pg_available_extensions"
    ext_col = "extname" if require_installed_extensions else "name"
    found = set(
        (
            await conn.execute(
                text(
                    f"SELECT {ext_col} FROM {ext_table} "
                    f"WHERE {ext_col} IN ('vector', 'pg_trgm')"
                )
            )
        )
        .scalars()
        .all()
    )
    missing = sorted({"vector", "pg_trgm"} - found)
    if missing:
        raise RuntimeError(
            f"Test database {actual_db!r} is missing required extension(s): {', '.join(missing)}"
        )


def _get_validated_test_database() -> tuple[str, str]:
    return _validate_test_database_url(
        os.environ.get("MEMVAULT_TEST_DATABASE_URL", ""),
        os.environ.get("MEMVAULT_DATABASE_URL"),
    )


def _get_test_database_url() -> str:
    url, _ = _get_validated_test_database()
    return url


def make_basis_vector(
    indices_and_weights: list[tuple[int, float]], dim: int = EMBED_DIM
) -> list[float]:
    vec = [0.0] * dim
    for idx, weight in indices_and_weights:
        vec[idx % dim] += weight
    norm = math.sqrt(sum(v * v for v in vec))
    if norm == 0.0:
        return vec
    return [v / norm for v in vec]


# Topic clusters mapped to orthogonal basis axes so tests get deterministic cosine geometry.
_TOPIC_AXES: list[tuple[int, tuple[str, ...]]] = [
    (0, ("proxy", "代理", "7890", "network", "http_proxy")),
    (10, ("csp", "sandbox", "预览沙箱", "acme-web", "iframe", "security-policy")),
    (20, ("postgres", "pgvector", "hnsw", "database", "数据库", "trgm")),
    (30, ("mcp", "streamable", "bearer", "fastmcp", "token")),
    (40, ("deploy", "docker", "caddy", "nginx", "release")),
    (50, ("deploy-alt", "kubernetes", "helm")),
    (60, ("redis", "cache", "缓存")),
]


class FakeEmbeddingClient(EmbeddingClient):
    """Deterministic 1024-dim embedding stub with failure toggling for degradation tests."""

    def __init__(self, settings: Settings, *, failing: bool = False) -> None:
        super().__init__(settings)
        self.failing = failing
        self.calls: list[str] = []

    def _encode(self, value: str) -> list[float]:
        lowered = value.lower()
        weights: list[tuple[int, float]] = []
        for axis, keywords in _TOPIC_AXES:
            hits = sum(1 for kw in keywords if kw in lowered)
            if hits:
                weights.append((axis, float(hits)))
        if not weights:
            # Map unmatched text to a dedicated high-index axis orthogonal to all topic axes.
            bucket = 200 + (sum(ord(ch) for ch in lowered) % 700)
            weights.append((bucket, 1.0))
        return make_basis_vector(weights, dim=self.dim)

    async def embed_texts(self, texts: list[str]) -> list[list[float]] | None:
        self.calls.extend(texts)
        if self.failing:
            return None
        return [self._encode(item) for item in texts]


def make_test_settings(**overrides: Any) -> Settings:
    db_url = _get_test_database_url()
    params: dict[str, Any] = {
        "database_url": db_url,
        "test_database_url": db_url,
        "secret_key": TEST_SECRET_KEY,
        "embed_base_url": "http://127.0.0.1:18080/v1",
        "embed_api_key": "",
        "embed_model": "Qwen3-Embedding-0.6B",
        "embed_dim": EMBED_DIM,
        "allow_registration": True,
        "auth_rate_limit_per_min": 0,
        "cookie_secure": False,
        "public_url": "http://127.0.0.1:8200",
        "frontend_dist": str(BACKEND_DIR / "_nonexistent_dist"),
    }
    params.update(overrides)
    return Settings(**params)


async def _preflight_migration(db_url: str, expected_db: str) -> None:
    engine = create_async_engine(db_url, poolclass=NullPool)
    try:
        async with engine.connect() as conn:
            await _verify_live_test_connection(
                conn,
                expected_db,
                require_installed_extensions=False,
            )
    finally:
        await engine.dispose()


@pytest.fixture(scope="session", autouse=True)
def migrate_test_database() -> None:
    db_url, expected_db = _get_validated_test_database()
    asyncio.run(_preflight_migration(db_url, expected_db))
    cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_DIR / "alembic"))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "head")


@pytest_asyncio.fixture(autouse=True)
async def clean_database() -> AsyncIterator[None]:
    db_url, expected_db = _get_validated_test_database()
    engine = create_async_engine(db_url, poolclass=NullPool)
    try:
        async with engine.begin() as conn:
            await _verify_live_test_connection(
                conn,
                expected_db,
                require_installed_extensions=True,
            )
            await conn.execute(
                text(
                    "TRUNCATE TABLE mcp_audit_logs, memory_revisions, memories, api_tokens, "
                    "invite_codes, users RESTART IDENTITY CASCADE"
                )
            )
    finally:
        await engine.dispose()
    yield


@pytest.fixture
def fake_embed_client() -> FakeEmbeddingClient:
    return FakeEmbeddingClient(make_test_settings())


@pytest.fixture
def app_factory(
    fake_embed_client: FakeEmbeddingClient,
) -> Callable[..., tuple[FastAPI, FakeEmbeddingClient]]:
    def _factory(
        *,
        settings: Settings | None = None,
        embed_client: FakeEmbeddingClient | None = None,
    ) -> tuple[FastAPI, FakeEmbeddingClient]:
        cfg = settings or make_test_settings()
        client_stub = embed_client or fake_embed_client
        from app.deps import get_app_settings, get_embed_client

        app = create_app(
            settings=cfg,
            embed_client_provider=lambda: client_stub,
            database_url=_get_test_database_url(),
            use_null_pool=True,
        )
        app.dependency_overrides[get_app_settings] = lambda: cfg
        app.dependency_overrides[get_embed_client] = lambda: client_stub
        return app, client_stub

    return _factory


@pytest_asyncio.fixture
async def client(
    app_factory: Callable[..., tuple[FastAPI, FakeEmbeddingClient]],
) -> AsyncIterator[AsyncClient]:
    app, _ = app_factory()
    async with LifespanManager(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://127.0.0.1:8200",
        ) as ac:
            yield ac


async def register_user(
    client: AsyncClient,
    username: str,
    password: str = "StrongPass123!",
    invite_code: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {"username": username, "password": password}
    if invite_code is not None:
        payload["invite_code"] = invite_code
    resp = await client.post("/api/v1/auth/register", json=payload)
    assert resp.status_code == 201, resp.text
    return resp.json()["user"]


async def create_user_client(
    app: FastAPI,
    username: str,
    password: str = "StrongPass123!",
) -> tuple[AsyncClient, dict[str, Any]]:
    ac = AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200")
    conf = (await ac.get("/api/v1/auth/config")).json()
    if not conf["has_users"]:
        user = await register_user(ac, username, password)
        return ac, user

    from datetime import UTC, datetime

    from sqlalchemy import select

    from app.db import get_session_factory
    from app.models import InviteCode, User, new_invite_id
    from app.security import encrypt_invite_code, generate_invite_code

    plaintext, prefix, code_hash = generate_invite_code()
    async with get_session_factory()() as db:
        admin = (
            await db.execute(select(User).where(User.is_admin.is_(True)).limit(1))
        ).scalar_one_or_none()
        invite = InviteCode(
            id=new_invite_id(),
            created_by=admin.id if admin else None,
            note="test-helper",
            code_prefix=prefix,
            code_hash=code_hash,
            code_ciphertext=encrypt_invite_code(plaintext, TEST_SECRET_KEY),
            max_uses=1,
        )
        db.add(invite)
        await db.commit()

    reg = await ac.post(
        "/api/v1/auth/register",
        json={"username": username, "password": password, "invite_code": plaintext},
    )
    assert reg.status_code == 201, reg.text
    user_id = reg.json()["user"]["id"]

    async with get_session_factory()() as db:
        db_user = (await db.execute(select(User).where(User.id == user_id))).scalar_one()
        db_user.status = "active"
        db_user.approved_at = datetime.now(UTC)
        await db.commit()

    login = await ac.post(
        "/api/v1/auth/login",
        json={"username": username, "password": password},
    )
    assert login.status_code == 200, login.text
    return ac, login.json()["user"]
