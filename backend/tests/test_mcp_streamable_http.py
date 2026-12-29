from __future__ import annotations

import json
from typing import Any

import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from tests.conftest import (
    FakeEmbeddingClient,
    _get_test_database_url,
    create_user_client,
    make_test_settings,
)

MCP_HEADERS = {
    "Accept": "application/json, text/event-stream",
    "Content-Type": "application/json",
}


async def _mcp_rpc(
    client: AsyncClient,
    *,
    path: str = "/mcp",
    token: str | None = None,
    extra_headers: dict[str, str] | None = None,
    req_id: int = 1,
    method: str,
    params: dict[str, Any] | None = None,
) -> tuple[int, dict[str, Any]]:
    headers = dict(MCP_HEADERS)
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)
    payload: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
    if params is not None:
        payload["params"] = params
    resp = await client.post(path, json=payload, headers=headers, follow_redirects=False)
    assert resp.status_code not in {301, 302, 307, 308}, f"unexpected redirect: {resp.status_code}"
    return resp.status_code, resp.json()


def _extract_tool_json(rpc_body: dict[str, Any]) -> dict[str, Any]:
    result = rpc_body["result"]
    assert not result.get("isError"), f"MCP tool returned error: {result}"
    if "structuredContent" in result and isinstance(result["structuredContent"], dict):
        return result["structuredContent"]
    text_block = result["content"][0]["text"]
    return json.loads(text_block)


