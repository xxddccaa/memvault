from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from alembic.config import Config
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from alembic import command
from app.models import Memory, parse_short_ref
from app.services.embedding import build_embedding_text
from tests.conftest import (
    BACKEND_DIR,
    FakeEmbeddingClient,
    _get_test_database_url,
    create_user_client,
    make_basis_vector,
    make_test_settings,
)


@pytest.mark.asyncio
async def test_memory_crud_revisions_duplicates_and_supersede(client: AsyncClient) -> None:
    await client.post(
        "/api/v1/auth/register", json={"username": "editor", "password": "Password123!"}
    )

    # Invalid scope and category rejected cleanly.
    bad_scope = await client.post(
        "/api/v1/memories",
        json={
            "scope": "invalid:foo",
            "category": "decision",
            "title": "Bad",
            "content": "Bad scope",
        },
    )
    assert bad_scope.status_code == 422
    assert bad_scope.json()["error"]["code"] == "validation_error"

    bad_tags = await client.post(
        "/api/v1/memories",
        json={
            "scope": "global",
            "category": "fact",
            "title": "Too many tags",
            "content": "Body",
            "tags": [f"t{i}" for i in range(9)],
        },
    )
    assert bad_tags.status_code == 422

    # Scope and tag normalization.
    r1 = await client.post(
        "/api/v1/memories",
        json={
            "scope": "project:Acme.Web 1",
            "category": "decision",
            "title": "Acme Web 预览沙箱 CSP",
            "content": "Use strict CSP for html-preview iframe sandbox.",
            "tags": ["#CSP", "csp", "Sandbox Policy"],
            "pinned": True,
        },
    )
    assert r1.status_code == 201, r1.text
    m1 = r1.json()["memory"]
    assert m1["id"].startswith("mem_")
    assert m1["ref"] == "M-1"
    assert m1["scope"] == "project:acme-web-1"
    assert m1["tags"] == ["csp", "sandbox-policy"]
    assert m1["has_embedding"] is True
    assert r1.json()["embedding_status"] == "ok"

    # Near-duplicate in the same scope triggers 409 duplicate_suspected.
    dup = await client.post(
        "/api/v1/memories",
        json={
            "scope": "project:acme-web-1",
            "category": "decision",
            "title": "Acme Web 预览沙箱 CSP 规则",
            "content": "Strict CSP rules for html-preview iframe sandbox.",
            "tags": ["csp"],
        },
    )
    assert dup.status_code == 409
    assert dup.json()["error"]["code"] == "duplicate_suspected"
    assert dup.json()["similar"][0]["id"] == m1["id"]
    assert dup.json()["similar"][0]["ref"] == "M-1"
    assert dup.json()["similar"][0]["similarity"] >= 0.88

    # Superseding atomically replaces the old memory without consuming a seq on the 409 above.
    sup = await client.post(
        "/api/v1/memories",
        json={
            "scope": "project:acme-web-1",
            "category": "decision",
            "title": "Acme Web 预览沙箱 CSP v2",
            "content": "Updated CSP rules allowing sandboxed inline widgets.",
            "tags": ["csp", "v2"],
            "supersedes_id": m1["id"],
        },
    )
    assert sup.status_code == 201, sup.text
    m2 = sup.json()["memory"]
    assert m2["ref"] == "M-2"
    assert sup.json()["superseded_id"] == m1["id"]
    assert sup.json()["superseded_ref"] == "M-1"

    old_detail = await client.get(f"/api/v1/memories/{m1['id']}")
    assert old_detail.status_code == 200
    assert old_detail.json()["memory"]["status"] == "superseded"
    assert old_detail.json()["memory"]["superseded_by"] == m2["id"]
    assert old_detail.json()["superseded_by_memory"]["id"] == m2["id"]
    assert old_detail.json()["superseded_by_memory"]["ref"] == "M-2"

    new_detail = await client.get(f"/api/v1/memories/{m2['id']}")
    assert new_detail.json()["supersedes"][0]["id"] == m1["id"]
    assert new_detail.json()["supersedes"][0]["ref"] == "M-1"
    assert len(new_detail.json()["revisions"]) == 1

    # Patch creates v2; rollback restores v1 as v3.
    patched = await client.patch(
        f"/api/v1/memories/{m2['id']}",
        json={"title": "Acme Web CSP v2 edited", "change_note": "Clarify title"},
    )
    assert patched.status_code == 200
    assert patched.json()["memory"]["title"] == "Acme Web CSP v2 edited"

    rolled = await client.post(f"/api/v1/memories/{m2['id']}/rollback", json={"version": 1})
    assert rolled.status_code == 200
    assert rolled.json()["memory"]["title"] == "Acme Web 预览沙箱 CSP v2"

    rev_detail = await client.get(f"/api/v1/memories/{m2['id']}")
    versions = [r["version"] for r in rev_detail.json()["revisions"]]
    assert versions == [3, 2, 1]
    assert rev_detail.json()["revisions"][0]["change_note"] == "Rollback to v1"

    # Taxonomy reflects active counts, superseded counts, and tags.
    tax = await client.get("/api/v1/taxonomy")
    assert tax.status_code == 200
    tax_body = tax.json()
    assert tax_body["status_counts"] == {"active": 1, "superseded": 1, "archived": 0}
    assert tax_body["scopes"][0] == {
        "scope": "project:acme-web-1",
        "active_count": 1,
        "total_count": 2,
        "filtered_count": 1,
    }
    assert any(t["tag"] == "csp" and t["count"] == 1 for t in tax_body["tags"])

    # Archive, restore, and permanent delete.
    archived = await client.post(
        f"/api/v1/memories/{m2['id']}/archive", json={"reason": "Outdated"}
    )
    assert archived.status_code == 200
    assert archived.json()["memory"]["status"] == "archived"
    assert archived.json()["memory"]["archive_reason"] == "Outdated"

    restored = await client.post(f"/api/v1/memories/{m2['id']}/restore")
    assert restored.status_code == 200
    assert restored.json()["memory"]["status"] == "active"
    assert restored.json()["memory"]["archive_reason"] is None

    deleted = await client.delete(f"/api/v1/memories/{m2['id']}")
    assert deleted.status_code == 204
    assert (await client.get(f"/api/v1/memories/{m2['id']}")).status_code == 404

    # Deleting M-2 must not reuse sequence number 2.
    after_del = await client.post(
        "/api/v1/memories",
        json={
            "scope": "global",
            "category": "fact",
            "title": "Post-delete memory",
            "content": "Must receive M-3 instead of reusing M-2.",
            "force": True,
        },
    )
    assert after_del.status_code == 201
    assert after_del.json()["memory"]["ref"] == "M-3"


