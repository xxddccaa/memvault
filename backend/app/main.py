from __future__ import annotations

import re
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.routing import Route

from app.config import Settings, get_settings
from app.db import configure_database, dispose_database
from app.exceptions import MemVaultError
from app.mcp_server import BearerAuthMcpApp, build_mcp_transport_security, create_mcp_server
from app.routers import admin, audit, auth, health, memories, recall, taxonomy, tokens
from app.services.embedding import EmbeddingClient, get_embedding_client

_SECRET_REVEAL_PATH_RE = re.compile(
    r"^/api/v1/(?:tokens/[^/]+/reveal|admin/invites/[^/]+/reveal|admin/users/[^/]+/reset-password)/?$"
)


def _is_token_reveal_request(request: Request) -> bool:
    route = request.scope.get("route")
    if getattr(route, "path", None) in {
        "/api/v1/tokens/{token_id}/reveal",
        "/api/v1/admin/invites/{invite_id}/reveal",
        "/api/v1/admin/users/{user_id}/reset-password",
    }:
        return True
    return bool(_SECRET_REVEAL_PATH_RE.match(request.url.path))


def _apply_reveal_no_store(request: Request, response: JSONResponse) -> JSONResponse:
    if _is_token_reveal_request(request):
        response.headers["Cache-Control"] = "no-store"
    return response


def _error_response(
    status_code: int,
    code: str,
    message: str,
    extra: dict[str, object] | None = None,
) -> JSONResponse:
    payload: dict[str, object] = {"error": {"code": code, "message": message}}
    if extra:
        payload.update(extra)
    return JSONResponse(status_code=status_code, content=payload)


def _http_status_code_label(status_code: int) -> str:
    return {
        400: "bad_request",
        401: "unauthorized",
        403: "forbidden",
        404: "not_found",
        405: "method_not_allowed",
        409: "conflict",
        421: "misdirected_request",
        422: "validation_error",
    }.get(status_code, "http_error")


def create_app(
    *,
    settings: Settings | None = None,
    embed_client_provider: Callable[[], EmbeddingClient] | None = None,
    database_url: str | None = None,
    use_null_pool: bool = False,
) -> FastAPI:
    app_settings = settings or get_settings()
    embed_provider = embed_client_provider or get_embedding_client
    _, allowed_hosts, allowed_origins = build_mcp_transport_security(app_settings)
    mcp = create_mcp_server(settings=app_settings, embed_client_provider=embed_provider)
    mcp_starlette_app = mcp.streamable_http_app()
    authed_mcp_app = BearerAuthMcpApp(
        mcp_starlette_app,
        allowed_hosts=allowed_hosts,
        allowed_origins=allowed_origins,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        configure_database(
            database_url or app_settings.async_database_url,
            use_null_pool=use_null_pool,
        )
        try:
            async with mcp.session_manager.run():
                yield
        finally:
            await dispose_database()

    app = FastAPI(
        title="MemVault API",
        version="0.1.0",
        lifespan=lifespan,
    )

    @app.exception_handler(MemVaultError)
    async def handle_memvault_error(request: Request, exc: MemVaultError) -> JSONResponse:
        response = _error_response(exc.status_code, exc.code, exc.message, exc.extra)
        if exc.headers:
            response.headers.update(exc.headers)
        return _apply_reveal_no_store(request, response)

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        errors = exc.errors()
        first_msg = errors[0].get("msg", "Invalid request") if errors else "Invalid request"
        first_loc = errors[0].get("loc", ()) if errors else ()
        if first_loc:
            loc_str = ".".join(str(part) for part in first_loc if part != "body")
            message = f"{loc_str}: {first_msg}" if loc_str else str(first_msg)
        else:
            message = str(first_msg)
        return _apply_reveal_no_store(
            request,
            _error_response(422, "validation_error", message),
        )

    @app.exception_handler(StarletteHTTPException)
    async def handle_http_exception(
        request: Request,
        exc: StarletteHTTPException,
    ) -> JSONResponse:
        detail = exc.detail if isinstance(exc.detail, str) else "Request failed"
        return _apply_reveal_no_store(
            request,
            _error_response(exc.status_code, _http_status_code_label(exc.status_code), detail),
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(request: Request, _exc: Exception) -> JSONResponse:
        return _apply_reveal_no_store(
            request,
            _error_response(500, "internal_error", "Internal server error"),
        )

    app.include_router(health.router)
    app.include_router(auth.router)
    app.include_router(admin.router)
    app.include_router(taxonomy.router)
    app.include_router(memories.router)
    app.include_router(recall.router)
    app.include_router(tokens.router)
    app.include_router(audit.router)

    # Register raw ASGI routes directly instead of Mount("/mcp") so POST /mcp never
    # triggers a 307 redirect that strips the Authorization header.
    mcp_methods = ["GET", "POST", "DELETE", "HEAD", "OPTIONS"]
    app.router.routes.append(Route("/mcp", endpoint=authed_mcp_app, methods=mcp_methods))
    app.router.routes.append(Route("/mcp/", endpoint=authed_mcp_app, methods=mcp_methods))

    dist_path = Path(app_settings.frontend_dist).expanduser().resolve()
    index_file = dist_path / "index.html"
    if index_file.is_file():

        @app.get("/{full_path:path}", include_in_schema=False)
        async def serve_spa(full_path: str):
            if (
                full_path == "api"
                or full_path.startswith("api/")
                or full_path == "mcp"
                or full_path.startswith("mcp/")
                or full_path == "healthz"
            ):
                return _error_response(404, "not_found", "Not found")
            if full_path:
                candidate = (dist_path / full_path).resolve()
                if candidate.is_relative_to(dist_path) and candidate.is_file():
                    return FileResponse(candidate)
            return FileResponse(index_file)

    return app


def __getattr__(name: str) -> Any:
    # Build the default app on first access so importing create_app in tests does not require
    # runtime env vars, while uvicorn app.main:app fails fast on missing or invalid config.
    if name == "app":
        instance = create_app()
        globals()["app"] = instance
        return instance
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
