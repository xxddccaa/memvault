from __future__ import annotations

import asyncio
import importlib
import json
import shlex
import traceback
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
import uvicorn
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app.config import Settings
from app.db import get_db
from app.security import decrypt_api_token, encrypt_api_token
from tests.conftest import (
    TEST_SECRET_KEY,
    _get_test_database_url,
    _validate_test_database_url,
    create_user_client,
    make_test_settings,
)


@pytest.mark.asyncio
async def test_healthz_reports_ok_and_embedding_config(client: AsyncClient) -> None:
    resp = await client.get("/healthz")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["db"] == "ok"
    assert body["embed_configured"] is True
    assert body["embed_model"] == "Qwen3-Embedding-0.6B"
    assert body["embed_dim"] == 1024


@pytest.mark.asyncio
async def test_healthz_returns_503_with_error_envelope_when_db_fails(app_factory) -> None:
    app, _ = app_factory()

    async def _broken_db():
        fake = AsyncMock(spec=AsyncSession)
        fake.execute.side_effect = RuntimeError("db down")
        yield fake

    app.dependency_overrides[get_db] = _broken_db
    async with LifespanManager(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://127.0.0.1:8200",
        ) as ac:
            resp = await ac.get("/healthz")
            assert resp.status_code == 503
            body = resp.json()
            assert body["status"] == "error"
            assert body["db"] == "error"
            assert body["error"]["code"] == "database_unavailable"
            assert body["error"]["message"] == "Database health check failed"


def test_missing_or_placeholder_config_fails_fast(monkeypatch: pytest.MonkeyPatch) -> None:
    placeholder_secret = "replace-with-a-random-string-at-least-32-chars-long"
    with pytest.raises(ValidationError) as exc_placeholder:
        Settings(
            database_url="postgresql+asyncpg://u:p@127.0.0.1:5432/memvault",
            secret_key=placeholder_secret,
        )
    placeholder_tb = "".join(traceback.format_exception(exc_placeholder.value))
    assert "secret_key" in placeholder_tb
    assert placeholder_secret not in placeholder_tb

    synth_dsn_pw = "syn-dsn-password-987654"
    synth_malformed_pw = "syn-malformed-pw-13579"
    synth_short_secret = "syn-short-key-24680"
    synth_valid_secret = "s" * 40

    with pytest.raises(ValidationError) as exc_scheme:
        Settings(
            database_url=f"mysql://user:{synth_dsn_pw}@127.0.0.1:3306/memvault",
            secret_key=synth_valid_secret,
        )
    scheme_tb = "".join(traceback.format_exception(exc_scheme.value))
    assert "database_url" in scheme_tb
    assert synth_dsn_pw not in scheme_tb
    assert synth_dsn_pw not in repr(exc_scheme.value)

    with pytest.raises(ValidationError) as exc_malformed:
        Settings(
            database_url=f"postgresql://user:{synth_malformed_pw}@[invalid/memvault",
            secret_key=synth_valid_secret,
        )
    malformed_tb = "".join(traceback.format_exception(exc_malformed.value))
    assert "database_url" in malformed_tb
    assert synth_malformed_pw not in malformed_tb

    with pytest.raises(ValidationError) as exc_short:
        Settings(
            database_url="postgresql+asyncpg://u:p@127.0.0.1:5432/memvault",
            secret_key=synth_short_secret,
        )
    short_tb = "".join(traceback.format_exception(exc_short.value))
    assert "secret_key" in short_tb
    assert synth_short_secret not in short_tb
    assert synth_short_secret not in repr(exc_short.value)

    monkeypatch.delenv("MEMVAULT_DATABASE_URL", raising=False)
    monkeypatch.delenv("MEMVAULT_SECRET_KEY", raising=False)
    import app.config as config_mod
    import app.main as main_mod

    config_mod.get_settings.cache_clear()
    reloaded = importlib.reload(main_mod)
    try:
        with pytest.raises(ValidationError):
            _ = reloaded.app

        monkeypatch.setenv(
            "MEMVAULT_DATABASE_URL",
            f"mysql://user:{synth_dsn_pw}@127.0.0.1:3306/memvault",
        )
        monkeypatch.setenv("MEMVAULT_SECRET_KEY", synth_short_secret)
        config_mod.get_settings.cache_clear()
        reloaded = importlib.reload(main_mod)
        with pytest.raises(ValidationError) as exc_app:
            _ = reloaded.app
        app_tb = "".join(traceback.format_exception(exc_app.value))
        assert "database_url" in app_tb
        assert "secret_key" in app_tb
        assert synth_dsn_pw not in app_tb
        assert synth_short_secret not in app_tb
        assert "input_value=" not in app_tb
    finally:
        config_mod.get_settings.cache_clear()


def test_test_database_url_guard_rejects_unsafe_targets_without_leaking_secrets() -> None:
    secret_pw = "super-secret-password-xyz"
    with pytest.raises(RuntimeError, match="must be set"):
        _validate_test_database_url("")

    with pytest.raises(RuntimeError, match="non-test database") as exc_non_test:
        _validate_test_database_url(f"postgresql+asyncpg://u:{secret_pw}@127.0.0.1:5432/memvault")
    assert secret_pw not in str(exc_non_test.value)

    with pytest.raises(RuntimeError, match="non-loopback") as exc_remote:
        _validate_test_database_url(
            f"postgresql+asyncpg://u:{secret_pw}@db.example.com:5432/memvault_test"
        )
    assert secret_pw not in str(exc_remote.value)

    with pytest.raises(RuntimeError, match="same database") as exc_same:
        _validate_test_database_url(
            f"postgresql+asyncpg://u:{secret_pw}@127.0.0.1:5432/memvault_test",
            f"postgresql://other:{secret_pw}@localhost:5432/memvault_test",
        )
    assert secret_pw not in str(exc_same.value)

def test_env_example_and_compose_do_not_reuse_placeholder_or_local_dsn() -> None:
    repo_root = Path(__file__).resolve().parent.parent.parent
    env_example = (repo_root / ".env.example").read_text(encoding="utf-8")
    assert "\nMEMVAULT_SECRET_KEY=\n" in f"\n{env_example}"
    assert "\nPOSTGRES_PASSWORD=\n" in f"\n{env_example}"
    assert "\nMEMVAULT_ALLOW_REGISTRATION=false\n" in f"\n{env_example}"
    assert "\nMEMVAULT_EMBED_SEND_DIMENSIONS=false\n" in f"\n{env_example}"
    assert "\nMEMVAULT_AUTH_RATE_LIMIT_PER_MIN=15\n" in f"\n{env_example}"

    compose = (repo_root / "deploy" / "docker-compose.yml").read_text(encoding="utf-8")
    assert "${MEMVAULT_DATABASE_URL" not in compose
    assert "${MEMVAULT_DOCKER_DATABASE_URL" in compose
    assert "${MEMVAULT_SECRET_KEY:?" in compose
    assert "${POSTGRES_PASSWORD:?" in compose