@pytest.mark.asyncio
async def test_multi_tenant_isolation_and_graceful_embedding_degradation(app_factory) -> None:
    embed_stub = FakeEmbeddingClient(make_test_settings(), failing=True)
    app, _ = app_factory(embed_client=embed_stub)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "tenant_a")
        bob, _ = await create_user_client(app, "tenant_b")
        try:
            created = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "preference",
                    "title": "Local proxy convention",
                    "content": "Always use http://127.0.0.1:7890 for external access.",
                    "tags": ["proxy"],
                },
            )
            assert created.status_code == 201
            assert created.json()["embedding_status"] == "deferred"
            assert created.json()["memory"]["has_embedding"] is False
            mem_id = created.json()["memory"]["id"]

            # Bob cannot read, mutate, supersede, archive, restore, or delete Alice's memory.
            assert (await bob.get("/api/v1/memories")).json()["total"] == 0
            assert (await bob.get(f"/api/v1/memories/{mem_id}")).status_code == 404
            assert (
                await bob.patch(f"/api/v1/memories/{mem_id}", json={"title": "Hijack"})
            ).status_code == 404
            assert (
                await bob.post(f"/api/v1/memories/{mem_id}/rollback", json={"version": 1})
            ).status_code == 404
            assert (await bob.post(f"/api/v1/memories/{mem_id}/archive")).status_code == 404
            assert (await bob.post(f"/api/v1/memories/{mem_id}/restore")).status_code == 404
            assert (await bob.delete(f"/api/v1/memories/{mem_id}")).status_code == 404
            sup_attempt = await bob.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "preference",
                    "title": "Attempt supersede",
                    "content": "Should fail with 404",
                    "supersedes_id": mem_id,
                },
            )
            assert sup_attempt.status_code == 404
            assert (await bob.get("/api/v1/taxonomy")).json()["status_counts"]["active"] == 0
        finally:
            await alice.aclose()
            await bob.aclose()


