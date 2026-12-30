from __future__ import annotations

import math

import httpx
import pytest
from asgi_lifespan import LifespanManager
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from app.services.embedding import EmbeddingClient
from tests.conftest import (
    FakeEmbeddingClient,
    _get_test_database_url,
    create_user_client,
    make_basis_vector,
    make_test_settings,
)


class DistinctRecallEmbeddingClient(FakeEmbeddingClient):
    """Give project, global, and secondary CSP records distinct cosine distances."""

    def _encode(self, value: str) -> list[float]:
        if "Global iframe security policy" in value:
            return make_basis_vector([(10, 0.6), (70, 0.8)], dim=self.dim)
        if "Acme Web deploy checklist" in value:
            return make_basis_vector([(10, 0.4), (40, 0.9)], dim=self.dim)
        if "Acme Web 预览沙箱 CSP" in value:
            return make_basis_vector([(10, 1.0)], dim=self.dim)
        return super()._encode(value)


@pytest.mark.asyncio
async def test_hybrid_recall_rrf_scope_tags_and_progressive_disclosure(app_factory) -> None:
    embed_stub = DistinctRecallEmbeddingClient(make_test_settings())
    app, _ = app_factory(embed_client=embed_stub)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "recall_alice")
        bob, _ = await create_user_client(app, "recall_bob")
        try:
            payloads = [
                {
                    "scope": "project:acme-web",
                    "category": "decision",
                    "title": "Acme Web 预览沙箱 CSP",
                    "content": "Configure strict sandbox CSP rules for embedded HTML widgets.",
                    "tags": ["csp", "security"],
                    "pinned": False,
                    "force": True,
                },
                {
                    "scope": "global",
                    "category": "preference",
                    "title": "Global iframe security policy",
                    "content": "Prefer strict iframe sandbox defaults across personal sites.",
                    "tags": ["security"],
                    "pinned": True,
                    "force": True,
                },
                {
                    "scope": "project:other",
                    "category": "pitfall",
                    "title": "Other project CSP note",
                    "content": "Should not appear when scoped to project:acme-web.",
                    "tags": ["csp"],
                    "pinned": False,
                    "force": True,
                },
                {
                    "scope": "global",
                    "category": "architecture",
                    "title": "PostgreSQL pgvector HNSW tuning",
                    "content": "Use vector_cosine_ops with HNSW for 1024-dim embeddings.",
                    "tags": ["postgres", "pgvector"],
                    "pinned": False,
                    "force": True,
                },
                {
                    "scope": "project:acme-web",
                    "category": "workflow",
                    "title": "Acme Web deploy checklist",
                    "content": "Run docker compose up and check CSP headers via caddy.",
                    "tags": ["deploy"],
                    "pinned": False,
                    "force": True,
                },
            ]
            for item in payloads:
                resp = await alice.post("/api/v1/memories", json=item)
                assert resp.status_code == 201, resp.text

            # Bob adds a matching record that must never leak to Alice.
            bob_mem = await bob.post(
                "/api/v1/memories",
                json={
                    "scope": "project:acme-web",
                    "category": "decision",
                    "title": "Bob secret CSP policy",
                    "content": "Top secret Bob CSP settings.",
                    "tags": ["csp"],
                    "force": True,
                },
            )
            assert bob_mem.status_code == 201

            # Project + include_global=true excludes project:other and Bob's memory.
            dbg = await alice.post(
                "/api/v1/recall/debug",
                json={
                    "query": "Acme Web 预览沙箱 CSP",
                    "scope": "project:acme-web",
                    "include_global": True,
                    "tags": ["csp"],
                    "strict_tags": False,
                    "limit": 8,
                    "full_content_limit": 2,
                },
            )
            assert dbg.status_code == 200
            data = dbg.json()
            assert data["embedding_used"] is True
            results_by_title = {r["memory"]["title"]: r for r in data["results"]}
            titles = [r["memory"]["title"] for r in data["results"]]
            assert titles[0] == "Acme Web 预览沙箱 CSP"
            assert "Other project CSP note" not in titles
            assert "Bob secret CSP policy" not in titles
            project_hit = results_by_title["Acme Web 预览沙箱 CSP"]
            global_hit = results_by_title["Global iframe security policy"]
            deploy_hit = results_by_title["Acme Web deploy checklist"]
            # Verify semantic ranking and fused ranking independently.
            assert project_hit["scores"]["semantic_score"] > global_hit["scores"]["semantic_score"]
            assert global_hit["scores"]["semantic_score"] > deploy_hit["scores"]["semantic_score"]
            assert project_hit["scores"]["semantic_rank"] == 1
            assert global_hit["scores"]["semantic_rank"] == 2
            assert deploy_hit["scores"]["semantic_rank"] == 3
            assert project_hit["rank"] == 1
            assert project_hit["scores"]["scope_bonus"] == 0.15
            assert project_hit["scores"]["tag_overlap"] == 1.0
            assert project_hit["scores"]["keyword_rank"] == 1

            # Soft tag filter keeps non-matching tag hits; progressive disclosure trims content.
            mcp_items = data["mcp_preview_payload"]["items"]
            assert len(mcp_items) >= 3
            assert mcp_items[0]["content_included"] is True
            assert mcp_items[0]["content"] is not None
            assert mcp_items[1]["content_included"] is True
            assert mcp_items[2]["content_included"] is False
            assert mcp_items[2]["content"] is None

            # strict_tags=true enforces hard containment.
            strict = await alice.post(
                "/api/v1/recall/debug",
                json={
                    "query": "CSP",
                    "scope": "project:acme-web",
                    "include_global": True,
                    "tags": ["csp"],
                    "strict_tags": True,
                },
            )
            assert strict.status_code == 200
            assert [r["memory"]["title"] for r in strict.json()["results"]] == [
                "Acme Web 预览沙箱 CSP"
            ]

            # include_global=false excludes global memories.
            proj_only = await alice.post(
                "/api/v1/recall/debug",
                json={
                    "query": "iframe security",
                    "scope": "project:acme-web",
                    "include_global": False,
                },
            )
            assert proj_only.status_code == 200
            assert all(
                r["memory"]["scope"] == "project:acme-web" for r in proj_only.json()["results"]
            )

            # Empty query ranks pinned first.
            browse = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "", "limit": 5, "full_content_limit": 3},
            )
            assert browse.status_code == 200
            assert browse.json()["embedding_used"] is False
            assert browse.json()["results"][0]["memory"]["pinned"] is True

            # Embedding failure degrades gracefully to pg_trgm keyword recall.
            embed_stub.failing = True
            degraded = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "pgvector HNSW", "scope": "global"},
            )
            assert degraded.status_code == 200
            assert degraded.json()["embedding_used"] is False
            degraded_by_title = {
                r["memory"]["title"]: r for r in degraded.json()["results"]
            }
            assert degraded_by_title["PostgreSQL pgvector HNSW tuning"]["scores"][
                "keyword_rank"
            ] == 1
            assert degraded_by_title["PostgreSQL pgvector HNSW tuning"]["scores"][
                "keyword_score"
            ] == 1.25

            # With zero trigram overlap on the unrelated pinned row, the exact hit ranks first.
            degraded_exact = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "vector_cosine_ops", "scope": "global"},
            )
            assert degraded_exact.status_code == 200
            assert degraded_exact.json()["embedding_used"] is False
            assert (
                degraded_exact.json()["results"][0]["memory"]["title"]
                == "PostgreSQL pgvector HNSW tuning"
            )

            # Zero-hit query is recorded in audit logs and filterable.
            miss = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "qxzjvwk777888"},
            )
            assert miss.status_code == 200
            assert miss.json()["results"] == []

            audit_zero = await alice.get("/api/v1/audit?only_zero_hits=true")
            assert audit_zero.status_code == 200
            assert audit_zero.json()["total"] == 1
            assert audit_zero.json()["items"][0]["query_text"] == "qxzjvwk777888"
            assert audit_zero.json()["items"][0]["source"] == "web"
        finally:
            await alice.aclose()
            await bob.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "raw_response",
    [
        httpx.Response(200, json=["not", "an", "object"]),
        httpx.Response(
            200,
            json={
                "data": [
                    {"index": 0, "embedding": make_basis_vector([(10, 1.0)])},
                    {"index": "1", "embedding": make_basis_vector([(20, 1.0)])},
                ]
            },
        ),
        httpx.Response(
            200,
            json={"data": [{"index": True, "embedding": make_basis_vector([(10, 1.0)])}]},
        ),
        httpx.Response(
            200,
            json={"data": [{"index": 0, "embedding": [0.0] * 1024}]},
        ),
        httpx.Response(
            200,
            content='{"data":[{"index":0,"embedding":[' + ",".join(["NaN"] * 1024) + "]}]}",
            headers={"Content-Type": "application/json"},
        ),
        httpx.Response(
            200,
            json={"data": [{"index": 0, "embedding": [1e300] * 1024}]},
        ),
        httpx.Response(
            200,
            json={"data": [{"index": 0, "embedding": [True] + [0.0] * 1023}]},
        ),
        httpx.Response(
            200,
            json={"data": [{"index": 0, "embedding": [1e18] * 1024}]},
        ),
        httpx.Response(
            200,
            json={"data": [{"index": 0, "embedding": [1e20] * 1024}]},
        ),
        httpx.Response(
            200,
            json={"data": [{"index": 0, "embedding": [1e-25] * 1024}]},
        ),
        httpx.Response(
            200,
            json={"data": [{"index": 0, "embedding": [1e-38] + [0.0] * 1023}]},
        ),
        httpx.Response(
            200,
            json={"data": [{"index": 0, "embedding": [1e38] + [0.0] * 1023}]},
        ),
    ],
)
async def test_http_mock_malformed_embedding_degrades_write_and_recall(
    app_factory,
    raw_response: httpx.Response,
) -> None:
    transport = httpx.MockTransport(lambda _request: raw_response)
    cfg = make_test_settings()
    bad_embed_client = EmbeddingClient(cfg, transport=transport)
    app, _ = app_factory(settings=cfg, embed_client=bad_embed_client)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "embed_bad_alice")
        try:
            created = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "pitfall",
                    "title": "Malformed embedding fallback",
                    "content": "Keyword recall must still locate this record.",
                    "tags": ["embedding"],
                },
            )
            assert created.status_code == 201, created.text
            assert created.json()["embedding_status"] == "deferred"
            assert created.json()["memory"]["has_embedding"] is False

            recalled = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "Malformed embedding fallback"},
            )
            assert recalled.status_code == 200, recalled.text
            body = recalled.json()
            assert body["embedding_used"] is False
            assert body["results"][0]["memory"]["title"] == "Malformed embedding fallback"
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_http_mock_embedding_reorders_out_of_order_batch_indices() -> None:
    v0 = make_basis_vector([(0, 1.0)])
    v1 = make_basis_vector([(10, 1.0)])
    transport = httpx.MockTransport(
        lambda _request: httpx.Response(
            200,
            json={
                "data": [
                    {"index": 1, "embedding": v1},
                    {"index": 0, "embedding": v0},
                ]
            },
        )
    )
    client = EmbeddingClient(make_test_settings(), transport=transport)
    result = await client.embed_texts(["first", "second"])
    assert result == [v0, v1]


