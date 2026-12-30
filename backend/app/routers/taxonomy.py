from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.deps import get_current_user
from app.exceptions import MemVaultError
from app.models import User
from app.schemas import CategoryLiteral, TaxonomyResponse
from app.services import memory_service

router = APIRouter(prefix="/api/v1/taxonomy", tags=["taxonomy"])


@router.get("", response_model=TaxonomyResponse)
async def read_taxonomy(
    scope: str | None = Query(default=None),
    category: CategoryLiteral | None = Query(default=None),
    memory_status: Literal["active", "superseded", "archived", "all"] = Query(
        default="active",
        alias="status",
    ),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> TaxonomyResponse:
    try:
        return await memory_service.get_taxonomy(
            db,
            user_id=user.id,
            scope=scope,
            category=category,
            status=memory_status,
        )
    except ValueError as exc:
        raise MemVaultError("validation_error", str(exc), status_code=422) from exc