@pytest.mark.asyncio
async def test_spa_static_hosting_and_path_traversal_guard(app_factory, tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist"
    (dist_dir / "assets").mkdir(parents=True)
    (dist_dir / "index.html").write_text("<html><body>MemVault SPA</body></html>", encoding="utf-8")
    (dist_dir / "assets" / "app.js").write_text("console.log('ok');", encoding="utf-8")

    cfg = make_test_settings(frontend_dist=str(dist_dir))
    app, _ = app_factory(settings=cfg)
    async with LifespanManager(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://127.0.0.1:8200",
        ) as ac:
            index_resp = await ac.get("/memories/new")
            assert index_resp.status_code == 200
            assert "MemVault SPA" in index_resp.text

            asset_resp = await ac.get("/assets/app.js")
            assert asset_resp.status_code == 200
            assert "console.log('ok')" in asset_resp.text

            api_404 = await ac.get("/api/v1/does-not-exist")
            assert api_404.status_code == 404
            assert api_404.json()["error"]["code"] == "not_found"

            traversal = await ac.get("/..%2F..%2Fetc%2Fpasswd")
            assert "root:" not in traversal.text


class BarrierEmbeddingClient(FakeEmbeddingClient):
    """Synchronizes the first two embed calls so concurrent PATCH races reproduce reliably."""

    def __init__(self, settings) -> None:
        super().__init__(settings)
        self._first_two_entered = asyncio.Event()
        self._initial_calls = 0
        self.pause_first_two = False

    def _encode(self, value: str) -> list[float]:
        weights: list[tuple[int, float]] = []
        if "AlphaTitle" in value:
            weights.append((101, 2.0))
        if "GammaTitle" in value:
            weights.append((104, 2.5))
        if "BetaBody" in value:
            weights.append((102, 3.0))
        if "InitialTitle" in value:
            weights.append((103, 1.0))
        if not weights:
            return super()._encode(value)
        return make_basis_vector(weights, dim=self.dim)

    async def embed_texts(self, texts: list[str]) -> list[list[float]] | None:
        if self.pause_first_two and self._initial_calls < 2:
            self._initial_calls += 1
            if self._initial_calls == 2:
                self._first_two_entered.set()
            await asyncio.wait_for(self._first_two_entered.wait(), timeout=5.0)
        return await super().embed_texts(texts)


@pytest.mark.asyncio
async def test_concurrent_patch_keeps_snapshot_and_embedding_consistent(app_factory) -> None:
    embed_stub = BarrierEmbeddingClient(make_test_settings())
    app, _ = app_factory(embed_client=embed_stub)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "race_alice")
        try:
            created = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "InitialTitle",
                    "content": "InitialBody",
                    "tags": ["concurrency"],
                },
            )
            assert created.status_code == 201
            mem_id = created.json()["memory"]["id"]

            embed_stub.pause_first_two = True
            patch_title, patch_content = await asyncio.gather(
                alice.patch(
                    f"/api/v1/memories/{mem_id}",
                    json={"title": "AlphaTitle", "change_note": "edit title"},
                ),
                alice.patch(
                    f"/api/v1/memories/{mem_id}",
                    json={"content": "BetaBody", "change_note": "edit body"},
                ),
            )
            assert patch_title.status_code == 200
            assert patch_content.status_code == 200

            detail = await alice.get(f"/api/v1/memories/{mem_id}")
            assert detail.status_code == 200
            final_mem = detail.json()["memory"]
            revisions = detail.json()["revisions"]

            assert final_mem["title"] == "AlphaTitle"
            assert final_mem["content"] == "BetaBody"
            assert [r["version"] for r in revisions] == [3, 2, 1]
            v3 = revisions[0]
            assert v3["title"] == final_mem["title"]
            assert v3["content"] == final_mem["content"]
            assert v3["scope"] == final_mem["scope"]
            assert v3["category"] == final_mem["category"]
            assert v3["tags"] == final_mem["tags"]

            expected_vec = embed_stub._encode(
                build_embedding_text(
                    scope=final_mem["scope"],
                    category=final_mem["category"],
                    tags=final_mem["tags"],
                    title=final_mem["title"],
                    content=final_mem["content"],
                )
            )
            engine = create_async_engine(_get_test_database_url(), poolclass=NullPool)
            try:
                async with engine.connect() as conn:
                    stored = (
                        await conn.execute(select(Memory.embedding).where(Memory.id == mem_id))
                    ).scalar_one()
            finally:
                await engine.dispose()
            assert stored is not None
            assert len(stored) == len(expected_vec)
            for actual_v, expected_v in zip(stored, expected_vec, strict=True):
                assert actual_v == pytest.approx(expected_v, abs=1e-5)

            # Concurrent rollback + patch must also keep v5 snapshot and embedding aligned.
            embed_stub._initial_calls = 0
            embed_stub._first_two_entered.clear()
            rb_resp, upd_resp = await asyncio.gather(
                alice.post(f"/api/v1/memories/{mem_id}/rollback", json={"version": 1}),
                alice.patch(
                    f"/api/v1/memories/{mem_id}",
                    json={"title": "GammaTitle", "change_note": "post-race title"},
                ),
            )
            assert rb_resp.status_code == 200
            assert upd_resp.status_code == 200
            detail_after = await alice.get(f"/api/v1/memories/{mem_id}")
            mem_after = detail_after.json()["memory"]
            revs_after = detail_after.json()["revisions"]
            assert [r["version"] for r in revs_after] == [5, 4, 3, 2, 1]
            assert revs_after[0]["title"] == mem_after["title"]
            assert revs_after[0]["content"] == mem_after["content"]

            expected_after = embed_stub._encode(
                build_embedding_text(
                    scope=mem_after["scope"],
                    category=mem_after["category"],
                    tags=mem_after["tags"],
                    title=mem_after["title"],
                    content=mem_after["content"],
                )
            )
            engine2 = create_async_engine(_get_test_database_url(), poolclass=NullPool)
            try:
                async with engine2.connect() as conn:
                    stored_after = (
                        await conn.execute(select(Memory.embedding).where(Memory.id == mem_id))
                    ).scalar_one()
            finally:
                await engine2.dispose()
            assert stored_after is not None
            for actual_v, expected_v in zip(stored_after, expected_after, strict=True):
                assert actual_v == pytest.approx(expected_v, abs=1e-5)
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_short_ref_isolation_case_insensitivity_overflow_and_search(app_factory) -> None:
    assert parse_short_ref("M-1") == 1
    assert parse_short_ref("  m-42 ") == 42
    assert parse_short_ref("M-2147483647") == 2_147_483_647
    for raw in (
        "M-0",
        "M-01",
        "M-2147483648",
        "M-99999999999999",
        "M-1a",
        "M- 1",
        "mem_abc1234567",
        "",
    ):
        assert parse_short_ref(raw) is None, raw

    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "short_alice")
        bob, _ = await create_user_client(app, "short_bob")
        try:
            a1 = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "fact",
                        "title": "Alice first",
                        "content": "Alice body one",
                        "force": True,
                    },
                )
            ).json()["memory"]
            a2 = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "fact",
                        "title": "Alice second",
                        "content": "Alice body two",
                        "supersedes_id": "m-1",
                    },
                )
            )
            assert a2.status_code == 201, a2.text
            assert a2.json()["superseded_id"] == a1["id"]
            assert a2.json()["superseded_ref"] == "M-1"
            a2_mem = a2.json()["memory"]
            assert a1["ref"] == "M-1"
            assert a2_mem["ref"] == "M-2"

            # Canonical FK and revision note keep mem_... ID.
            a2_detail = await alice.get("/api/v1/memories/m-2")
            assert a2_detail.status_code == 200
            assert a2_detail.json()["memory"]["id"] == a2_mem["id"]
            assert a2_detail.json()["supersedes"][0]["id"] == a1["id"]
            assert a2_detail.json()["supersedes"][0]["ref"] == "M-1"
            assert a2_detail.json()["revisions"][0]["change_note"] == f"Supersedes {a1['id']}"

            # Bob independently starts at M-1 and cannot see or touch Alice's M-2.
            b1 = (
                await bob.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "fact",
                        "title": "Bob private first",
                        "content": "Bob body one",
                        "force": True,
                    },
                )
            ).json()["memory"]
            assert b1["ref"] == "M-1"
            assert (await bob.get("/api/v1/memories/M-1")).json()["memory"]["id"] == b1["id"]
            assert (await bob.get("/api/v1/memories/M-2")).status_code == 404
            assert (await bob.patch("/api/v1/memories/m-2", json={"title": "x"})).status_code == 404
            assert (await bob.post("/api/v1/memories/m-2/archive")).status_code == 404
            assert (await bob.post("/api/v1/memories/m-2/restore")).status_code == 404
            assert (
                await bob.post("/api/v1/memories/m-2/rollback", json={"version": 1})
            ).status_code == 404
            assert (await bob.delete("/api/v1/memories/m-2")).status_code == 404

            # Case-insensitive short ref CRUD/rollback/archive/restore/delete for Alice.
            upd = await alice.patch("/api/v1/memories/m-2", json={"title": "Alice second edited"})
            assert upd.status_code == 200
            assert upd.json()["memory"]["id"] == a2_mem["id"]
            rb = await alice.post("/api/v1/memories/M-2/rollback", json={"version": 1})
            assert rb.status_code == 200
            assert rb.json()["memory"]["title"] == "Alice second"
            arch = await alice.post("/api/v1/memories/m-2/archive", json={"reason": "bye"})
            assert arch.status_code == 200
            assert arch.json()["memory"]["status"] == "archived"
            rest = await alice.post("/api/v1/memories/M-2/restore")
            assert rest.status_code == 200
            assert rest.json()["memory"]["status"] == "active"

            # Search q exact matching on short ref & mem_ ID, plus overflow safety.
            q_ref = await alice.get("/api/v1/memories?status=all&q=m-1")
            assert q_ref.status_code == 200
            assert [item["id"] for item in q_ref.json()["items"]] == [a1["id"]]

            q_id = await alice.get(f"/api/v1/memories?status=all&q={a2_mem['id']}")
            assert q_id.status_code == 200
            assert [item["id"] for item in q_id.json()["items"]] == [a2_mem["id"]]

            q_overflow = await alice.get("/api/v1/memories?status=all&q=M-99999999999999")
            assert q_overflow.status_code == 200
            assert q_overflow.json()["total"] == 0

            for bad_ref in ("M-0", "M-01", "M-2147483648", "M-99999999999999"):
                assert (await alice.get(f"/api/v1/memories/{bad_ref}")).status_code == 404
                assert (
                    await alice.post(
                        "/api/v1/memories",
                        json={
                            "scope": "global",
                            "category": "fact",
                            "title": "Bad supersede",
                            "content": "Should fail with 404",
                            "supersedes_id": bad_ref,
                        },
                    )
                ).status_code == 404

            # Delete by short ref clears superseded_by on M-1 and does not reuse M-2.
            assert (await alice.delete("/api/v1/memories/m-2")).status_code == 204
            a1_after = await alice.get("/api/v1/memories/M-1")
            assert a1_after.status_code == 200
            assert a1_after.json()["memory"]["superseded_by"] is None
            a3 = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "fact",
                    "title": "Alice third",
                    "content": "No reuse",
                    "force": True,
                },
            )
            assert a3.status_code == 201
            assert a3.json()["memory"]["ref"] == "M-3"
        finally:
            await alice.aclose()
            await bob.aclose()