@pytest.mark.asyncio
async def test_weak_keyword_match_is_returned_when_embedding_returns_503(app_factory) -> None:
    transport = httpx.MockTransport(lambda _request: httpx.Response(503, text="unavailable"))
    cfg = make_test_settings()
    embed_client = EmbeddingClient(cfg, transport=transport)
    app, _ = app_factory(settings=cfg, embed_client=embed_client)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "weak_kw_alice")
        try:
            created = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "decision",
                    "title": "Database connection pooling settings",
                    "content": "Set NullPool for isolated test sessions and keep timeouts bounded.",
                    "tags": ["sqlalchemy"],
                },
            )
            assert created.status_code == 201, created.text
            assert created.json()["embedding_status"] == "deferred"

            recalled = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "what about slow query retries"},
            )
            assert recalled.status_code == 200, recalled.text
            body = recalled.json()
            assert body["embedding_used"] is False
            assert len(body["results"]) == 1
            scores = body["results"][0]["scores"]
            assert 0.0 < scores["keyword_score"] < 0.15
            assert scores["keyword_rank"] == 1
            assert scores["semantic_rank"] is None
            assert scores["semantic_score"] == 0.0

            # Controlled degraded ranking: stronger keyword hit ranks ahead of weaker unpinned hit.
            weaker_other = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "preference",
                    "title": "General API style notes",
                    "content": "Keep query schemas flat and documented.",
                    "tags": ["api"],
                    "pinned": False,
                },
            )
            assert weaker_other.status_code == 201
            ranked = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "connection pooling"},
            )
            assert ranked.status_code == 200
            ranked_items = ranked.json()["results"]
            assert ranked_items[0]["memory"]["title"] == "Database connection pooling settings"
            assert ranked_items[0]["scores"]["keyword_rank"] == 1
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_corrupted_db_vector_nonfinite_cosine_is_blocked_from_responses(
    app_factory,
) -> None:
    embed_stub = FakeEmbeddingClient(make_test_settings())
    app, _ = app_factory(embed_client=embed_stub)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "nan_vec_alice")
        try:
            created = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "pitfall",
                    "title": "Extreme vector guard",
                    "content": "Database vector corruption must not leak NaN or null scores.",
                    "tags": ["pgvector"],
                },
            )
            assert created.status_code == 201
            mem_id = created.json()["memory"]["id"]

            # Bypass EmbeddingClient to simulate a pre-existing extreme float4 vector in PG17.
            extreme_vec = "[" + ",".join(["1e20"] * 1024) + "]"
            engine = create_async_engine(_get_test_database_url(), poolclass=NullPool)
            try:
                async with engine.begin() as conn:
                    await conn.execute(
                        text(
                            "UPDATE memories SET embedding = CAST(:vec AS vector) WHERE id = :id"
                        ),
                        {"vec": extreme_vec, "id": mem_id},
                    )
                    cosine = (
                        await conn.execute(
                            text(
                                "SELECT 1.0 - (embedding <=> embedding) "
                                "FROM memories WHERE id = :id"
                            ),
                            {"id": mem_id},
                        )
                    ).scalar_one()
                    assert math.isnan(float(cosine))
            finally:
                await engine.dispose()

            recalled = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "Extreme vector guard"},
            )
            assert recalled.status_code == 200, recalled.text
            res = recalled.json()["results"][0]
            assert res["memory"]["id"] == mem_id
            assert res["scores"]["semantic_score"] == 0.0
            assert res["scores"]["semantic_rank"] is None
            assert res["scores"]["keyword_rank"] == 1
            assert math.isfinite(res["scores"]["final_score"])

            dup_check = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "pitfall",
                    "title": "Extreme vector guard copy",
                    "content": "Database vector corruption must not trigger NaN collision.",
                    "tags": ["pgvector"],
                },
            )
            assert dup_check.status_code == 201, dup_check.text
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_malformed_embed_base_url_degrades_write_and_recall(app_factory) -> None:
    cfg = make_test_settings(embed_base_url="http://[invalid/v1")
    embed_client = EmbeddingClient(cfg)
    app, _ = app_factory(settings=cfg, embed_client=embed_client)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "bad_url_alice")
        try:
            created = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "workflow",
                    "title": "Malformed endpoint fallback",
                    "content": "Invalid embed URL must not break memory writes.",
                    "tags": ["embed"],
                },
            )
            assert created.status_code == 201, created.text
            assert created.json()["embedding_status"] == "deferred"
            assert created.json()["memory"]["has_embedding"] is False

            recalled = await alice.post(
                "/api/v1/recall/debug",
                json={"query": "Malformed endpoint fallback"},
            )
            assert recalled.status_code == 200, recalled.text
            body = recalled.json()
            assert body["embedding_used"] is False
            assert body["results"][0]["memory"]["title"] == "Malformed endpoint fallback"
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_embed_send_dimensions_flag_controls_request_payload() -> None:
    import json

    captured_payloads: list[dict[str, object]] = []
    vec = make_basis_vector([(0, 1.0)])

    def _handler(request: httpx.Request) -> httpx.Response:
        captured_payloads.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": vec}]})

    transport = httpx.MockTransport(_handler)
    cfg_default = make_test_settings(embed_send_dimensions=False, embed_dim=1024)
    client_default = EmbeddingClient(cfg_default, transport=transport)
    assert await client_default.embed_text("hello") == vec
    assert "dimensions" not in captured_payloads[0]

    cfg_dims = make_test_settings(embed_send_dimensions=True, embed_dim=1024)
    client_dims = EmbeddingClient(cfg_dims, transport=transport)
    assert await client_dims.embed_text("hello") == vec
    assert captured_payloads[1]["dimensions"] == 1024