@pytest.mark.asyncio
async def test_mcp_auth_and_full_streamable_http_tool_lifecycle(app_factory) -> None:
    embed_stub = FakeEmbeddingClient(make_test_settings())
    app, _ = app_factory(embed_client=embed_stub)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "mcp_alice")
        bob, _ = await create_user_client(app, "mcp_bob")
        anon = AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200")
        try:
            # Missing / invalid bearer token returns 401 JSON without redirect.
            s1, b1 = await _mcp_rpc(anon, method="tools/list")
            assert s1 == 401
            assert b1["error"]["code"] == "unauthorized"

            s2, b2 = await _mcp_rpc(
                anon, token="mv_deadbeef_invalidtokenvalue", method="tools/list"
            )
            assert s2 == 401
            assert b2["error"]["code"] == "unauthorized"

            # Mint tokens for Alice and Bob.
            tok_resp = await alice.post("/api/v1/tokens", json={"name": "laptop-cli"})
            assert tok_resp.status_code == 201
            alice_tok_id = tok_resp.json()["token"]["id"]
            alice_token = tok_resp.json()["plaintext_token"]

            bob_tok_resp = await bob.post("/api/v1/tokens", json={"name": "bob-cli"})
            assert bob_tok_resp.status_code == 201
            bob_token = bob_tok_resp.json()["plaintext_token"]

            # Initialize handshake works on both /mcp and /mcp/ without redirect.
            init_status, init_body = await _mcp_rpc(
                anon,
                path="/mcp",
                token=alice_token,
                req_id=1,
                method="initialize",
                params={
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "pytest-client", "version": "1.0.0"},
                },
            )
            assert init_status == 200
            assert init_body["result"]["serverInfo"]["name"] == "MemVault"
            assert "list_memory_scopes_and_tags" in init_body["result"]["instructions"]
            assert "recall_memories" in init_body["result"]["instructions"]
            assert "M-1" in init_body["result"]["instructions"]

            init_slash, _ = await _mcp_rpc(
                anon,
                path="/mcp/",
                token=alice_token,
                req_id=2,
                method="initialize",
                params={
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "pytest-client", "version": "1.0.0"},
                },
            )
            assert init_slash == 200

            # Verify exact 6 tools and published parameter schemas against docs/API_CONTRACT.md.
            list_status, list_body = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=3,
                method="tools/list",
            )
            assert list_status == 200
            tools_by_name = {t["name"]: t for t in list_body["result"]["tools"]}
            assert set(tools_by_name) == {
                "list_memory_scopes_and_tags",
                "recall_memories",
                "get_memories",
                "save_memory",
                "update_memory",
                "forget_memory",
            }

            # Verify MCP ToolAnnotations and self-describing schemas on every tool & parameter.
            for ro_tool in ("list_memory_scopes_and_tags", "recall_memories", "get_memories"):
                ann = tools_by_name[ro_tool]["annotations"]
                assert ann["readOnlyHint"] is True
                assert ann["destructiveHint"] is False
                assert ann["idempotentHint"] is True
                assert ann["openWorldHint"] is False
            for wr_tool in ("save_memory", "update_memory", "forget_memory"):
                ann = tools_by_name[wr_tool]["annotations"]
                assert ann["readOnlyHint"] is False
                assert ann["destructiveHint"] is False
                assert ann["openWorldHint"] is False
            for tool_def in tools_by_name.values():
                assert tool_def.get("description")
                assert "\n" not in tool_def["description"]
                for prop in tool_def["inputSchema"]["properties"].values():
                    assert prop.get("description")

            save_schema = tools_by_name["save_memory"]["inputSchema"]
            assert save_schema["required"] == ["scope", "category", "title", "content"]
            assert save_schema["properties"]["category"]["enum"] == [
                "preference",
                "decision",
                "pitfall",
                "architecture",
                "workflow",
                "fact",
            ]
            save_tags = save_schema["properties"]["tags"]
            assert save_tags["type"] == "array"
            assert save_tags["items"] == {"type": "string"}
            assert save_tags["default"] == []
            assert save_tags["maxItems"] == 8
            assert "anyOf" not in save_tags
            assert save_schema["properties"]["pinned"]["default"] is False
            assert save_schema["properties"]["force"]["default"] is False
            assert save_schema["properties"]["supersedes_id"]["default"] is None

            recall_schema = tools_by_name["recall_memories"]["inputSchema"]["properties"]
            assert recall_schema["query"]["default"] == ""
            assert recall_schema["include_global"]["default"] is True
            assert recall_schema["strict_tags"]["default"] is False
            assert recall_schema["limit"]["default"] == 8
            assert recall_schema["limit"]["minimum"] == 1
            assert recall_schema["limit"]["maximum"] == 50
            assert recall_schema["full_content_limit"]["default"] == 3
            assert recall_schema["full_content_limit"]["minimum"] == 0
            assert recall_schema["full_content_limit"]["maximum"] == 50
            assert tools_by_name["get_memories"]["inputSchema"]["required"] == ["ids"]
            get_ids_schema = tools_by_name["get_memories"]["inputSchema"]["properties"]["ids"]
            assert get_ids_schema["minItems"] == 1
            assert get_ids_schema["maxItems"] == 20
            assert tools_by_name["update_memory"]["inputSchema"]["required"] == ["id"]
            assert tools_by_name["forget_memory"]["inputSchema"]["required"] == ["id"]

            # 1. save_memory (create first memory; verifies case-insensitive category normalization)
            _, r_create = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=4,
                method="tools/call",
                params={
                    "name": "save_memory",
                    "arguments": {
                        "scope": "global",
                        "category": "Preference",
                        "title": "Local HTTP proxy port 7890",
                        "content": (
                            "Always use http://127.0.0.1:7890 for package and external downloads."
                        ),
                        "tags": ["#Proxy", "dev-env"],
                        "pinned": True,
                    },
                },
            )
            created = _extract_tool_json(r_create)
            assert created["status"] == "created"
            assert created["embedding_status"] == "ok"
            mem_id = created["memory"]["id"]
            assert created["memory"]["ref"] == "M-1"

            # Duplicate save_memory returns duplicate_suspected warning instead of duplicating.
            _, r_dup = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=5,
                method="tools/call",
                params={
                    "name": "save_memory",
                    "arguments": {
                        "scope": "global",
                        "category": "preference",
                        "title": "Local proxy 7890 rule",
                        "content": "Use http://127.0.0.1:7890 proxy in dev environment.",
                        "tags": ["proxy"],
                    },
                },
            )
            dup = _extract_tool_json(r_dup)
            assert dup["status"] == "duplicate_suspected"
            assert dup["similar"][0]["id"] == mem_id
            assert dup["similar"][0]["ref"] == "M-1"

            # Supersede via save_memory using lowercase short ref without wasting a sequence number.
            _, r_sup = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=6,
                method="tools/call",
                params={
                    "name": "save_memory",
                    "arguments": {
                        "scope": "global",
                        "category": "preference",
                        "title": "Local HTTP proxy port 7890 (v2)",
                        "content": "Use http://127.0.0.1:7890 and bypass localhost.",
                        "tags": ["proxy", "dev-env"],
                        "pinned": True,
                        "supersedes_id": "m-1",
                    },
                },
            )
            sup = _extract_tool_json(r_sup)
            assert sup["status"] == "created"
            assert sup["superseded_id"] == mem_id
            assert sup["superseded_ref"] == "M-1"
            assert sup["memory"]["ref"] == "M-2"
            mem_v2_id = sup["memory"]["id"]

            # 2. list_memory_scopes_and_tags
            _, r_tax = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=7,
                method="tools/call",
                params={"name": "list_memory_scopes_and_tags", "arguments": {}},
            )
            tax = _extract_tool_json(r_tax)
            assert tax["scopes"] == [{"scope": "global", "active_count": 1}]
            assert any(t["tag"] == "proxy" for t in tax["top_tags"])
            assert tax["pinned"][0]["id"] == mem_v2_id
            assert tax["pinned"][0]["ref"] == "M-2"

            # 3. recall_memories
            _, r_recall = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=8,
                method="tools/call",
                params={
                    "name": "recall_memories",
                    "arguments": {
                        "query": "7890 proxy",
                        "scope": "project:acme-web",
                        "include_global": True,
                        "limit": 5,
                        "full_content_limit": 3,
                    },
                },
            )
            rec = _extract_tool_json(r_recall)
            assert rec["embedding_used"] is True
            assert rec["total_returned"] == 1
            assert list(rec["items"][0].keys())[:2] == ["id", "ref"]
            assert rec["items"][0]["id"] == mem_v2_id
            assert rec["items"][0]["ref"] == "M-2"
            assert rec["items"][0]["content_included"] is True
            assert "hint_top_tags" in rec

            # 4. get_memories (mixed ref/ID dedup, refs, cross-tenant & overflow missing)
            bob_create = await bob.post(
                "/api/v1/memories",
                json={
                    "scope": "global",
                    "category": "fact",
                    "title": "Bob private fact",
                    "content": "Private to Bob.",
                    "tags": ["private"],
                    "force": True,
                },
            )
            bob_mem_id = bob_create.json()["memory"]["id"]
            assert bob_create.json()["memory"]["ref"] == "M-1"

            _, r_get = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=9,
                method="tools/call",
                params={
                    "name": "get_memories",
                    "arguments": {
                        "ids": [
                            "M-2",
                            mem_v2_id,
                            "m-1",
                            bob_mem_id,
                            "mem_0000000000",
                            "M-99999999999999",
                            "M-2147483648",
                        ]
                    },
                },
            )
            fetched = _extract_tool_json(r_get)
            assert [item["ref"] for item in fetched["items"]] == ["M-2", "M-1"]
            assert fetched["items"][0]["id"] == mem_v2_id
            assert fetched["items"][0]["superseded_by_ref"] is None
            assert fetched["items"][0]["supersedes"] == [mem_id]
            assert fetched["items"][0]["supersedes_refs"] == ["M-1"]
            assert fetched["items"][1]["id"] == mem_id
            assert fetched["items"][1]["superseded_by"] == mem_v2_id
            assert fetched["items"][1]["superseded_by_ref"] == "M-2"
            assert fetched["missing_ids"] == [
                bob_mem_id,
                "mem_0000000000",
                "M-99999999999999",
                "M-2147483648",
            ]

            # 5. update_memory by lowercase short ref
            _, r_upd = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=10,
                method="tools/call",
                params={
                    "name": "update_memory",
                    "arguments": {
                        "id": "m-2",
                        "title": "Local HTTP proxy port 7890 (v2 updated)",
                        "change_note": "Clarify NO_PROXY rule",
                    },
                },
            )
            updated = _extract_tool_json(r_upd)
            assert updated["status"] == "updated"
            assert updated["version"] == 2
            assert updated["memory"]["id"] == mem_v2_id
            assert updated["memory"]["ref"] == "M-2"
            assert updated["memory"]["title"] == "Local HTTP proxy port 7890 (v2 updated)"

            # Bob cannot update or forget Alice's memory via MCP (full ID or Alice-only short ref).
            _, bob_upd = await _mcp_rpc(
                anon,
                token=bob_token,
                req_id=11,
                method="tools/call",
                params={"name": "update_memory", "arguments": {"id": mem_v2_id, "title": "Steal"}},
            )
            assert bob_upd["result"]["isError"] is True

            _, bob_forget = await _mcp_rpc(
                anon,
                token=bob_token,
                req_id=12,
                method="tools/call",
                params={"name": "forget_memory", "arguments": {"id": "M-2"}},
            )
            assert bob_forget["result"]["isError"] is True

            # 6. forget_memory by short ref
            _, r_forget = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=13,
                method="tools/call",
                params={
                    "name": "forget_memory",
                    "arguments": {"id": "M-2", "reason": "No longer needed"},
                },
            )
            forgot = _extract_tool_json(r_forget)
            assert forgot == {
                "status": "archived",
                "ref": "M-2",
                "id": mem_v2_id,
                "title": "Local HTTP proxy port 7890 (v2 updated)",
            }

            # Verify token usage counter and audit trail for Alice's 8 MCP tool calls.
            tokens_after = await alice.get("/api/v1/tokens")
            alice_tok_after = next(
                t for t in tokens_after.json()["items"] if t["id"] == alice_tok_id
            )
            assert alice_tok_after["call_count"] == 8
            assert alice_tok_after["last_used_at"] is not None

            audit = await alice.get("/api/v1/audit?limit=50")
            assert audit.status_code == 200
            audit_items = audit.json()["items"]
            assert audit.json()["total"] == 8
            assert {a["tool_name"] for a in audit_items} == {
                "list_memory_scopes_and_tags",
                "recall_memories",
                "get_memories",
                "save_memory",
                "update_memory",
                "forget_memory",
            }
            recall_log = next(a for a in audit_items if a["tool_name"] == "recall_memories")
            assert recall_log["source"] == "mcp"
            assert recall_log["token_id"] == alice_tok_id
            assert recall_log["token_name"] == "laptop-cli"
            assert recall_log["query_text"] == "7890 proxy"
            assert recall_log["scope"] == "project:acme-web"
            assert recall_log["hit_count"] == 1
            assert recall_log["latency_ms"] >= 0

            # Embedding outage degrades cleanly through MCP too.
            embed_stub.failing = True
            _, r_deg = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=14,
                method="tools/call",
                params={
                    "name": "save_memory",
                    "arguments": {
                        "scope": "global",
                        "category": "fact",
                        "title": "Offline fallback memory",
                        "content": "Saved while embedding API is down.",
                        "tags": ["offline"],
                    },
                },
            )
            deg_created = _extract_tool_json(r_deg)
            assert deg_created["status"] == "created"
            assert deg_created["memory"]["ref"] == "M-3"
            assert deg_created["embedding_status"] == "deferred"

            _, r_deg_recall = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=15,
                method="tools/call",
                params={"name": "recall_memories", "arguments": {"query": "Offline fallback"}},
            )
            deg_rec = _extract_tool_json(r_deg_recall)
            assert deg_rec["embedding_used"] is False
            assert deg_rec["total_returned"] == 1

            # Revoking the token immediately rejects further MCP calls with 401.
            revoke = await alice.delete(f"/api/v1/tokens/{alice_tok_id}")
            assert revoke.status_code == 200
            s_rev, b_rev = await _mcp_rpc(anon, token=alice_token, req_id=16, method="tools/list")
            assert s_rev == 401
            assert b_rev["error"]["code"] == "unauthorized"
        finally:
            await alice.aclose()
            await bob.aclose()
            await anon.aclose()


