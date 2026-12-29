from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.deps import get_current_user
from app.models import User
from app.schemas import TaxonomyResponse
from app.services import memory_service

router = APIRouter(prefix="/api/v1/taxonomy", tags=["taxonomy"])


@router.get("", response_model=TaxonomyResponse)
async def read_taxonomy(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> TaxonomyResponse:
    return await memory_service.get_taxonomy(db, user_id=user.id)