@pytest.mark.asyncio
async def test_bootstrap_registration_gate_and_auth_lifecycle(app_factory) -> None:
    cfg = make_test_settings(allow_registration=False)
    app, _ = app_factory(settings=cfg)
    async with LifespanManager(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://127.0.0.1:8200",
        ) as ac:
            # First user is always allowed even when ALLOW_REGISTRATION=false.
            conf = await ac.get("/api/v1/auth/config")
            assert conf.status_code == 200
            assert conf.json()["has_users"] is False
            assert conf.json()["registration_enabled"] is True

            # Weak password fails with standard error envelope.
            weak = await ac.post(
                "/api/v1/auth/register", json={"username": "alice", "password": "123"}
            )
            assert weak.status_code == 422
            assert weak.json()["error"]["code"] == "validation_error"

            reg1 = await ac.post(
                "/api/v1/auth/register",
                json={"username": "alice", "password": "StrongPassword1!"},
            )
            assert reg1.status_code == 201
            assert "mv_session=" in reg1.headers.get("set-cookie", "")
            assert "HttpOnly" in reg1.headers.get("set-cookie", "")
            user = reg1.json()["user"]
            assert user["id"].startswith("usr_")
            assert user["username"] == "alice"
            assert user["is_admin"] is True
            assert user["status"] == "active"
            assert reg1.json()["pending_approval"] is False

            # Second registration requires an invite code once the first admin exists.
            conf2 = await ac.get("/api/v1/auth/config")
            assert conf2.json()["has_users"] is True
            assert conf2.json()["registration_enabled"] is True
            assert conf2.json()["invite_required"] is True
            assert conf2.json()["approval_required"] is True

            reg2 = await ac.post(
                "/api/v1/auth/register",
                json={"username": "bob", "password": "StrongPassword2!"},
            )
            assert reg2.status_code == 403
            assert reg2.json()["error"]["code"] == "forbidden"

            me = await ac.get("/api/v1/auth/me")
            assert me.status_code == 200
            assert me.json()["user"]["id"] == user["id"]

            out = await ac.post("/api/v1/auth/logout")
            assert out.status_code == 204

            me_after = await ac.get("/api/v1/auth/me")
            assert me_after.status_code == 401
            assert me_after.json()["error"]["code"] == "unauthorized"

            bad_login = await ac.post(
                "/api/v1/auth/login",
                json={"username": "alice", "password": "WrongPassword!"},
            )
            assert bad_login.status_code == 401
            assert bad_login.json()["error"]["code"] == "unauthorized"

            good_login = await ac.post(
                "/api/v1/auth/login",
                json={"username": "alice", "password": "StrongPassword1!"},
            )
            assert good_login.status_code == 200
            assert good_login.json()["user"]["id"] == user["id"]