@pytest.mark.asyncio
async def test_mcp_origin_and_host_security_policy(app_factory) -> None:
    cfg = make_test_settings(
        public_url="https://vault.example.com",
        allowed_origins="https://ui.example.com",
        allowed_hosts="vault-alt.example.com",
    )
    app, _ = app_factory(settings=cfg)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "origin_alice")
        anon = AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200")
        try:
            tok_resp = await alice.post("/api/v1/tokens", json={"name": "origin-cli"})
            token = tok_resp.json()["plaintext_token"]

            # Disallowed or malformed Origin returns 403 JSON (never 500) even with a valid token.
            for bad_origin in (
                "https://evil.example",
                "null",
                "http://127.0.0.1:8200.evil.example",
                "http://127.0.0.1:9999",
                "http://[invalid",
                "https://vault.example.com:notaport",
                "https://vault.example.com:0",
                "https://vault.example.com:0000",
                "https://vault.example.com:065536",
                "https://vault.example.com:99999",
                f"https://vault.example.com:{'9' * 5000}",
                f"https://vault.example.com:{'1' + '0' * 5000}",
                f"https://vault.example.com:{'0' * 5000}",
                "https://vault.example.com:",
                "https://vault.example.com/path",
                "https://vault.example.com?q=1",
                "https://user:pass@vault.example.com",
            ):
                status_code, body = await _mcp_rpc(
                    anon,
                    token=token,
                    extra_headers={"Origin": bad_origin},
                    method="tools/list",
                )
                assert status_code == 403, f"{bad_origin} -> {status_code}"
                assert body["error"]["code"] == "forbidden"

            # Disallowed or malformed Host returns 421 JSON (never 500).
            for bad_host in (
                "evil.example",
                "[invalid",
                "bad]host",
                "vault.example.com:notaport",
                "vault.example.com:0",
                "vault.example.com:0000",
                "vault.example.com:065536",
                "vault.example.com:99999",
                f"vault.example.com:{'9' * 5000}",
                f"vault.example.com:{'1' + '0' * 5000}",
                f"vault.example.com:{'0' * 5000}",
                "vault.example.com:",
                "vault.example.com/path",
                "user@vault.example.com",
            ):
                bad_host_status, bad_host_body = await _mcp_rpc(
                    anon,
                    token=token,
                    extra_headers={"Host": bad_host},
                    method="tools/list",
                )
                assert bad_host_status == 421, f"{bad_host} -> {bad_host_status}"
                assert bad_host_body["error"]["code"] == "misdirected_request"

            # Trusted public_url, explicit allowlist, loopback, and canonical equivalents succeed.
            for ok_headers in (
                {"Host": "vault.example.com", "Origin": "https://vault.example.com"},
                {"Host": "Vault.Example.Com", "Origin": "HTTPS://Vault.Example.Com:443"},
                {"Host": "VAULT.EXAMPLE.COM:443", "Origin": "https://vault.example.com"},
                {"Host": "vault-alt.example.com", "Origin": "https://ui.example.com"},
                {"Host": "Vault-Alt.Example.Com", "Origin": "https://Ui.Example.Com:443"},
                {"Host": "127.0.0.1:8200", "Origin": "http://127.0.0.1:8200"},
                {"Host": "LOCALHOST:8200", "Origin": "HTTP://LocalHost:8200"},
            ):
                s_ok, _ = await _mcp_rpc(
                    anon,
                    token=token,
                    extra_headers=ok_headers,
                    method="tools/list",
                )
                assert s_ok == 200, f"{ok_headers} -> {s_ok}"

            # Native clients omitting Origin remain allowed with valid token, 401 without token.
            s_native_ok, _ = await _mcp_rpc(anon, token=token, method="tools/list")
            assert s_native_ok == 200
            s_native_401, b_native_401 = await _mcp_rpc(anon, method="tools/list")
            assert s_native_401 == 401
            assert b_native_401["error"]["code"] == "unauthorized"
        finally:
            await alice.aclose()
            await anon.aclose()