@pytest.mark.asyncio
async def test_concurrent_memory_creation_assigns_unique_monotonic_refs(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "seq_race_alice")
        try:
            responses = await asyncio.gather(
                *(
                    alice.post(
                        "/api/v1/memories",
                        json={
                            "scope": "global",
                            "category": "fact",
                            "title": f"Concurrent fact {idx}",
                            "content": f"Body payload {idx}",
                            "force": True,
                        },
                    )
                    for idx in range(10)
                )
            )
            assert all(resp.status_code == 201 for resp in responses)
            refs = {resp.json()["memory"]["ref"] for resp in responses}
            assert refs == {f"M-{i}" for i in range(1, 11)}
        finally:
            await alice.aclose()


def test_migration_0003_backfills_seq_num_and_next_memory_seq() -> None:
    db_url = _get_test_database_url()
    cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_DIR / "alembic"))
    cfg.set_main_option("sqlalchemy.url", db_url)

    async def _seed_legacy_rows() -> None:
        engine = create_async_engine(db_url, poolclass=NullPool)
        try:
            async with engine.begin() as conn:
                await conn.execute(
                    text(
                        "INSERT INTO users (id, username, password_hash) VALUES "
                        "('usr_mig_a', 'mig_a', 'hash_a'), "
                        "('usr_mig_b', 'mig_b', 'hash_b'), "
                        "('usr_mig_c', 'mig_c', 'hash_c')"
                    )
                )
                await conn.execute(
                    text(
                        "INSERT INTO memories "
                        "(id, user_id, scope, category, title, content, created_at, updated_at) "
                        "VALUES "
                        "('mem_a_002', 'usr_mig_a', 'global', 'fact', 'A2', 'b', "
                        "'2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'), "
                        "('mem_a_001', 'usr_mig_a', 'global', 'fact', 'A1', 'b', "
                        "'2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'), "
                        "('mem_a_003', 'usr_mig_a', 'global', 'fact', 'A3', 'b', "
                        "'2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'), "
                        "('mem_b_001', 'usr_mig_b', 'global', 'fact', 'B1', 'b', "
                        "'2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z')"
                    )
                )
        finally:
            await engine.dispose()

    async def _verify_backfill_and_constraints() -> None:
        engine = create_async_engine(db_url, poolclass=NullPool)
        try:
            async with engine.connect() as conn:
                mem_rows = (
                    await conn.execute(
                        text("SELECT id, seq_num FROM memories ORDER BY user_id ASC, seq_num ASC")
                    )
                ).all()
                assert mem_rows == [
                    ("mem_a_001", 1),
                    ("mem_a_002", 2),
                    ("mem_a_003", 3),
                    ("mem_b_001", 1),
                ]
                user_rows = (
                    await conn.execute(
                        text("SELECT id, next_memory_seq FROM users ORDER BY id ASC")
                    )
                ).all()
                assert user_rows == [
                    ("usr_mig_a", 4),
                    ("usr_mig_b", 2),
                    ("usr_mig_c", 1),
                ]

            with pytest.raises(IntegrityError):
                async with engine.begin() as conn:
                    await conn.execute(
                        text(
                            "INSERT INTO memories (id, user_id, seq_num, scope, category, title, "
                            "content) VALUES ('mem_bad_zero', 'usr_mig_c', 0, 'global', 'fact', "
                            "'zero', 'body')"
                        )
                    )
            with pytest.raises(IntegrityError):
                async with engine.begin() as conn:
                    await conn.execute(
                        text(
                            "INSERT INTO memories (id, user_id, seq_num, scope, category, title, "
                            "content) VALUES ('mem_bad_dup', 'usr_mig_b', 1, 'global', 'fact', "
                            "'dup', 'body')"
                        )
                    )
        finally:
            await engine.dispose()

    try:
        command.downgrade(cfg, "0002_token_expiry_and_ciphertext")
        asyncio.run(_seed_legacy_rows())
        command.upgrade(cfg, "0003_memory_short_ref")
        asyncio.run(_verify_backfill_and_constraints())
    finally:
        command.upgrade(cfg, "head")