@pytest.mark.asyncio
async def test_duplicate_username_and_token_isolation(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice_client, _ = await create_user_client(app, "alice_tok")
        bob_client, _ = await create_user_client(app, "bob_tok")
        try:
            inv_resp = await alice_client.post(
                "/api/v1/admin/invites",
                json={"note": "dup-check", "max_uses": 1},
            )
            assert inv_resp.status_code == 201
            invite_id = inv_resp.json()["invite"]["id"]
            invite_code = inv_resp.json()["plaintext_code"]

            dup = await alice_client.post(
                "/api/v1/auth/register",
                json={
                    "username": "alice_tok",
                    "password": "AnotherPassword1!",
                    "invite_code": invite_code,
                },
            )
            assert dup.status_code == 409
            assert dup.json()["error"]["code"] == "username_exists"

            # A 409 username collision must not consume an invite code use.
            invites_after = (await alice_client.get("/api/v1/admin/invites")).json()["items"]
            matched = [item for item in invites_after if item["id"] == invite_id]
            assert len(matched) == 1
            assert matched[0]["used_count"] == 0

            created = await alice_client.post("/api/v1/tokens", json={"name": "mac-antigravity"})
            assert created.status_code == 201
            body = created.json()
            tok = body["token"]
            plaintext = body["plaintext_token"]
            assert tok["id"].startswith("tok_")
            assert tok["token_prefix"] == plaintext[:11]
            assert plaintext.startswith("mv_")
            assert len(plaintext.split("_", 2)[2]) == 32
            assert tok["call_count"] == 0
            assert tok["expires_at"] is None
            assert tok["is_expired"] is False
            assert tok["can_copy"] is True
            assert tok["revoked_at"] is None
            assert "token_ciphertext" not in tok
            assert "token_hash" not in tok

            listed = await alice_client.get("/api/v1/tokens")
            assert listed.status_code == 200
            assert len(listed.json()["items"]) == 1
            assert "plaintext_token" not in listed.json()["items"][0]
            assert "token_hash" not in listed.json()["items"][0]
            assert "token_ciphertext" not in listed.json()["items"][0]

            # Bob must not see, reveal, or revoke Alice's token.
            bob_list = await bob_client.get("/api/v1/tokens")
            assert bob_list.status_code == 200
            assert bob_list.json()["items"] == []

            bob_reveal = await bob_client.get(f"/api/v1/tokens/{tok['id']}/reveal")
            assert bob_reveal.status_code == 404
            assert bob_reveal.headers.get("cache-control") == "no-store"
            assert bob_reveal.json()["error"]["code"] == "not_found"

            bob_revoke = await bob_client.delete(f"/api/v1/tokens/{tok['id']}")
            assert bob_revoke.status_code == 404
            assert bob_revoke.json()["error"]["code"] == "not_found"

            revoked = await alice_client.delete(f"/api/v1/tokens/{tok['id']}")
            assert revoked.status_code == 200
            assert revoked.json()["token"]["revoked_at"] is not None
            assert revoked.json()["token"]["can_copy"] is False
        finally:
            await alice_client.aclose()
            await bob_client.aclose()


def test_encrypt_and_decrypt_api_token_roundtrip_and_failure_modes() -> None:
    plaintext = "mv_deadbeef_0123456789abcdef0123456789ab"
    key_a = "a" * 40
    key_b = "b" * 40

    ciphertext = encrypt_api_token(plaintext, key_a)
    assert ciphertext != plaintext
    assert plaintext not in ciphertext
    assert decrypt_api_token(ciphertext, key_a) == plaintext
    assert decrypt_api_token(ciphertext, key_b) is None
    assert decrypt_api_token("", key_a) is None
    assert decrypt_api_token("not-a-valid-fernet-token", key_a) is None
    assert decrypt_api_token("非ASCII密文", key_a) is None


@pytest.mark.asyncio
async def test_token_expiry_encrypted_storage_and_reveal_lifecycle(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice_client, _ = await create_user_client(app, "alice_exp")
        bob_client, _ = await create_user_client(app, "bob_exp")
        anon_client = AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200")
        engine = create_async_engine(_get_test_database_url(), poolclass=NullPool)
        try:
            # Reject invalid expires_in_days values.
            for bad_days in (0, -5, 3651, True):
                bad_resp = await alice_client.post(
                    "/api/v1/tokens", json={"name": "bad", "expires_in_days": bad_days}
                )
                assert bad_resp.status_code == 422, f"{bad_days!r} -> {bad_resp.status_code}"
                assert bad_resp.json()["error"]["code"] == "validation_error"

            # Create a token with a 30-day TTL and verify ciphertext is encrypted at rest.
            before = datetime.now(UTC)
            created_30 = await alice_client.post(
                "/api/v1/tokens", json={"name": "laptop-30d", "expires_in_days": 30}
            )
            after = datetime.now(UTC)
            assert created_30.status_code == 201
            tok_30 = created_30.json()["token"]
            plain_30 = created_30.json()["plaintext_token"]
            assert tok_30["is_expired"] is False
            assert tok_30["can_copy"] is True
            assert "token_ciphertext" not in tok_30
            assert "token_hash" not in tok_30
            exp_dt = datetime.fromisoformat(tok_30["expires_at"])
            assert before + timedelta(days=30) - timedelta(seconds=5) <= exp_dt
            assert exp_dt <= after + timedelta(days=30) + timedelta(seconds=5)

            async with engine.connect() as conn:
                row = (
                    await conn.execute(
                        text("SELECT token_ciphertext FROM api_tokens WHERE id = :tid"),
                        {"tid": tok_30["id"]},
                    )
                ).one()
            assert row[0] is not None
            assert plain_30 not in row[0]
            assert decrypt_api_token(row[0], TEST_SECRET_KEY) == plain_30

            # Reveal works repeatedly for the owner with Cache-Control: no-store.
            for _ in range(2):
                rev = await alice_client.get(f"/api/v1/tokens/{tok_30['id']}/reveal")
                assert rev.status_code == 200
                assert rev.headers.get("cache-control") == "no-store"
                assert rev.json() == {"id": tok_30["id"], "plaintext_token": plain_30}

            # Unauthenticated, nonexistent, and cross-tenant reveals are rejected.
            unauth = await anon_client.get(f"/api/v1/tokens/{tok_30['id']}/reveal")
            assert unauth.status_code == 401
            assert unauth.headers.get("cache-control") == "no-store"
            assert unauth.json()["error"]["code"] == "unauthorized"
            missing = await alice_client.get("/api/v1/tokens/tok_missing00/reveal")
            assert missing.status_code == 404
            assert missing.headers.get("cache-control") == "no-store"
            assert missing.json()["error"]["code"] == "not_found"
            cross = await bob_client.get(f"/api/v1/tokens/{tok_30['id']}/reveal")
            assert cross.status_code == 404
            assert cross.headers.get("cache-control") == "no-store"
            assert cross.json()["error"]["code"] == "not_found"

            # Expired token reports is_expired=True while retaining can_copy=True until revoked.
            async with engine.begin() as conn:
                await conn.execute(
                    text(
                        "UPDATE api_tokens SET expires_at = now() - interval '1 minute' "
                        "WHERE id = :tid"
                    ),
                    {"tid": tok_30["id"]},
                )
            listed_exp = await alice_client.get("/api/v1/tokens")
            item_exp = next(i for i in listed_exp.json()["items"] if i["id"] == tok_30["id"])
            assert item_exp["is_expired"] is True
            assert item_exp["can_copy"] is True

            # Revoke clears token_ciphertext and blocks future reveal with 409 token_not_copyable.
            revoked = await alice_client.delete(f"/api/v1/tokens/{tok_30['id']}")
            assert revoked.status_code == 200
            assert revoked.json()["token"]["can_copy"] is False
            async with engine.connect() as conn:
                cleared = (
                    await conn.execute(
                        text("SELECT token_ciphertext FROM api_tokens WHERE id = :tid"),
                        {"tid": tok_30["id"]},
                    )
                ).scalar_one()
            assert cleared is None
            rev_after_revoke = await alice_client.get(f"/api/v1/tokens/{tok_30['id']}/reveal")
            assert rev_after_revoke.status_code == 409
            assert rev_after_revoke.headers.get("cache-control") == "no-store"
            assert rev_after_revoke.json()["error"]["code"] == "token_not_copyable"

            # Legacy token missing ciphertext cannot be copied (can_copy=False, 409).
            legacy_resp = await alice_client.post("/api/v1/tokens", json={"name": "legacy-tok"})
            legacy_id = legacy_resp.json()["token"]["id"]
            async with engine.begin() as conn:
                await conn.execute(
                    text("UPDATE api_tokens SET token_ciphertext = NULL WHERE id = :tid"),
                    {"tid": legacy_id},
                )
            listed_leg = await alice_client.get("/api/v1/tokens")
            item_leg = next(i for i in listed_leg.json()["items"] if i["id"] == legacy_id)
            assert item_leg["can_copy"] is False
            rev_legacy = await alice_client.get(f"/api/v1/tokens/{legacy_id}/reveal")
            assert rev_legacy.status_code == 409
            assert rev_legacy.headers.get("cache-control") == "no-store"
            assert rev_legacy.json()["error"]["code"] == "token_not_copyable"

            # Corrupted ciphertext fails decryption and returns 409 token_not_copyable.
            corrupt_resp = await alice_client.post("/api/v1/tokens", json={"name": "corrupt-tok"})
            corrupt_id = corrupt_resp.json()["token"]["id"]
            async with engine.begin() as conn:
                await conn.execute(
                    text("UPDATE api_tokens SET token_ciphertext = 'corrupted' WHERE id = :tid"),
                    {"tid": corrupt_id},
                )
            rev_corrupt = await alice_client.get(f"/api/v1/tokens/{corrupt_id}/reveal")
            assert rev_corrupt.status_code == 409
            assert rev_corrupt.headers.get("cache-control") == "no-store"
            assert rev_corrupt.json()["error"]["code"] == "token_not_copyable"
        finally:
            await engine.dispose()
            await alice_client.aclose()
            await bob_client.aclose()
            await anon_client.aclose()


@pytest.mark.asyncio
async def test_auth_sliding_window_rate_limit_and_app_isolation(app_factory) -> None:
    # Default config ignores X-Forwarded-For so direct clients cannot bypass rate limiting.
    direct_cfg = make_test_settings(allow_registration=False, auth_rate_limit_per_min=2)
    direct_app, _ = app_factory(settings=direct_cfg)
    async with LifespanManager(direct_app):
        async with AsyncClient(
            transport=ASGITransport(app=direct_app, client=("198.51.100.7", 54321)),
            base_url="http://127.0.0.1:8200",
        ) as direct_client:
            d1 = await direct_client.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "203.0.113.10"},
            )
            assert d1.status_code == 401
            d2 = await direct_client.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "203.0.113.20"},
            )
            assert d2.status_code == 401
            d3 = await direct_client.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "203.0.113.30"},
            )
            assert d3.status_code == 429
            assert int(d3.headers["retry-after"]) >= 1

    # Invalid trusted_proxies entries fail fast on validation.
    with pytest.raises(ValidationError):
        make_test_settings(trusted_proxies="not-a-cidr")

    # Trusted proxy mode parses X-Forwarded-For right-to-left and still ignores untrusted peers.
    cfg = make_test_settings(
        allow_registration=False,
        auth_rate_limit_per_min=3,
        trusted_proxies="127.0.0.1,10.0.0.0/8",
    )
    app_a, _ = app_factory(settings=cfg)
    app_b, _ = app_factory(settings=cfg)
    async with LifespanManager(app_a), LifespanManager(app_b):
        async with (
            AsyncClient(
                transport=ASGITransport(app=app_a, client=("127.0.0.1", 50000)),
                base_url="http://127.0.0.1:8200",
            ) as client_a,
            AsyncClient(
                transport=ASGITransport(app=app_a, client=("192.0.2.50", 50001)),
                base_url="http://127.0.0.1:8200",
            ) as untrusted_peer,
            AsyncClient(
                transport=ASGITransport(app=app_b, client=("127.0.0.1", 50002)),
                base_url="http://127.0.0.1:8200",
            ) as client_b,
        ):
            # Leftmost spoofed IPs differ, but the rightmost untrusted hop is 203.0.113.10.
            headers_ip1_a = {"X-Forwarded-For": "198.51.100.1, 203.0.113.10, 10.0.0.1"}
            headers_ip1_b = {"X-Forwarded-For": "198.51.100.2, 203.0.113.10, 10.0.0.1"}
            headers_ip2 = {"X-Forwarded-For": "203.0.113.20"}

            # First 3 auth attempts (register + login mix) from IP1 pass the rate limit gate.
            r1 = await client_a.post(
                "/api/v1/auth/register",
                json={"username": "rl_user", "password": "StrongPassword1!"},
                headers=headers_ip1_a,
            )
            assert r1.status_code == 201
            r2 = await client_a.post(
                "/api/v1/auth/login",
                json={"username": "rl_user", "password": "WrongPassword1!"},
                headers=headers_ip1_b,
            )
            assert r2.status_code == 401
            r3 = await client_a.post(
                "/api/v1/auth/register",
                json={"username": "rl_blocked", "password": "StrongPassword1!"},
                headers=headers_ip1_a,
            )
            assert r3.status_code == 403

            # 4th attempt from IP1 is rejected with 429 and Retry-After header.
            r4 = await client_a.post(
                "/api/v1/auth/login",
                json={"username": "rl_user", "password": "StrongPassword1!"},
                headers=headers_ip1_b,
            )
            assert r4.status_code == 429
            assert r4.json() == {
                "error": {
                    "code": "rate_limited",
                    "message": "Too many authentication attempts, please try again later",
                }
            }
            assert int(r4.headers["retry-after"]) >= 1

            # Different forwarded IP has an independent bucket.
            other_ip = await client_a.post(
                "/api/v1/auth/login",
                json={"username": "rl_user", "password": "StrongPassword1!"},
                headers=headers_ip2,
            )
            assert other_ip.status_code == 200

            # Malformed X-Forwarded-For falls back to the trusted peer IP (127.0.0.1).
            for _ in range(3):
                mal = await client_a.post(
                    "/api/v1/auth/login",
                    json={"username": "nobody", "password": "WrongPassword1!"},
                    headers={"X-Forwarded-For": "not-an-ip"},
                )
                assert mal.status_code == 401
            mal_limited = await client_a.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "still-bad"},
            )
            assert mal_limited.status_code == 429

            # Untrusted peer cannot rotate buckets via spoofed X-Forwarded-For headers.
            for idx in range(3):
                u_resp = await untrusted_peer.post(
                    "/api/v1/auth/login",
                    json={"username": "nobody", "password": "WrongPassword1!"},
                    headers={"X-Forwarded-For": f"203.0.113.{50 + idx}"},
                )
                assert u_resp.status_code == 401
            u_limited = await untrusted_peer.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "203.0.113.99"},
            )
            assert u_limited.status_code == 429

            # Separate FastAPI app instance does not share rate limit buckets.
            other_app = await client_b.post(
                "/api/v1/auth/login",
                json={"username": "rl_user", "password": "StrongPassword1!"},
                headers=headers_ip1_a,
            )
            assert other_app.status_code == 200

    # auth_rate_limit_per_min=0 disables rate limiting completely.
    unlimited_cfg = make_test_settings(auth_rate_limit_per_min=0)
    app_u, _ = app_factory(settings=unlimited_cfg)
    async with LifespanManager(app_u):
        async with AsyncClient(
            transport=ASGITransport(app=app_u),
            base_url="http://127.0.0.1:8200",
        ) as client_u:
            for _ in range(20):
                resp = await client_u.post(
                    "/api/v1/auth/login",
                    json={"username": "nobody", "password": "WrongPassword1!"},
                    headers={"X-Forwarded-For": "203.0.113.99"},
                )
                assert resp.status_code == 401