@pytest.mark.asyncio
async def test_taxonomy_deferred_count_and_web_reembed_endpoint(app_factory) -> None:
    embed_stub = FakeEmbeddingClient(make_test_settings(), failing=True)
    app, _ = app_factory(embed_client=embed_stub)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "reembed_alice")
        bob, _ = await create_user_client(app, "reembed_bob")
        try:
            m1 = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "fact",
                    "title": "Deferred one",
                    "content": "First deferred memory",
                },
            )
            m2 = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "fact",
                    "title": "Deferred two",
                    "content": "Second deferred memory",
                },
            )
            m3 = await alice.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "fact",
                    "title": "Deferred archived",
                    "content": "Archived record excluded from deferred count",
                },
            )
            assert m1.status_code == 201 and m2.status_code == 201 and m3.status_code == 201
            await alice.post(f"/api/v1/memories/{m3.json()['memory']['id']}/archive")

            tax = await alice.get("/api/v1/taxonomy")
            assert tax.status_code == 200
            assert tax.json()["deferred_embedding_count"] == 2
            assert (await bob.get("/api/v1/taxonomy")).json()["deferred_embedding_count"] == 0

            # Failing embedding reports processed=2, failed=2, remaining=2.
            failed_resp = await alice.post("/api/v1/memories/reembed")
            assert failed_resp.status_code == 200
            assert failed_resp.json() == {
                "configured": True,
                "processed": 2,
                "succeeded": 0,
                "failed": 2,
                "remaining": 2,
            }

            # Bob cannot trigger backfill on Alice's rows.
            bob_reembed = await bob.post("/api/v1/memories/reembed")
            assert bob_reembed.status_code == 200
            assert bob_reembed.json() == {
                "configured": True,
                "processed": 0,
                "succeeded": 0,
                "failed": 0,
                "remaining": 0,
            }

            # Unconfigured embedding returns configured=False with exact remaining count.
            unconf_cfg = make_test_settings(embed_base_url="")
            unconf_client = EmbeddingClient(unconf_cfg)
            from app.deps import get_embed_client

            app.dependency_overrides[get_embed_client] = lambda: unconf_client
            unconf_resp = await alice.post("/api/v1/memories/reembed")
            assert unconf_resp.status_code == 200
            assert unconf_resp.json() == {
                "configured": False,
                "processed": 0,
                "succeeded": 0,
                "failed": 0,
                "remaining": 2,
            }

            # Restore working embedding client and backfill all active deferred memories.
            embed_stub.failing = False
            app.dependency_overrides[get_embed_client] = lambda: embed_stub
            ok_resp = await alice.post("/api/v1/memories/reembed")
            assert ok_resp.status_code == 200
            assert ok_resp.json() == {
                "configured": True,
                "processed": 2,
                "succeeded": 2,
                "failed": 0,
                "remaining": 0,
            }
            assert (await alice.get("/api/v1/taxonomy")).json()["deferred_embedding_count"] == 0
            assert (await alice.get(f"/api/v1/memories/{m1.json()['memory']['id']}")).json()[
                "memory"
            ]["has_embedding"] is True
        finally:
            await alice.aclose()
            await bob.aclose()


@pytest.mark.asyncio
async def test_empty_query_browse_has_deterministic_tie_breaker(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "browse_tie_alice")
        try:
            items = [
                {
                    "scope": "global",
                    "category": "fact",
                    "title": f"Batch entry {i}",
                    "content": f"Content {i}",
                    "tags": ["batch"],
                    "pinned": False,
                    "status": "active",
                }
                for i in range(6)
            ]
            imp = await alice.post(
                "/api/v1/memories/import",
                json={
                    "backup": {
                        "schema_version": 1,
                        "exported_at": "2026-12-30T00:00:00Z",
                        "items": items,
                    },
                    "conflict_mode": "skip",
                },
            )
            assert imp.status_code == 200
            assert imp.json()["imported"] == 6

            r6 = (
                await alice.post("/api/v1/recall/debug", json={"query": "", "limit": 6})
            ).json()["results"]
            ids_6 = [item["memory"]["id"] for item in r6]
            assert len(ids_6) == 6

            for lim in (1, 2, 3, 4):
                r_lim = (
                    await alice.post("/api/v1/recall/debug", json={"query": "", "limit": lim})
                ).json()["results"]
                assert [item["memory"]["id"] for item in r_lim] == ids_6[:lim]
        finally:
            await alice.aclose()