async def _raw_asgi_mcp_post(
    app: Any,
    *,
    headers: list[tuple[bytes, bytes]],
    path: str = "/mcp",
    req_id: int = 1,
    method: str = "tools/list",
) -> tuple[int, dict[bytes, bytes], dict[str, Any]]:
    body = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method}).encode("utf-8")
    raw_headers = [*headers, (b"content-length", str(len(body)).encode("ascii"))]
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": raw_headers,
        "client": ("127.0.0.1", 50000),
        "server": ("127.0.0.1", 8200),
    }
    sent_request = False

    async def receive() -> dict[str, Any]:
        nonlocal sent_request
        if not sent_request:
            sent_request = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    status_code = 0
    resp_headers: dict[bytes, bytes] = {}
    chunks: list[bytes] = []

    async def send(message: dict[str, Any]) -> None:
        nonlocal status_code
        if message["type"] == "http.response.start":
            status_code = message["status"]
            resp_headers.update(
                {key.lower(): value for key, value in message.get("headers") or []}
            )
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body", b""))

    await app(scope, receive, send)
    return status_code, resp_headers, json.loads(b"".join(chunks).decode("utf-8"))


@pytest.mark.asyncio
async def test_mcp_raw_asgi_scope_header_casing_and_empty_delimiters(app_factory) -> None:
    cfg = make_test_settings(
        public_url="https://vault.example.com",
        allowed_origins="https://ui.example.com",
        allowed_hosts="vault-alt.example.com",
    )
    app, _ = app_factory(settings=cfg)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "raw_asgi_alice")
        try:
            tok_resp = await alice.post("/api/v1/tokens", json={"name": "raw-asgi-cli"})
            token = tok_resp.json()["plaintext_token"]
            auth_val = f"Bearer {token}".encode("latin-1")

            # Mixed-case ASGI header keys must be forwarded lowercase so Starlette/MCP SDK see them.
            for ok_headers in (
                [
                    (b"Host", b"127.0.0.1:8200"),
                    (b"Origin", b"http://127.0.0.1:8200"),
                    (b"Authorization", auth_val),
                    (b"Accept", b"application/json, text/event-stream"),
                    (b"Content-Type", b"application/json"),
                ],
                [
                    (b"HOST", b"Vault.Example.Com:443"),
                    (b"ORIGIN", b"HTTPS://Vault.Example.Com:443"),
                    (b"AUTHORIZATION", auth_val),
                    (b"ACCEPT", b"application/json, text/event-stream"),
                    (b"CONTENT-TYPE", b"application/json"),
                ],
                [
                    (b"Host", b"[::1]:8200"),
                    (b"Origin", b"HTTP://[::1]:8200"),
                    (b"Authorization", auth_val),
                    (b"Accept", b"application/json, text/event-stream"),
                    (b"Content-Type", b"application/json"),
                ],
                [
                    (b"Host", b"vault.example.com:0443"),
                    (b"Origin", b"https://vault.example.com:0443"),
                    (b"Authorization", auth_val),
                    (b"Accept", b"application/json, text/event-stream"),
                    (b"Content-Type", b"application/json"),
                ],
                [
                    (b"Host", b"vault.example.com:000443"),
                    (b"Origin", b"https://vault.example.com:000443"),
                    (b"Authorization", auth_val),
                    (b"Accept", b"application/json, text/event-stream"),
                    (b"Content-Type", b"application/json"),
                ],
            ):
                status_code, _, body = await _raw_asgi_mcp_post(app, headers=ok_headers)
                assert status_code == 200, f"{ok_headers} -> {status_code}: {body}"
                assert len(body["result"]["tools"]) == 6

            # Raw Host values with explicit empty userinfo/query/fragment or bad syntax -> 421 JSON.
            for bad_host in (
                b"@vault.example.com",
                b":@vault.example.com",
                b"vault.example.com?",
                b"vault.example.com#",
                b"vault.example.com/?",
                b"vault.example.com:0",
                b"vault.example.com:0000",
                b"vault.example.com:065536",
                b"vault.example.com:" + b"9" * 5000,
                b"vault.example.com:" + b"1" + b"0" * 5000,
                b"vault.example.com:" + b"0" * 5000,
                b"vault.example.com\\",
                b"[::1]?",
                b"[::1]#",
                b"[::1]:",
                b"vault.example.com\r",
            ):
                status_code, resp_headers, body = await _raw_asgi_mcp_post(
                    app,
                    headers=[
                        (b"Host", bad_host),
                        (b"Authorization", auth_val),
                        (b"Accept", b"application/json, text/event-stream"),
                        (b"Content-Type", b"application/json"),
                    ],
                )
                assert status_code == 421, f"{bad_host!r} -> {status_code}: {body}"
                assert resp_headers.get(b"content-type") == b"application/json"
                assert body["error"]["code"] == "misdirected_request"

            # Raw Origin values with empty userinfo/query/fragment or bad syntax -> 403 JSON.
            for bad_origin in (
                b"https://@vault.example.com",
                b"https://:@vault.example.com",
                b"https://vault.example.com?",
                b"https://vault.example.com#",
                b"https://vault.example.com/?",
                b"https://vault.example.com/#",
                b"https://vault.example.com/",
                b"https://vault.example.com:0",
                b"https://vault.example.com:0000",
                b"https://vault.example.com:065536",
                b"https://vault.example.com:" + b"9" * 5000,
                b"https://vault.example.com:" + b"1" + b"0" * 5000,
                b"https://vault.example.com:" + b"0" * 5000,
                b"https://vault.example.com\\",
                b"http://[::1]:8200?",
                b"http://[::1]:8200#",
                b"https://vault.example.com\r",
            ):
                status_code, resp_headers, body = await _raw_asgi_mcp_post(
                    app,
                    headers=[
                        (b"Host", b"vault.example.com"),
                        (b"Origin", bad_origin),
                        (b"Authorization", auth_val),
                        (b"Accept", b"application/json, text/event-stream"),
                        (b"Content-Type", b"application/json"),
                    ],
                )
                assert status_code == 403, f"{bad_origin!r} -> {status_code}: {body}"
                assert resp_headers.get(b"content-type") == b"application/json"
                assert body["error"]["code"] == "forbidden"
        finally:
            await alice.aclose()