@pytest.mark.asyncio
async def test_uvicorn_dockerfile_config_uses_single_trusted_proxy_layer(
    app_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    repo_root = Path(__file__).resolve().parent.parent.parent
    dockerfile_lines = (
        (repo_root / "deploy" / "Dockerfile").read_text(encoding="utf-8").splitlines()
    )
    cmd_line = next(line for line in dockerfile_lines if line.startswith("CMD "))
    cmd_args = json.loads(cmd_line.removeprefix("CMD ").strip())
    uvicorn_tokens = shlex.split(cmd_args[2].split("&&")[-1].strip())
    assert "--no-proxy-headers" in uvicorn_tokens
    proxy_headers = "--no-proxy-headers" not in uvicorn_tokens

    # Even when Uvicorn's own FORWARDED_ALLOW_IPS env var trusts loopback, the Dockerfile launch
    # disables ProxyHeadersMiddleware so MEMVAULT_TRUSTED_PROXIES is the sole trust config.
    monkeypatch.setenv("FORWARDED_ALLOW_IPS", "127.0.0.1,::1")

    empty_cfg = make_test_settings(
        allow_registration=False,
        auth_rate_limit_per_min=2,
        trusted_proxies="",
    )
    empty_app, _ = app_factory(settings=empty_cfg)
    empty_uv_cfg = uvicorn.Config(
        app=empty_app,
        host="0.0.0.0",
        port=8200,
        proxy_headers=proxy_headers,
    )
    empty_uv_cfg.load()
    assert not isinstance(empty_uv_cfg.loaded_app, ProxyHeadersMiddleware)

    async with LifespanManager(empty_app):
        async with (
            AsyncClient(
                transport=ASGITransport(app=empty_uv_cfg.loaded_app, client=("127.0.0.1", 50000)),
                base_url="http://127.0.0.1:8200",
            ) as loopback_client,
            AsyncClient(
                transport=ASGITransport(app=empty_uv_cfg.loaded_app, client=("172.18.0.1", 50001)),
                base_url="http://127.0.0.1:8200",
            ) as proxy_peer_client,
        ):
            for xff in ("203.0.113.10", "203.0.113.20"):
                resp = await loopback_client.post(
                    "/api/v1/auth/login",
                    json={"username": "nobody", "password": "WrongPassword1!"},
                    headers={"X-Forwarded-For": xff},
                )
                assert resp.status_code == 401
            loopback_limited = await loopback_client.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "203.0.113.30"},
            )
            assert loopback_limited.status_code == 429

            for xff in ("203.0.113.10", "203.0.113.20"):
                resp = await proxy_peer_client.post(
                    "/api/v1/auth/login",
                    json={"username": "nobody", "password": "WrongPassword1!"},
                    headers={"X-Forwarded-For": xff},
                )
                assert resp.status_code == 401
            shared_proxy_limited = await proxy_peer_client.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "203.0.113.30"},
            )
            assert shared_proxy_limited.status_code == 429

    # Explicit non-loopback proxy trust isolates forwarded clients behind that proxy while
    # keeping loopback untrusted unless explicitly listed in MEMVAULT_TRUSTED_PROXIES.
    trusted_cfg = make_test_settings(
        allow_registration=False,
        auth_rate_limit_per_min=2,
        trusted_proxies="172.18.0.1",
    )
    trusted_app, _ = app_factory(settings=trusted_cfg)
    trusted_uv_cfg = uvicorn.Config(
        app=trusted_app,
        host="0.0.0.0",
        port=8200,
        proxy_headers=proxy_headers,
    )
    trusted_uv_cfg.load()
    assert not isinstance(trusted_uv_cfg.loaded_app, ProxyHeadersMiddleware)

    async with LifespanManager(trusted_app):
        async with (
            AsyncClient(
                transport=ASGITransport(
                    app=trusted_uv_cfg.loaded_app,
                    client=("172.18.0.1", 50001),
                ),
                base_url="http://127.0.0.1:8200",
            ) as trusted_proxy,
            AsyncClient(
                transport=ASGITransport(
                    app=trusted_uv_cfg.loaded_app,
                    client=("127.0.0.1", 50002),
                ),
                base_url="http://127.0.0.1:8200",
            ) as untrusted_loopback,
        ):
            for xff in ("198.51.100.1, 203.0.113.10", "198.51.100.2, 203.0.113.10"):
                resp = await trusted_proxy.post(
                    "/api/v1/auth/login",
                    json={"username": "nobody", "password": "WrongPassword1!"},
                    headers={"X-Forwarded-For": xff},
                )
                assert resp.status_code == 401
            client_a_limited = await trusted_proxy.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "198.51.100.3, 203.0.113.10"},
            )
            assert client_a_limited.status_code == 429

            client_b = await trusted_proxy.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "203.0.113.20"},
            )
            assert client_b.status_code == 401

            for xff in ("203.0.113.40", "203.0.113.41"):
                resp = await untrusted_loopback.post(
                    "/api/v1/auth/login",
                    json={"username": "nobody", "password": "WrongPassword1!"},
                    headers={"X-Forwarded-For": xff},
                )
                assert resp.status_code == 401
            loopback_blocked = await untrusted_loopback.post(
                "/api/v1/auth/login",
                json={"username": "nobody", "password": "WrongPassword1!"},
                headers={"X-Forwarded-For": "203.0.113.42"},
            )
            assert loopback_blocked.status_code == 429