@pytest.mark.asyncio
async def test_export_import_tenant_isolation_conflicts_and_limit(app_factory) -> None:
    embed_stub = FakeEmbeddingClient(make_test_settings())
    app, _ = app_factory(embed_client=embed_stub)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "exp_alice")
        bob, _ = await create_user_client(app, "exp_bob")
        try:
            a1 = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Backup rule",
                    "content": "Original content v1",
                    "tags": ["backup"],
                    "pinned": True,
                },
            )
            assert a1.status_code == 201
            a1_id = a1.json()["memory"]["id"]
            await alice.patch(
                f"/api/v1/memories/{a1_id}",
                json={"content": "Original content v2", "change_note": "Edit v2"},
            )
            a2 = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "project:acme-web",
                    "category": "workflow",
                    "title": "Archived runbook",
                    "content": "Legacy steps",
                    "tags": ["ops"],
                    "force": True,
                },
            )
            assert a2.status_code == 201
            await alice.post(f"/api/v1/memories/{a2.json()['memory']['id']}/archive")

            # Bob has his own unrelated memory that must never appear in Alice's export.
            await bob.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "fact",
                    "title": "Bob private note",
                    "content": "Only Bob owns this",
                    "force": True,
                },
            )

            # Export route must not collide with GET /{memory_id}.
            exp = await alice.get("/api/v1/memories/export")
            assert exp.status_code == 200
            assert exp.headers["cache-control"] == "no-store"
            assert 'attachment; filename="memvault-backup-' in exp.headers["content-disposition"]
            backup = exp.json()
            assert backup["schema_version"] == 1
            assert [item["ref"] for item in backup["items"]] == ["M-1", "M-2"]
            assert [item["title"] for item in backup["items"]] == [
                "Backup rule",
                "Archived runbook",
            ]
            assert all("embedding" not in item for item in backup["items"])
            assert len(backup["items"][0]["revisions"]) == 2
            assert backup["items"][1]["status"] == "archived"

            # Importing Alice's backup into Bob assigns fresh short refs starting at M-2.
            imp_skip = await bob.post(
                "/api/v1/memories/import",
                json={"backup": backup, "conflict_mode": "skip"},
            )
            assert imp_skip.status_code == 200
            assert imp_skip.json() == {
                "imported": 2,
                "updated": 0,
                "skipped": 0,
                "deferred_embeddings": 0,
            }
            bob_list = (await bob.get("/api/v1/memories?status=all")).json()["items"]
            assert len(bob_list) == 3
            bob_backup_mem = next(m for m in bob_list if m["title"] == "Backup rule")
            assert bob_backup_mem["ref"] == "M-2"
            assert bob_backup_mem["id"] != a1_id

            # Re-importing with conflict_mode=skip skips both existing titles.
            imp_skip_2 = await bob.post(
                "/api/v1/memories/import",
                json={"backup": backup, "conflict_mode": "skip"},
            )
            assert imp_skip_2.status_code == 200
            assert imp_skip_2.json() == {
                "imported": 0,
                "updated": 0,
                "skipped": 2,
                "deferred_embeddings": 0,
            }

            # Overwrite updates existing matching memory in-place, writes a new revision,
            # and degrades gracefully when embedding fails.
            modified_backup = {
                **backup,
                "items": [
                    {
                        **backup["items"][0],
                        "content": "Overwritten content v3",
                        "tags": ["backup", "updated"],
                    },
                    {
                        "scope": "global",
                        "category": "fact",
                        "title": "Brand new deferred",
                        "content": "Imported during embed outage",
                        "tags": [],
                        "pinned": False,
                        "status": "active",
                    },
                ],
            }
            embed_stub.failing = True
            imp_overwrite = await bob.post(
                "/api/v1/memories/import",
                json={"backup": modified_backup, "conflict_mode": "overwrite"},
            )
            assert imp_overwrite.status_code == 200
            assert imp_overwrite.json() == {
                "imported": 1,
                "updated": 1,
                "skipped": 0,
                "deferred_embeddings": 2,
            }
            bob_detail = (await bob.get(f"/api/v1/memories/{bob_backup_mem['id']}")).json()
            assert bob_detail["memory"]["content"] == "Overwritten content v3"
            assert bob_detail["memory"]["has_embedding"] is False
            assert len(bob_detail["revisions"]) == 2
            assert bob_detail["revisions"][0]["change_note"] == "Overwritten by backup import"

            # Alice's original record remains completely untouched.
            alice_detail = (await alice.get(f"/api/v1/memories/{a1_id}")).json()
            assert alice_detail["memory"]["content"] == "Original content v2"

            # Exceeding 2000 items is rejected with 422.
            oversized = {
                "schema_version": 1,
                "exported_at": "2026-12-29T00:00:00Z",
                "items": [
                    {
                        "scope": "global",
                        "category": "fact",
                        "title": f"Item {i}",
                        "content": "x",
                    }
                    for i in range(2001)
                ],
            }
            too_many = await bob.post(
                "/api/v1/memories/import",
                json={"backup": oversized, "conflict_mode": "skip"},
            )
            assert too_many.status_code == 422
            assert too_many.json()["error"]["code"] == "validation_error"
        finally:
            await alice.aclose()
            await bob.aclose()


@pytest.mark.asyncio
async def test_import_supersedes_same_title_prefers_active_entry(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "sup_exp_alice")
        bob, _ = await create_user_client(app, "sup_exp_bob")
        carol, _ = await create_user_client(app, "sup_exp_carol")
        try:
            first = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Shared rule",
                    "content": "Old superseded content",
                    "tags": ["policy"],
                },
            )
            assert first.status_code == 201
            first_ref = first.json()["memory"]["ref"]

            replacement = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Shared rule",
                    "content": "Current active content",
                    "tags": ["policy"],
                    "supersedes_id": first_ref,
                },
            )
            assert replacement.status_code == 201

            backup = (await alice.get("/api/v1/memories/export")).json()
            assert [item["status"] for item in backup["items"]] == ["superseded", "active"]

            # Default skip import into an empty account must keep the active item.
            bob_imp = await bob.post(
                "/api/v1/memories/import",
                json={"backup": backup, "conflict_mode": "skip"},
            )
            assert bob_imp.status_code == 200
            assert bob_imp.json() == {
                "imported": 1,
                "updated": 0,
                "skipped": 1,
                "deferred_embeddings": 0,
            }
            bob_all = (await bob.get("/api/v1/memories?status=all")).json()["items"]
            assert len(bob_all) == 1
            assert bob_all[0]["status"] == "active"
            assert bob_all[0]["content"] == "Current active content"

            # Reversed order (active before superseded) also preserves the active item.
            reversed_backup = {**backup, "items": list(reversed(backup["items"]))}
            carol_imp = await carol.post(
                "/api/v1/memories/import",
                json={"backup": reversed_backup, "conflict_mode": "skip"},
            )
            assert carol_imp.status_code == 200
            assert carol_imp.json() == {
                "imported": 1,
                "updated": 0,
                "skipped": 1,
                "deferred_embeddings": 0,
            }
            carol_all = (await carol.get("/api/v1/memories?status=all")).json()["items"]
            assert len(carol_all) == 1
            assert carol_all[0]["status"] == "active"
            assert carol_all[0]["content"] == "Current active content"

            # Overwrite updates existing match once with the active entry.
            overwrite_imp = await bob.post(
                "/api/v1/memories/import",
                json={"backup": reversed_backup, "conflict_mode": "overwrite"},
            )
            assert overwrite_imp.status_code == 200
            assert overwrite_imp.json() == {
                "imported": 0,
                "updated": 1,
                "skipped": 1,
                "deferred_embeddings": 0,
            }
            bob_detail = (await bob.get(f"/api/v1/memories/{bob_all[0]['id']}")).json()
            assert bob_detail["memory"]["status"] == "active"
            assert bob_detail["memory"]["content"] == "Current active content"
            assert len(bob_detail["revisions"]) == 2
        finally:
            await alice.aclose()
            await bob.aclose()
            await carol.aclose()


