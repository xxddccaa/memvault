from __future__ import annotations

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.db import get_db
from app.deps import get_app_settings
from app.schemas import HealthResponse

router = APIRouter(tags=["health"])


@router.get("/healthz", response_model=HealthResponse)
async def healthz(
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_app_settings),
) -> HealthResponse | JSONResponse:
    db_status = "ok"
    overall_status = "ok"
    status_code = 200
    try:
        await db.execute(text("SELECT 1"))
    except Exception:
        db_status = "error"
        overall_status = "error"
        status_code = 503

    payload = HealthResponse(
        status=overall_status,
        db=db_status,
        embed_configured=settings.embed_configured,
        embed_model=settings.embed_model,
        embed_dim=settings.embed_dim,
    )
    if status_code != 200:
        body = payload.model_dump()
        body["error"] = {
            "code": "database_unavailable",
            "message": "Database health check failed",
        }
        return JSONResponse(status_code=status_code, content=body)
    return payload