def test_cli_reset_password_updates_argon2_hash_and_validates_inputs(
    app_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    import app.cli as cli_mod
    import app.config as config_mod

    cfg = make_test_settings()
    test_db_url = _get_test_database_url()

    async def _seed_user(old_pw: str) -> None:
        app, _ = app_factory(settings=cfg)
        async with LifespanManager(app):
            ac, _ = await create_user_client(app, "cli_reset_user", password=old_pw)
            await ac.aclose()

    async def _verify_login(password: str, expected_status: int) -> None:
        app, _ = app_factory(settings=cfg)
        async with LifespanManager(app):
            async with AsyncClient(
                transport=ASGITransport(app=app),
                base_url="http://127.0.0.1:8200",
            ) as ac:
                resp = await ac.post(
                    "/api/v1/auth/login",
                    json={"username": "cli_reset_user", "password": password},
                )
                assert resp.status_code == expected_status

    def _run_cli(args: list[str]) -> int:
        with monkeypatch.context() as mp:
            mp.setenv("MEMVAULT_DATABASE_URL", test_db_url)
            mp.setenv("MEMVAULT_SECRET_KEY", TEST_SECRET_KEY)
            config_mod.get_settings.cache_clear()
            try:
                return cli_mod.main(args)
            finally:
                config_mod.get_settings.cache_clear()

    asyncio.run(_seed_user("OldPassword123!"))

    assert _run_cli(["reset-password", "cli_reset_user", "--password", "short"]) == 1
    assert _run_cli(["reset-password", "nonexistent_user", "--password", "ValidPass1!"]) == 1

    prompts = iter(["Mismatch123!", "Mismatch456!"])
    monkeypatch.setattr(cli_mod.getpass, "getpass", lambda _prompt: next(prompts))
    assert _run_cli(["reset-password", "cli_reset_user"]) == 1

    assert _run_cli(["reset-password", "cli_reset_user", "--password", "NewPassword456!"]) == 0
    asyncio.run(_verify_login("OldPassword123!", 401))
    asyncio.run(_verify_login("NewPassword456!", 200))

    # Interactive confirmation succeeds as well.
    prompts_ok = iter(["InteractivePass789!", "InteractivePass789!"])
    monkeypatch.setattr(cli_mod.getpass, "getpass", lambda _prompt: next(prompts_ok))
    assert _run_cli(["reset-password", "cli_reset_user"]) == 0
    asyncio.run(_verify_login("InteractivePass789!", 200))


@pytest.mark.asyncio
async def test_admin_invite_approval_disable_delete_and_mcp_enforcement(app_factory) -> None:
    app, _ = app_factory(settings=make_test_settings(allow_registration=True))
    engine = create_async_engine(_get_test_database_url(), poolclass=NullPool)
    async with LifespanManager(app):
        async with (
            AsyncClient(
                transport=ASGITransport(app=app),
                base_url="http://127.0.0.1:8200",
            ) as admin_client,
            AsyncClient(
                transport=ASGITransport(app=app),
                base_url="http://127.0.0.1:8200",
            ) as guest_client,
            AsyncClient(
                transport=ASGITransport(app=app),
                base_url="http://127.0.0.1:8200",
            ) as guest2_client,
        ):
            try:
                # 1. First user bootstraps as active admin without needing an invite code.
                r_admin = await admin_client.post(
                    "/api/v1/auth/register",
                    json={"username": "root_admin", "password": "AdminPassword1!"},
                )
                assert r_admin.status_code == 201
                admin_body = r_admin.json()
                assert admin_body["pending_approval"] is False
                assert admin_body["user"]["is_admin"] is True
                assert admin_body["user"]["status"] == "active"
                admin_id = admin_body["user"]["id"]

                # 2. Subsequent registration without invite code or with invalid code is forbidden.
                no_code = await guest_client.post(
                    "/api/v1/auth/register",
                    json={"username": "bob_member", "password": "MemberPassword1!"},
                )
                assert no_code.status_code == 403

                bad_code = await guest_client.post(
                    "/api/v1/auth/register",
                    json={
                        "username": "bob_member",
                        "password": "MemberPassword1!",
                        "invite_code": "MV-FAKE-FAKE-FAKE-FAKE",
                    },
                )
                assert bad_code.status_code == 403

                # 3. Admin creates a 2-use invite code, reveals with no-store, and checks format.
                inv_create = await admin_client.post(
                    "/api/v1/admin/invites",
                    json={"note": "team-batch", "max_uses": 2, "expires_in_days": 7},
                )
                assert inv_create.status_code == 201
                assert inv_create.headers.get("cache-control") == "no-store"
                invite_data = inv_create.json()
                invite_id = invite_data["invite"]["id"]
                invite_code = invite_data["plaintext_code"]
                assert invite_code.startswith("MV-")
                assert invite_data["invite"]["can_copy"] is True
                assert invite_data["invite"]["remaining_uses"] == 2

                revealed = await admin_client.get(f"/api/v1/admin/invites/{invite_id}/reveal")
                assert revealed.status_code == 200
                assert revealed.headers.get("cache-control") == "no-store"
                assert revealed.json()["plaintext_code"] == invite_code

                # 4. Guest registers with lowercase invite code -> pending_approval=True, no cookie.
                r_bob = await guest_client.post(
                    "/api/v1/auth/register",
                    json={
                        "username": "bob_member",
                        "password": "MemberPassword1!",
                        "invite_code": invite_code.lower(),
                    },
                )
                assert r_bob.status_code == 201
                assert "mv_session=" not in r_bob.headers.get("set-cookie", "")
                bob_body = r_bob.json()
                assert bob_body["pending_approval"] is True
                assert bob_body["user"]["is_admin"] is False
                assert bob_body["user"]["status"] == "pending"
                bob_id = bob_body["user"]["id"]

                # Pending user cannot login yet.
                bob_login_pending = await guest_client.post(
                    "/api/v1/auth/login",
                    json={"username": "bob_member", "password": "MemberPassword1!"},
                )
                assert bob_login_pending.status_code == 403
                assert bob_login_pending.json()["error"]["code"] == "account_pending"

                # Wrong password still returns 401 without leaking pending status.
                bob_bad_pw = await guest_client.post(
                    "/api/v1/auth/login",
                    json={"username": "bob_member", "password": "WrongPassword1!"},
                )
                assert bob_bad_pw.status_code == 401

                # 5. Second guest uses the 2nd slot; 3rd attempt fails as exhausted.
                r_carol = await guest2_client.post(
                    "/api/v1/auth/register",
                    json={
                        "username": "carol_pending",
                        "password": "MemberPassword2!",
                        "invite_code": invite_code,
                    },
                )
                assert r_carol.status_code == 201
                carol_id = r_carol.json()["user"]["id"]

                r_exhausted = await guest2_client.post(
                    "/api/v1/auth/register",
                    json={
                        "username": "dave_blocked",
                        "password": "MemberPassword3!",
                        "invite_code": invite_code,
                    },
                )
                assert r_exhausted.status_code == 403

                # Exhausted invite code can no longer be revealed.
                reveal_exhausted = await admin_client.get(
                    f"/api/v1/admin/invites/{invite_id}/reveal"
                )
                assert reveal_exhausted.status_code == 409
                assert reveal_exhausted.headers.get("cache-control") == "no-store"

                # 6. Admin sees both pending users, approves Bob, rejects Carol.
                users_list = (await admin_client.get("/api/v1/admin/users")).json()
                assert users_list["pending_count"] == 2

                approved = await admin_client.post(f"/api/v1/admin/users/{bob_id}/approve")
                assert approved.status_code == 200
                assert approved.json()["user"]["status"] == "active"
                assert approved.json()["user"]["approved_at"] is not None

                rejected = await admin_client.post(f"/api/v1/admin/users/{carol_id}/reject")
                assert rejected.status_code == 204

                # 7. Bob can now login, create a memory + MCP token, but cannot access admin APIs.
                bob_login = await guest_client.post(
                    "/api/v1/auth/login",
                    json={"username": "bob_member", "password": "MemberPassword1!"},
                )
                assert bob_login.status_code == 200
                assert bob_login.json()["user"]["is_admin"] is False

                bob_admin_denied = await guest_client.get("/api/v1/admin/users")
                assert bob_admin_denied.status_code == 403
                bob_invite_denied = await guest_client.post("/api/v1/admin/invites", json={})
                assert bob_invite_denied.status_code == 403

                bob_mem = await guest_client.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "fact",
                        "title": "Bob private fact",
                        "content": "Owned by bob",
                        "tags": ["bob"],
                    },
                )
                assert bob_mem.status_code == 201

                bob_tok = await guest_client.post("/api/v1/tokens", json={"name": "bob-cli"})
                assert bob_tok.status_code == 201
                bob_bearer = bob_tok.json()["plaintext_token"]

                mcp_payload = {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/list",
                    "params": {},
                }
                mcp_headers = {
                    "Authorization": f"Bearer {bob_bearer}",
                    "Accept": "application/json, text/event-stream",
                    "Content-Type": "application/json",
                }
                mcp_ok = await guest_client.post("/mcp", json=mcp_payload, headers=mcp_headers)
                assert mcp_ok.status_code == 200

                # 8. Admin disables Bob -> existing session, MCP Bearer token, and login all fail.
                disabled = await admin_client.post(f"/api/v1/admin/users/{bob_id}/disable")
                assert disabled.status_code == 200
                assert disabled.json()["user"]["status"] == "disabled"

                assert (await guest_client.get("/api/v1/auth/me")).status_code == 401
                mcp_disabled = await guest_client.post(
                    "/mcp", json=mcp_payload, headers=mcp_headers
                )
                assert mcp_disabled.status_code == 401
                assert mcp_disabled.json()["error"]["message"] == "Account is not active"

                login_disabled = await guest_client.post(
                    "/api/v1/auth/login",
                    json={"username": "bob_member", "password": "MemberPassword1!"},
                )
                assert login_disabled.status_code == 403
                assert login_disabled.json()["error"]["code"] == "account_disabled"

                # 9. Admin re-enables Bob -> login and MCP work again.
                enabled = await admin_client.post(f"/api/v1/admin/users/{bob_id}/enable")
                assert enabled.status_code == 200
                assert enabled.json()["user"]["status"] == "active"

                assert (
                    await guest_client.post(
                        "/api/v1/auth/login",
                        json={"username": "bob_member", "password": "MemberPassword1!"},
                    )
                ).status_code == 200
                assert (
                    await guest_client.post("/mcp", json=mcp_payload, headers=mcp_headers)
                ).status_code == 200

                # 10. Admin cannot disable or delete themselves.
                assert (
                    await admin_client.post(f"/api/v1/admin/users/{admin_id}/disable")
                ).status_code == 403
                assert (
                    await admin_client.delete(f"/api/v1/admin/users/{admin_id}")
                ).status_code == 403

                # 11. Revoked or expired invite codes cannot be used or revealed.
                inv2 = await admin_client.post(
                    "/api/v1/admin/invites",
                    json={"note": "revoke-me", "max_uses": 3, "expires_in_days": 30},
                )
                inv2_id = inv2.json()["invite"]["id"]
                inv2_code = inv2.json()["plaintext_code"]
                rev = await admin_client.delete(f"/api/v1/admin/invites/{inv2_id}")
                assert rev.status_code == 200
                assert rev.json()["invite"]["revoked_at"] is not None
                assert rev.json()["invite"]["can_copy"] is False

                assert (
                    await admin_client.get(f"/api/v1/admin/invites/{inv2_id}/reveal")
                ).status_code == 409
                assert (
                    await guest2_client.post(
                        "/api/v1/auth/register",
                        json={
                            "username": "revoked_try",
                            "password": "MemberPassword9!",
                            "invite_code": inv2_code,
                        },
                    )
                ).status_code == 403

                # Test expired invite rejection.
                inv3 = await admin_client.post(
                    "/api/v1/admin/invites",
                    json={"note": "expire-me", "max_uses": 1, "expires_in_days": 1},
                )
                inv3_id = inv3.json()["invite"]["id"]
                inv3_code = inv3.json()["plaintext_code"]
                async with engine.begin() as conn:
                    await conn.execute(
                        text("UPDATE invite_codes SET expires_at = :past WHERE id = :iid"),
                        {"past": datetime.now(UTC) - timedelta(minutes=5), "iid": inv3_id},
                    )
                assert (
                    await guest2_client.post(
                        "/api/v1/auth/register",
                        json={
                            "username": "expired_try",
                            "password": "MemberPassword9!",
                            "invite_code": inv3_code,
                        },
                    )
                ).status_code == 403

                # 12. Admin deletes Bob -> Bob and cascade memories/tokens are removed.
                deleted = await admin_client.delete(f"/api/v1/admin/users/{bob_id}")
                assert deleted.status_code == 204
                assert (await guest_client.get("/api/v1/auth/me")).status_code == 401
                assert (
                    await guest_client.post("/mcp", json=mcp_payload, headers=mcp_headers)
                ).status_code == 401
                async with engine.connect() as conn:
                    bob_mems = (
                        await conn.execute(
                            text("SELECT COUNT(*) FROM memories WHERE user_id = :uid"),
                            {"uid": bob_id},
                        )
                    ).scalar_one()
                    assert bob_mems == 0
            finally:
                await engine.dispose()