@pytest.mark.asyncio
async def test_mcp_public_url_normalizes_leading_zero_port(app_factory) -> None:
    from app.mcp_server import build_mcp_transport_security

    cfg = make_test_settings(
        public_url="https://vault.example.com:0443",
        allowed_origins="https://ui.example.com:00443",
        allowed_hosts="vault-alt.example.com:08443",
    )
    _, allowed_hosts, allowed_origins = build_mcp_transport_security(cfg)
    assert {"vault.example.com", "vault.example.com:443", "vault-alt.example.com:8443"} <= set(
        allowed_hosts
    )
    assert {"https://vault.example.com", "https://ui.example.com"} <= set(allowed_origins)

    app, _ = app_factory(settings=cfg)
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "leading_zero_alice")
        anon = AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200")
        try:
            tok_resp = await alice.post("/api/v1/tokens", json={"name": "leading-zero-cli"})
            token = tok_resp.json()["plaintext_token"]

            for ok_headers in (
                {"Host": "vault.example.com", "Origin": "https://vault.example.com"},
                {"Host": "vault.example.com:443", "Origin": "https://vault.example.com:443"},
                {"Host": "vault.example.com:0443", "Origin": "https://vault.example.com:0443"},
                {"Host": "vault-alt.example.com:8443", "Origin": "https://ui.example.com"},
                {"Host": "vault-alt.example.com:08443", "Origin": "https://ui.example.com:0443"},
            ):
                status_code, body = await _mcp_rpc(
                    anon,
                    token=token,
                    extra_headers=ok_headers,
                    method="tools/list",
                )
                assert status_code == 200, f"{ok_headers} -> {status_code}: {body}"
                assert len(body["result"]["tools"]) == 6
        finally:
            await alice.aclose()
            await anon.aclose()