@pytest.mark.asyncio
async def test_import_revalidates_conflict_key_after_embedding_wait(app_factory) -> None:
    class _PausingEmbeddingClient(FakeEmbeddingClient):
        def __init__(self, settings) -> None:
            super().__init__(settings)
            self.pause_next = False
            self.started = asyncio.Event()
            self.release = asyncio.Event()

        async def embed_texts(self, texts: list[str]) -> list[list[float]] | None:
            if self.pause_next:
                self.pause_next = False
                self.started.set()
                await self.release.wait()
            return await super().embed_texts(texts)

    embed_stub = _PausingEmbeddingClient(make_test_settings())
    app, _ = app_factory(embed_client=embed_stub)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "race_imp_alice")
        other = AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://127.0.0.1:8200",
            cookies=alice.cookies,
        )
        try:
            # Subcase A: target row is renamed while embedding is in flight; must not overwrite it.
            created_a = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Rule A",
                    "content": "Initial A",
                },
            )
            assert created_a.status_code == 201
            mem_a_id = created_a.json()["memory"]["id"]

            backup_a = {
                "schema_version": 1,
                "exported_at": "2026-12-29T00:00:00Z",
                "items": [
                    {
                        "scope": "global",
                        "category": "decision",
                        "title": "Rule A",
                        "content": "Backup A content",
                        "tags": ["restored"],
                        "pinned": False,
                        "status": "active",
                    }
                ],
            }
            embed_stub.pause_next = True
            import_task = asyncio.create_task(
                alice.post(
                    "/api/v1/memories/import",
                    json={"backup": backup_a, "conflict_mode": "overwrite"},
                )
            )
            await asyncio.wait_for(embed_stub.started.wait(), timeout=5.0)
            rename_resp = await other.patch(
                f"/api/v1/memories/{mem_a_id}",
                json={
                    "title": "Rule B",
                    "content": "Renamed concurrently",
                    "change_note": "Concurrent rename",
                },
            )
            assert rename_resp.status_code == 200
            embed_stub.release.set()

            imp_a = await asyncio.wait_for(import_task, timeout=5.0)
            assert imp_a.status_code == 200
            assert imp_a.json() == {
                "imported": 1,
                "updated": 0,
                "skipped": 0,
                "deferred_embeddings": 0,
            }
            detail_a = (await alice.get(f"/api/v1/memories/{mem_a_id}")).json()
            assert detail_a["memory"]["title"] == "Rule B"
            assert detail_a["memory"]["content"] == "Renamed concurrently"
            assert all(
                rev["change_note"] != "Overwritten by backup import"
                for rev in detail_a["revisions"]
            )
            items_a = (await alice.get("/api/v1/memories?status=all")).json()["items"]
            created_rule_a = next(m for m in items_a if m["title"] == "Rule A")
            assert created_rule_a["id"] != mem_a_id
            assert created_rule_a["content"] == "Backup A content"
            assert created_rule_a["has_embedding"] is True

            # Subcase B: original row renamed away AND another row now owns the conflict key.
            created_x = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "fact",
                    "title": "Rule X",
                    "content": "Original X",
                    "force": True,
                },
            )
            assert created_x.status_code == 201
            mem_x_id = created_x.json()["memory"]["id"]

            backup_x = {
                "schema_version": 1,
                "exported_at": "2026-12-29T00:00:00Z",
                "items": [
                    {
                        "scope": "global",
                        "category": "fact",
                        "title": "Rule X",
                        "content": "Backup X content",
                        "tags": [],
                        "pinned": False,
                        "status": "active",
                    }
                ],
            }
            embed_stub.started.clear()
            embed_stub.release.clear()
            embed_stub.pause_next = True
            import_task_x = asyncio.create_task(
                alice.post(
                    "/api/v1/memories/import",
                    json={"backup": backup_x, "conflict_mode": "overwrite"},
                )
            )
            await asyncio.wait_for(embed_stub.started.wait(), timeout=5.0)
            rename_x = await other.patch(
                f"/api/v1/memories/{mem_x_id}",
                json={"title": "Rule Y", "content": "Renamed X"},
            )
            assert rename_x.status_code == 200
            replacement_x = await other.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "fact",
                    "title": "Rule X",
                    "content": "New owner of Rule X",
                    "force": True,
                },
            )
            assert replacement_x.status_code == 201
            new_x_id = replacement_x.json()["memory"]["id"]
            embed_stub.release.set()

            imp_x = await asyncio.wait_for(import_task_x, timeout=5.0)
            assert imp_x.status_code == 200
            assert imp_x.json() == {
                "imported": 0,
                "updated": 1,
                "skipped": 0,
                "deferred_embeddings": 0,
            }
            detail_x_old = (await alice.get(f"/api/v1/memories/{mem_x_id}")).json()
            assert detail_x_old["memory"]["title"] == "Rule Y"
            assert detail_x_old["memory"]["content"] == "Renamed X"
            detail_x_new = (await alice.get(f"/api/v1/memories/{new_x_id}")).json()
            assert detail_x_new["memory"]["title"] == "Rule X"
            assert detail_x_new["memory"]["content"] == "Backup X content"
        finally:
            await alice.aclose()
            await other.aclose()