@pytest.mark.asyncio
async def test_self_service_password_change_and_admin_reset_invalidate_old_sessions(
    app_factory,
) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        admin_dev1, admin_user = await create_user_client(
            app, "pw_admin", password="InitialAdminPass1!"
        )
        bob_client, bob_user = await create_user_client(
            app, "pw_member", password="InitialMemberPass1!"
        )
        admin_dev2 = AsyncClient(
            transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200"
        )
        bob_fresh = AsyncClient(
            transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200"
        )
        try:
            # Second device logs in as admin.
            dev2_login = await admin_dev2.post(
                "/api/v1/auth/login",
                json={"username": "pw_admin", "password": "InitialAdminPass1!"},
            )
            assert dev2_login.status_code == 200
            assert (await admin_dev2.get("/api/v1/auth/me")).status_code == 200

            # Wrong current password fails with 400 and keeps existing sessions intact.
            wrong_cp = await admin_dev1.post(
                "/api/v1/auth/change-password",
                json={
                    "current_password": "WrongPassword1!",
                    "new_password": "UpdatedAdminPass2!",
                },
            )
            assert wrong_cp.status_code == 400
            assert wrong_cp.json()["error"]["code"] == "invalid_current_password"
            assert (await admin_dev2.get("/api/v1/auth/me")).status_code == 200

            # Valid self-service password change keeps device 1 signed in and kicks out device 2.
            ok_cp = await admin_dev1.post(
                "/api/v1/auth/change-password",
                json={
                    "current_password": "InitialAdminPass1!",
                    "new_password": "UpdatedAdminPass2!",
                },
            )
            assert ok_cp.status_code == 200
            assert (await admin_dev1.get("/api/v1/auth/me")).status_code == 200
            assert (await admin_dev2.get("/api/v1/auth/me")).status_code == 401

            # Old password rejected, new password accepted.
            assert (
                await admin_dev2.post(
                    "/api/v1/auth/login",
                    json={"username": "pw_admin", "password": "InitialAdminPass1!"},
                )
            ).status_code == 401
            assert (
                await admin_dev2.post(
                    "/api/v1/auth/login",
                    json={"username": "pw_admin", "password": "UpdatedAdminPass2!"},
                )
            ).status_code == 200

            # Admin cannot reset own password via admin reset endpoint.
            self_reset = await admin_dev1.post(
                f"/api/v1/admin/users/{admin_user['id']}/reset-password"
            )
            assert self_reset.status_code == 403
            assert self_reset.headers.get("cache-control") == "no-store"

            # Admin resets Bob's password -> no-store temporary password and old session kicked.
            assert (await bob_client.get("/api/v1/auth/me")).status_code == 200
            reset_resp = await admin_dev1.post(
                f"/api/v1/admin/users/{bob_user['id']}/reset-password"
            )
            assert reset_resp.status_code == 200
            assert reset_resp.headers.get("cache-control") == "no-store"
            temp_pw = reset_resp.json()["temporary_password"]
            assert len(temp_pw) >= 16

            assert (await bob_client.get("/api/v1/auth/me")).status_code == 401
            assert (
                await bob_fresh.post(
                    "/api/v1/auth/login",
                    json={"username": "pw_member", "password": "InitialMemberPass1!"},
                )
            ).status_code == 401
            assert (
                await bob_fresh.post(
                    "/api/v1/auth/login",
                    json={"username": "pw_member", "password": temp_pw},
                )
            ).status_code == 200

            # Disabling Bob bumps session_version so pre-disable cookies stay dead after re-enable.
            assert (
                await admin_dev1.post(f"/api/v1/admin/users/{bob_user['id']}/disable")
            ).status_code == 200
            assert (
                await admin_dev1.post(f"/api/v1/admin/users/{bob_user['id']}/enable")
            ).status_code == 200
            assert (await bob_fresh.get("/api/v1/auth/me")).status_code == 401
        finally:
            await admin_dev1.aclose()
            await admin_dev2.aclose()
            await bob_client.aclose()
            await bob_fresh.aclose()