@pytest.mark.asyncio
async def test_mcp_audit_covers_validation_errors_and_rolls_back_on_audit_failure(
    app_factory,
) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "audit_alice")
        anon = AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200")
        try:
            tok_resp = await alice.post("/api/v1/tokens", json={"name": "audit-cli"})
            tok_id = tok_resp.json()["token"]["id"]
            token = tok_resp.json()["plaintext_token"]

            # Omitting save_memory.tags defaults cleanly to [].
            _, r_no_tags = await _mcp_rpc(
                anon,
                token=token,
                req_id=1,
                method="tools/call",
                params={
                    "name": "save_memory",
                    "arguments": {
                        "scope": "global",
                        "category": "fact",
                        "title": "No tags memory",
                        "content": "Created with omitted tags field.",
                    },
                },
            )
            created = _extract_tool_json(r_no_tags)
            assert created["memory"]["tags"] == []
            mem_id = created["memory"]["id"]

            # FastMCP-level argument validation failures and unknown tools are audited and counted.
            bad_calls = [
                (
                    "save_memory",
                    {"scope": "global", "category": "fact", "title": "Missing content"},
                ),
                (
                    "save_memory",
                    {
                        "scope": "global",
                        "category": "fact",
                        "title": "Null tags",
                        "content": "Body",
                        "tags": None,
                    },
                ),
                ("recall_memories", {"limit": "not-an-int"}),
                ("nonexistent_tool", {}),
            ]
            for idx, (tool_name, args) in enumerate(bad_calls, start=2):
                status_code, body = await _mcp_rpc(
                    anon,
                    token=token,
                    req_id=idx,
                    method="tools/call",
                    params={"name": tool_name, "arguments": args},
                )
                assert status_code == 200
                assert body["result"]["isError"] is True

            tokens_mid = await alice.get("/api/v1/tokens")
            tok_mid = next(t for t in tokens_mid.json()["items"] if t["id"] == tok_id)
            assert tok_mid["call_count"] == 5

            audit_mid = await alice.get("/api/v1/audit?limit=50")
            assert audit_mid.json()["total"] == 5
            error_logs = [a for a in audit_mid.json()["items"] if a["status"] == "error"]
            assert len(error_logs) == 4
            assert {a["tool_name"] for a in error_logs} == {
                "save_memory",
                "recall_memories",
                "nonexistent_tool",
            }

            # Force real DB failures on mcp_audit_logs inserts to verify transactional rollback.
            engine = create_async_engine(_get_test_database_url(), poolclass=NullPool)
            try:
                async with engine.begin() as conn:
                    await conn.execute(
                        text(
                            "CREATE OR REPLACE FUNCTION fail_audit_insert() RETURNS trigger AS $$ "
                            "BEGIN RAISE EXCEPTION 'simulated audit outage'; END; "
                            "$$ LANGUAGE plpgsql"
                        )
                    )
                    await conn.execute(
                        text(
                            "CREATE TRIGGER trg_fail_audit_insert "
                            "BEFORE INSERT ON mcp_audit_logs "
                            "FOR EACH ROW EXECUTE FUNCTION fail_audit_insert()"
                        )
                    )

                _, r_write_fail = await _mcp_rpc(
                    anon,
                    token=token,
                    req_id=10,
                    method="tools/call",
                    params={
                        "name": "save_memory",
                        "arguments": {
                            "scope": "global",
                            "category": "fact",
                            "title": "Must roll back",
                            "content": "Should never persist when audit insert fails.",
                        },
                    },
                )
                assert r_write_fail["result"]["isError"] is True

                _, r_upd_fail = await _mcp_rpc(
                    anon,
                    token=token,
                    req_id=11,
                    method="tools/call",
                    params={
                        "name": "update_memory",
                        "arguments": {"id": mem_id, "title": "Must not update"},
                    },
                )
                assert r_upd_fail["result"]["isError"] is True

                _, r_forget_fail = await _mcp_rpc(
                    anon,
                    token=token,
                    req_id=12,
                    method="tools/call",
                    params={"name": "forget_memory", "arguments": {"id": mem_id}},
                )
                assert r_forget_fail["result"]["isError"] is True

                _, r_read_fail = await _mcp_rpc(
                    anon,
                    token=token,
                    req_id=13,
                    method="tools/call",
                    params={"name": "recall_memories", "arguments": {"query": "No tags"}},
                )
                assert r_read_fail["result"]["isError"] is True
            finally:
                async with engine.begin() as conn:
                    await conn.execute(
                        text("DROP TRIGGER IF EXISTS trg_fail_audit_insert ON mcp_audit_logs")
                    )
                    await conn.execute(text("DROP FUNCTION IF EXISTS fail_audit_insert()"))
                await engine.dispose()

            # Confirm none of the failed writes committed and token call_count did not drift.
            memories_after = await alice.get("/api/v1/memories?status=all")
            items_after = memories_after.json()["items"]
            assert len(items_after) == 1
            assert items_after[0]["id"] == mem_id
            assert items_after[0]["title"] == "No tags memory"
            assert items_after[0]["status"] == "active"

            tokens_after = await alice.get("/api/v1/tokens")
            tok_after = next(t for t in tokens_after.json()["items"] if t["id"] == tok_id)
            assert tok_after["call_count"] == 5
        finally:
            await alice.aclose()
            await anon.aclose()