@pytest.mark.asyncio
async def test_export_uses_consistent_snapshot_under_concurrent_edit(
    app_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sqlalchemy.ext.asyncio import AsyncSession

    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "snap_exp_alice")
        editor = AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://127.0.0.1:8200",
            cookies=alice.cookies,
        )
        try:
            created = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Snapshot target",
                    "content": "Snapshot v1",
                },
            )
            assert created.status_code == 201
            mem_id = created.json()["memory"]["id"]

            orig_execute = AsyncSession.execute
            injected = False

            async def _execute_with_concurrent_edit(self, statement, *args, **kwargs):
                nonlocal injected
                result = await orig_execute(self, statement, *args, **kwargs)
                sql_text = str(statement)
                if not injected and "FROM memory_revisions" not in sql_text and (
                    "FROM memories" in sql_text and "ORDER BY memories.seq_num" in sql_text
                ):
                    injected = True
                    edit_resp = await editor.patch(
                        f"/api/v1/memories/{mem_id}",
                        json={"content": "Snapshot v2", "change_note": "Concurrent edit"},
                    )
                    assert edit_resp.status_code == 200
                return result

            monkeypatch.setattr(AsyncSession, "execute", _execute_with_concurrent_edit)
            exp = await alice.get("/api/v1/memories/export")
            monkeypatch.undo()

            assert injected is True
            assert exp.status_code == 200
            items = exp.json()["items"]
            assert len(items) == 1
            assert items[0]["content"] == "Snapshot v1"
            assert [rev["version"] for rev in items[0]["revisions"]] == [1]
            assert items[0]["revisions"][0]["content"] == "Snapshot v1"

            # Subsequent read observes the committed concurrent edit.
            after = (await alice.get(f"/api/v1/memories/{mem_id}")).json()
            assert after["memory"]["content"] == "Snapshot v2"
            assert len(after["revisions"]) == 2
        finally:
            await alice.aclose()
            await editor.aclose()


@pytest.mark.asyncio
async def test_scoped_taxonomy_and_tag_filtering_special_chars(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "facet_alice")
        try:
            m_global = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "decision",
                        "title": "Global C++ and CJK rule",
                        "content": "Always compile with warnings.",
                        "tags": ["C++", "# 中文 标签"],
                    },
                )
            ).json()["memory"]
            m_proj = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "project:acme-web",
                        "category": "pitfall",
                        "title": "Project C# gotcha",
                        "content": "Watch out for nullable warnings.",
                        "tags": ["c#", "acme-only"],
                    },
                )
            ).json()["memory"]
            m_arch = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "project:acme-web",
                        "category": "fact",
                        "title": "Archived legacy tag entry",
                        "content": "No longer active.",
                        "tags": ["old-tag"],
                        "force": True,
                    },
                )
            ).json()["memory"]
            arch_resp = await alice.post(
                f"/api/v1/memories/{m_arch['id']}/archive",
                json={"reason": "obsolete"},
            )
            assert arch_resp.status_code == 200

            # Tag filtering works with special characters, CJK, and uppercase/# prefixes.
            res_cpp = (await alice.get("/api/v1/memories", params={"tag": "#C++"})).json()
            assert [item["id"] for item in res_cpp["items"]] == [m_global["id"]]

            res_cjk = (await alice.get("/api/v1/memories", params={"tag": "中文-标签"})).json()
            assert [item["id"] for item in res_cjk["items"]] == [m_global["id"]]

            res_cs = (await alice.get("/api/v1/memories", params={"tag": "c#"})).json()
            assert [item["id"] for item in res_cs["items"]] == [m_proj["id"]]

            # Scoped taxonomy only exposes tags present in the selected scope/category/status,
            # guaranteeing every returned tag produces >= 1 matching memory.
            tax_proj = (
                await alice.get("/api/v1/taxonomy", params={"scope": "project:acme-web"})
            ).json()
            proj_tags = {t["tag"]: t["count"] for t in tax_proj["tags"]}
            assert proj_tags == {"acme-only": 1, "c#": 1}
            assert "c++" not in proj_tags
            assert "old-tag" not in proj_tags
            assert {c["category"]: c["count"] for c in tax_proj["categories"]} == {"pitfall": 1}

            for tag_name, expected_count in proj_tags.items():
                filtered = (
                    await alice.get(
                        "/api/v1/memories",
                        params={"scope": "project:acme-web", "tag": tag_name, "status": "active"},
                    )
                ).json()
                assert filtered["total"] == expected_count

            tax_arch = (
                await alice.get("/api/v1/taxonomy", params={"status": "archived"})
            ).json()
            assert {t["tag"]: t["count"] for t in tax_arch["tags"]} == {"old-tag": 1}
            proj_scope_stat = next(
                s for s in tax_arch["scopes"] if s["scope"] == "project:acme-web"
            )
            assert proj_scope_stat["active_count"] == 1
            assert proj_scope_stat["filtered_count"] == 1
            assert proj_scope_stat["total_count"] == 2

            # Filtering by category updates scope filtered_count while preserving active_count.
            tax_decision = (
                await alice.get(
                    "/api/v1/taxonomy",
                    params={"status": "active", "category": "decision"},
                )
            ).json()
            by_scope = {s["scope"]: s for s in tax_decision["scopes"]}
            assert by_scope["global"]["active_count"] == 1
            assert by_scope["global"]["filtered_count"] == 1
            assert by_scope["project:acme-web"]["active_count"] == 1
            assert by_scope["project:acme-web"]["filtered_count"] == 0
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_supersedes_id_normalization_and_status_guard(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "sup_guard_alice")
        try:
            first = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Use PostgreSQL 17",
                    "content": "Single database for vector and trigram search.",
                    "tags": ["postgres"],
                },
            )
            assert first.status_code == 201
            m1 = first.json()["memory"]

            # Empty/whitespace supersedes_id must normalize to None and still trigger dedup.
            dup_blank = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Use PostgreSQL 17",
                    "content": "Single database for vector and trigram search.",
                    "tags": ["postgres"],
                    "supersedes_id": "   ",
                },
            )
            assert dup_blank.status_code == 409
            assert dup_blank.json()["error"]["code"] == "duplicate_suspected"

            # Valid supersede marks M-1 as superseded.
            second = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Use PostgreSQL 17 with pgvector",
                    "content": "Updated architecture rationale.",
                    "tags": ["postgres"],
                    "supersedes_id": m1["ref"],
                },
            )
            assert second.status_code == 201

            # Re-superseding an already superseded memory must be rejected with 409.
            third = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Third attempt",
                    "content": "Cannot supersede a non-active entry.",
                    "tags": ["postgres"],
                    "supersedes_id": m1["ref"],
                },
            )
            assert third.status_code == 409
            assert third.json()["error"]["code"] == "memory_not_active"
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_concurrent_create_and_import_serialize_dedup(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "race_alice")
        alice_b = AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
        )
        login_b = await alice_b.post(
            "/api/v1/auth/login",
            json={"username": "race_alice", "password": "StrongPass123!"},
        )
        assert login_b.status_code == 200
        try:
            payload = {
                "scope": "project:acme-web",
                "category": "pitfall",
                "title": "Concurrent duplicate check",
                "content": "Only one concurrent write should win without force.",
                "tags": ["concurrency"],
            }
            r1, r2 = await asyncio.gather(
                alice.post("/api/v1/memories", json=payload),
                alice_b.post("/api/v1/memories", json=payload),
            )
            statuses = sorted([r1.status_code, r2.status_code])
            assert statuses == [201, 409]
            listed = (await alice.get("/api/v1/memories")).json()
            assert listed["total"] == 1
            assert listed["items"][0]["ref"] == "M-1"

            # Concurrent skip imports with the same payload should only create one record.
            backup_body = {
                "backup": {
                    "schema_version": 1,
                    "exported_at": "2026-12-30T00:00:00Z",
                    "items": [
                        {
                            "scope": "global",
                            "category": "fact",
                            "title": "Concurrent import entry",
                            "content": "Imported safely once.",
                            "tags": ["backup"],
                            "pinned": False,
                            "status": "active",
                        }
                    ],
                },
                "conflict_mode": "skip",
            }
            i1, i2 = await asyncio.gather(
                alice.post("/api/v1/memories/import", json=backup_body),
                alice_b.post("/api/v1/memories/import", json=backup_body),
            )
            assert i1.status_code == 200 and i2.status_code == 200
            imported_sum = i1.json()["imported"] + i2.json()["imported"]
            skipped_sum = i1.json()["skipped"] + i2.json()["skipped"]
            assert imported_sum == 1
            assert skipped_sum == 1
        finally:
            await alice.aclose()
            await alice_b.aclose()