@pytest.mark.asyncio
async def test_memory_insights_tracks_mcp_recalls_zero_hit_gaps_and_dormant_memories(
    app_factory,
) -> None:
    app, _ = app_factory()
    engine = create_async_engine(_get_test_database_url(), poolclass=NullPool)
    async with LifespanManager(app):
        alice, alice_user = await create_user_client(app, "insights_alice")
        bob, _ = await create_user_client(app, "insights_bob")
        try:
            m1 = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "pitfall",
                        "title": "Local proxy bypass rule for Docker",
                        "content": "Always set NO_PROXY for intra-compose services.",
                        "tags": ["proxy", "docker"],
                    },
                )
            ).json()["memory"]
            m2 = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "project:acme-web",
                        "category": "decision",
                        "title": "Iframe sandbox CSP headers",
                        "content": "Allow sandboxed iframe previews with strict CSP.",
                        "tags": ["csp", "sandbox"],
                    },
                )
            ).json()["memory"]
            m3 = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "fact",
                        "title": "Legacy unused deployment note",
                        "content": "Old deployment checklist never recalled.",
                        "tags": ["legacy"],
                    },
                )
            ).json()["memory"]

            # Backdate M-3 so it qualifies as >30-day dormant.
            async with engine.begin() as conn:
                await conn.execute(
                    text("UPDATE memories SET created_at = :old WHERE id = :mid"),
                    {"old": datetime.now(UTC) - timedelta(days=45), "mid": m3["id"]},
                )

            # Web debug recall playground must not inflate real MCP recall_count.
            dbg = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "proxy docker", "scope": "global", "limit": 5},
            )
            assert dbg.status_code == 200
            initial_insights = (await alice.get("/api/v1/memories/insights")).json()
            assert initial_insights["summary"]["total_recall_hits"] == 0
            assert initial_insights["top_recalled"] == []

            # Issue MCP token for Alice and run recall_memories + get_memories + zero-hit queries.
            tok = (await alice.post("/api/v1/tokens", json={"name": "insights-cli"})).json()[
                "plaintext_token"
            ]
            mcp_headers = {
                "Authorization": f"Bearer {tok}",
                "Accept": "application/json, text/event-stream",
                "Content-Type": "application/json",
            }

            async def _mcp_call(req_id: int, tool: str, arguments: dict) -> dict:
                resp = await alice.post(
                    "/mcp",
                    headers=mcp_headers,
                    json={
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "method": "tools/call",
                        "params": {"name": tool, "arguments": arguments},
                    },
                )
                assert resp.status_code == 200, resp.text
                return resp.json()

            await _mcp_call(
                1,
                "recall_memories",
                {"query": "proxy docker", "scope": "global", "limit": 1},
            )
            await _mcp_call(2, "get_memories", {"ids": [m1["ref"]]})
            # Repeated zero-hit query (strict_tags with an unknown tag ensures 0 hits).
            await _mcp_call(
                3,
                "recall_memories",
                {
                    "query": "redis cluster failover",
                    "scope": "project:acme-web",
                    "tags": ["nonexistent-gap-tag"],
                    "strict_tags": True,
                },
            )
            await _mcp_call(
                4,
                "recall_memories",
                {
                    "query": "  Redis Cluster Failover\n",
                    "scope": "project:acme-web",
                    "tags": ["nonexistent-gap-tag"],
                    "strict_tags": True,
                },
            )
            # Tab/newline-only browse calls must not pollute zero-hit knowledge gaps.
            await _mcp_call(
                40,
                "recall_memories",
                {
                    "query": "\t\n",
                    "scope": "project:acme-web",
                    "tags": ["nonexistent-gap-tag"],
                    "strict_tags": True,
                },
            )

            insights = (await alice.get("/api/v1/memories/insights?dormant_days=30")).json()
            assert insights["summary"]["active_count"] == 3
            assert insights["summary"]["recalled_active_count"] == 1
            assert insights["summary"]["never_recalled_active_count"] == 2
            assert insights["summary"]["total_recall_hits"] == 2
            assert insights["summary"]["zero_hit_query_count"] == 1

            assert len(insights["top_recalled"]) == 1
            assert insights["top_recalled"][0]["id"] == m1["id"]
            assert insights["top_recalled"][0]["recall_count"] == 2
            assert insights["top_recalled"][0]["last_recalled_at"] is not None

            assert len(insights["zero_hit_gaps"]) == 1
            assert insights["zero_hit_gaps"][0]["miss_count"] == 2
            assert insights["zero_hit_gaps"][0]["scope"] == "project:acme-web"
            assert insights["zero_hit_gaps"][0]["query_text"].lower() == "redis cluster failover"

            dormant_ids_30 = [item["id"] for item in insights["dormant_memories"]]
            assert dormant_ids_30 == [m3["id"]]

            insights_zero = (await alice.get("/api/v1/memories/insights?dormant_days=0")).json()
            dormant_ids_0 = {item["id"] for item in insights_zero["dormant_memories"]}
            assert dormant_ids_0 == {m2["id"], m3["id"]}

            # Bob must see strictly empty isolated insights.
            bob_insights = (await bob.get("/api/v1/memories/insights?dormant_days=0")).json()
            assert bob_insights["summary"]["active_count"] == 0
            assert bob_insights["top_recalled"] == []
            assert bob_insights["zero_hit_gaps"] == []
            assert bob_insights["dormant_memories"] == []

            # Simulate legacy pre-upgrade audit rows containing unstripped Unicode whitespace
            # (full-width space \u3000 / NBSP \u00a0) so SQL btrim compatibility is verified.
            async with engine.begin() as conn:
                await conn.execute(
                    text(
                        "INSERT INTO mcp_audit_logs "
                        "(id, user_id, source, tool_name, scope, query_text, hit_count, "
                        "latency_ms, status, created_at) VALUES "
                        "('aud_leg_gap1', :uid, 'mcp', 'recall_memories', 'project:acme-web', "
                        "'redis cluster failover\u3000', 0, 5, 'ok', NOW() - INTERVAL '1 minute'),"
                        "('aud_leg_gap2', :uid, 'mcp', 'recall_memories', 'project:acme-web', "
                        "'\u3000\u00a0', 0, 5, 'ok', NOW() - INTERVAL '1 minute')"
                    ),
                    {"uid": alice_user["id"]},
                )

            # Filling the knowledge gap and getting a subsequent hit resolves the gap.
            gap_fill = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "project:acme-web",
                    "category": "workflow",
                    "title": "Redis cluster failover runbook",
                    "content": "Promote replica and verify sentinel quorum.",
                    "tags": ["redis"],
                },
            )
            assert gap_fill.status_code == 201
            await _mcp_call(
                5,
                "recall_memories",
                {
                    "query": "redis cluster failover",
                    "scope": "project:acme-web",
                },
            )
            after_hit = (await alice.get("/api/v1/memories/insights?dormant_days=30")).json()
            assert after_hit["summary"]["zero_hit_query_count"] == 0
            assert after_hit["zero_hit_gaps"] == []
            hits_before_archive = after_hit["summary"]["total_recall_hits"]
            assert hits_before_archive >= 3

            # Archiving a previously recalled memory must not reduce cumulative recall hits.
            arch_resp = await alice.post(
                f"/api/v1/memories/{m1['id']}/archive",
                json={"reason": "retired"},
            )
            assert arch_resp.status_code == 200
            after_archive = (await alice.get("/api/v1/memories/insights?dormant_days=30")).json()
            assert after_archive["summary"]["total_recall_hits"] == hits_before_archive
        finally:
            await engine.dispose()
            await alice.aclose()
            await bob.aclose()