@pytest.mark.asyncio
async def test_mcp_rejects_expired_bearer_token(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "expiry_alice")
        anon = AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200")
        engine = create_async_engine(_get_test_database_url(), poolclass=NullPool)
        try:
            perm_resp = await alice.post("/api/v1/tokens", json={"name": "perm-cli"})
            assert perm_resp.status_code == 201
            perm_token = perm_resp.json()["plaintext_token"]

            exp_resp = await alice.post(
                "/api/v1/tokens", json={"name": "short-cli", "expires_in_days": 1}
            )
            assert exp_resp.status_code == 201
            exp_id = exp_resp.json()["token"]["id"]
            exp_token = exp_resp.json()["plaintext_token"]

            s_valid, _ = await _mcp_rpc(anon, token=exp_token, method="tools/list")
            assert s_valid == 200

            async with engine.begin() as conn:
                await conn.execute(
                    text(
                        "UPDATE api_tokens SET expires_at = now() - interval '1 second' "
                        "WHERE id = :tid"
                    ),
                    {"tid": exp_id},
                )

            resp = await anon.post(
                "/mcp",
                json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                headers={**MCP_HEADERS, "Authorization": f"Bearer {exp_token}"},
                follow_redirects=False,
            )
            assert resp.status_code == 401
            assert resp.headers.get("www-authenticate") == "Bearer"
            assert resp.json()["error"] == {
                "code": "unauthorized",
                "message": "Bearer token has expired",
            }

            # Non-expiring token remains accepted.
            s_perm, _ = await _mcp_rpc(anon, token=perm_token, req_id=3, method="tools/list")
            assert s_perm == 200
        finally:
            await engine.dispose()
            await alice.aclose()
            await anon.aclose()