@pytest.mark.asyncio
async def test_overwrite_import_clears_stale_superseded_by(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "sup_import_alice")
        try:
            m1 = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "decision",
                        "title": "Cache backend choice",
                        "content": "Use Redis for session cache.",
                        "tags": ["cache"],
                    },
                )
            ).json()["memory"]
            backup_before = (await alice.get("/api/v1/memories/export")).json()

            m2_resp = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Cache backend choice v2",
                    "content": "Use PostgreSQL unlogged tables instead.",
                    "tags": ["cache"],
                    "supersedes_id": m1["ref"],
                },
            )
            assert m2_resp.status_code == 201

            before_restore = (await alice.get(f"/api/v1/memories/{m1['id']}")).json()["memory"]
            assert before_restore["status"] == "superseded"
            assert before_restore["superseded_by"] is not None

            imp = await alice.post(
                "/api/v1/memories/import",
                json={"backup": backup_before, "conflict_mode": "overwrite"},
            )
            assert imp.status_code == 200
            assert imp.json()["updated"] == 1

            after_restore = (await alice.get(f"/api/v1/memories/{m1['id']}")).json()["memory"]
            assert after_restore["status"] == "active"
            assert after_restore["superseded_by"] is None
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_shared_reembed_skips_memory_edited_during_embedding(app_factory) -> None:
    from app.db import get_session_factory
    from app.services import memory_service

    app, embed = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "cli_reembed_alice")
        try:
            embed.failing = True
            created = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "fact",
                        "title": "Primary datastore",
                        "content": "Redis",
                        "tags": ["db"],
                    },
                )
            ).json()["memory"]
            assert created["has_embedding"] is False

            embed.failing = False
            old_vec = make_basis_vector([(60, 1.0)])

            class RacingEmbedClient(FakeEmbeddingClient):
                async def embed_texts(self, texts: list[str]) -> list[list[float]] | None:
                    # Simulate a concurrent Web edit that updates content + writes a fresh vector.
                    patch_resp = await alice.patch(
                        f"/api/v1/memories/{created['id']}",
                        json={"content": "PostgreSQL", "change_note": "Switch datastore"},
                    )
                    assert patch_resp.status_code == 200
                    return [old_vec for _ in texts]

            racing_client = RacingEmbedClient(make_test_settings(embed_model="racing-embed"))
            async with get_session_factory()() as db:
                res = await memory_service.reembed_memories(
                    db,
                    embed_client=racing_client,
                    user_id=None,
                    reembed_all=True,
                )
            assert res.processed == 1
            assert res.succeeded == 0

            async with get_session_factory()() as db:
                refreshed = (
                    await db.execute(select(Memory).where(Memory.id == created["id"]))
                ).scalar_one()
                assert refreshed.content == "PostgreSQL"
                assert refreshed.embedding_model == embed.model

            # CLI mode (active_only=False) also backfills/rebuilds archived memories so later
            # restore keeps consistent vectors, while Web mode (active_only=True) stays active-only.
            embed.failing = True
            archived_mem = (
                await alice.post(
                    "/api/v1/memories",
                    json={
                        "scope": "global",
                        "category": "fact",
                        "title": "Archived deferred note",
                        "content": "Historical Redis note",
                        "tags": ["db"],
                        "force": True,
                    },
                )
            ).json()["memory"]
            arch_resp = await alice.post(
                f"/api/v1/memories/{archived_mem['id']}/archive",
                json={"reason": "historical"},
            )
            assert arch_resp.status_code == 200

            embed.failing = False
            async with get_session_factory()() as db:
                web_res = await memory_service.reembed_user_memories(
                    db,
                    user_id=created["id"] and (
                        await db.execute(select(Memory.user_id).where(Memory.id == created["id"]))
                    ).scalar_one(),
                    embed_client=embed,
                )
                assert web_res.processed == 0

                cli_res = await memory_service.reembed_memories(
                    db,
                    embed_client=embed,
                    user_id=None,
                    reembed_all=False,
                    active_only=False,
                )
                assert cli_res.processed == 1
                assert cli_res.succeeded == 1
                assert cli_res.remaining == 0

                restored_row = (
                    await db.execute(select(Memory).where(Memory.id == archived_mem["id"]))
                ).scalar_one()
                assert restored_row.embedding is not None
                assert restored_row.embedding_model == embed.model
        finally:
            await alice.aclose()