@pytest.mark.asyncio
async def test_concurrent_approve_and_reject_cannot_both_succeed(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        admin, _ = await create_user_client(app, "race_admin")
        admin_b = AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
        )
        login_b = await admin_b.post(
            "/api/v1/auth/login",
            json={"username": "race_admin", "password": "StrongPass123!"},
        )
        assert login_b.status_code == 200
        guest = AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver")
        try:
            inv = await admin.post("/api/v1/admin/invites", json={"max_uses": 5, "note": "race"})
            assert inv.status_code == 201
            code = inv.json()["plaintext_code"]

            reg = await guest.post(
                "/api/v1/auth/register",
                json={
                    "username": "pending_race_user",
                    "password": "Password123!",
                    "invite_code": code,
                },
            )
            assert reg.status_code == 201
            uid = reg.json()["user"]["id"]

            r_approve, r_reject = await asyncio.gather(
                admin.post(f"/api/v1/admin/users/{uid}/approve"),
                admin_b.post(f"/api/v1/admin/users/{uid}/reject"),
            )
            # Exactly one transition succeeds; the loser observes 404 or 409.
            if r_approve.status_code == 200:
                assert r_reject.status_code == 409
                users = (await admin.get("/api/v1/admin/users")).json()["items"]
                matched = next(u for u in users if u["id"] == uid)
                assert matched["status"] == "active"
            else:
                assert r_reject.status_code == 204
                assert r_approve.status_code in (404, 409)
                users = (await admin.get("/api/v1/admin/users")).json()["items"]
                assert all(u["id"] != uid for u in users)
        finally:
            await admin.aclose()
            await admin_b.aclose()
            await guest.aclose()