@pytest.mark.asyncio
async def test_mcp_short_ref_cross_tenant_isolation(app_factory) -> None:
    app, _ = app_factory()
    async with LifespanManager(app):
        alice, _ = await create_user_client(app, "iso_ref_alice")
        bob, _ = await create_user_client(app, "iso_ref_bob")
        anon = AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8200")
        try:
            alice_token = (await alice.post("/api/v1/tokens", json={"name": "a"})).json()[
                "plaintext_token"
            ]
            bob_token = (await bob.post("/api/v1/tokens", json={"name": "b"})).json()[
                "plaintext_token"
            ]

            _, ra1 = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=1,
                method="tools/call",
                params={
                    "name": "save_memory",
                    "arguments": {
                        "scope": "global",
                        "category": "fact",
                        "title": "Alice M-1",
                        "content": "Alice only 1",
                        "force": True,
                    },
                },
            )
            assert _extract_tool_json(ra1)["memory"]["ref"] == "M-1"
            _, ra2 = await _mcp_rpc(
                anon,
                token=alice_token,
                req_id=2,
                method="tools/call",
                params={
                    "name": "save_memory",
                    "arguments": {
                        "scope": "global",
                        "category": "fact",
                        "title": "Alice M-2",
                        "content": "Alice only 2",
                        "force": True,
                    },
                },
            )
            assert _extract_tool_json(ra2)["memory"]["ref"] == "M-2"

            _, rb1 = await _mcp_rpc(
                anon,
                token=bob_token,
                req_id=3,
                method="tools/call",
                params={
                    "name": "save_memory",
                    "arguments": {
                        "scope": "global",
                        "category": "fact",
                        "title": "Bob M-1",
                        "content": "Bob only 1",
                        "force": True,
                    },
                },
            )
            bob_m1_id = _extract_tool_json(rb1)["memory"]["id"]
            assert _extract_tool_json(rb1)["memory"]["ref"] == "M-1"

            _, r_bob_get = await _mcp_rpc(
                anon,
                token=bob_token,
                req_id=4,
                method="tools/call",
                params={
                    "name": "get_memories",
                    "arguments": {
                        "ids": [
                            "  m-1  ",
                            bob_m1_id,
                            "  m-99  ",
                            "m-99",
                            "  m-99  ",
                            "M-2",
                            "  mem_0000000000  ",
                            "mem_0000000000",
                            "M-99999999999999",
                        ]
                    },
                },
            )
            bob_fetched = _extract_tool_json(r_bob_get)
            assert len(bob_fetched["items"]) == 1
            assert bob_fetched["items"][0]["id"] == bob_m1_id
            assert bob_fetched["items"][0]["title"] == "Bob M-1"
            assert bob_fetched["missing_ids"] == [
                "  m-99  ",
                "m-99",
                "M-2",
                "  mem_0000000000  ",
                "mem_0000000000",
                "M-99999999999999",
            ]
        finally:
            await alice.aclose()
            await bob.aclose()
            await anon.aclose()
