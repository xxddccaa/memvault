from __future__ import annotations

from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.db import get_db
from app.deps import get_admin_user, get_app_settings
from app.exceptions import ConflictError, ForbiddenError, NotFoundError
from app.models import ApiToken, InviteCode, Memory, User, new_invite_id
from app.schemas import (
    AdminUserItem,
    AdminUserListResponse,
    AdminUserResetPasswordResponse,
    AdminUserSingleResponse,
    InviteCodeCreateRequest,
    InviteCodeCreateResponse,
    InviteCodeItem,
    InviteCodeListResponse,
    InviteCodeRevealResponse,
    InviteCodeSingleResponse,
)
from app.security import (
    decrypt_invite_code,
    encrypt_invite_code,
    generate_invite_code,
    generate_temporary_password,
    hash_password,
)

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])


def _serialize_invite(invite: InviteCode, now: datetime) -> InviteCodeItem:
    expires_at = invite.expires_at
    if expires_at is not None and expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    is_expired = expires_at is not None and expires_at <= now
    remaining_uses = max(0, invite.max_uses - invite.used_count)
    is_exhausted = remaining_uses == 0
    return InviteCodeItem(
        id=invite.id,
        note=invite.note,
        code_prefix=invite.code_prefix,
        max_uses=invite.max_uses,
        used_count=invite.used_count,
        remaining_uses=remaining_uses,
        expires_at=expires_at,
        is_expired=is_expired,
        is_exhausted=is_exhausted,
        can_copy=(
            invite.code_ciphertext is not None
            and invite.revoked_at is None
            and not is_expired
            and not is_exhausted
        ),
        revoked_at=invite.revoked_at,
        created_at=invite.created_at,
    )


async def _serialize_admin_user(db: AsyncSession, user: User) -> AdminUserItem:
    invite_prefix: str | None = None
    invite_note: str | None = None
    if user.invited_by_code_id:
        invite_row = (
            await db.execute(
                select(InviteCode.code_prefix, InviteCode.note).where(
                    InviteCode.id == user.invited_by_code_id
                )
            )
        ).one_or_none()
        if invite_row is not None:
            invite_prefix, invite_note = invite_row[0], invite_row[1]

    memory_count = int(
        (
            await db.execute(select(func.count(Memory.id)).where(Memory.user_id == user.id))
        ).scalar_one()
    )
    now = datetime.now(UTC)
    active_token_count = int(
        (
            await db.execute(
                select(func.count(ApiToken.id)).where(
                    ApiToken.user_id == user.id,
                    ApiToken.revoked_at.is_(None),
                    (ApiToken.expires_at.is_(None)) | (ApiToken.expires_at > now),
                )
            )
        ).scalar_one()
    )
    return AdminUserItem(
        id=user.id,
        username=user.username,
        is_admin=user.is_admin,
        status=user.status,  # type: ignore[arg-type]
        invited_by_code_prefix=invite_prefix,
        invited_by_note=invite_note,
        memory_count=memory_count,
        active_token_count=active_token_count,
        approved_at=user.approved_at,
        created_at=user.created_at,
    )


@router.get("/invites", response_model=InviteCodeListResponse)
async def list_invites(
    _admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> InviteCodeListResponse:
    now = datetime.now(UTC)
    invites = (
        await db.execute(
            select(InviteCode).order_by(InviteCode.created_at.desc(), InviteCode.id.desc())
        )
    ).scalars().all()
    return InviteCodeListResponse(items=[_serialize_invite(inv, now) for inv in invites])


@router.post(
    "/invites",
    response_model=InviteCodeCreateResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_invite(
    payload: InviteCodeCreateRequest,
    response: Response,
    admin: User = Depends(get_admin_user),
    settings: Settings = Depends(get_app_settings),
    db: AsyncSession = Depends(get_db),
) -> InviteCodeCreateResponse:
    response.headers["Cache-Control"] = "no-store"
    now = datetime.now(UTC)
    expires_at = (
        now + timedelta(days=payload.expires_in_days)
        if payload.expires_in_days is not None
        else None
    )
    plaintext, prefix, code_hash = generate_invite_code()
    invite = InviteCode(
        id=new_invite_id(),
        created_by=admin.id,
        note=payload.note,
        code_prefix=prefix,
        code_hash=code_hash,
        code_ciphertext=encrypt_invite_code(plaintext, settings.secret_key),
        max_uses=payload.max_uses,
        expires_at=expires_at,
    )
    db.add(invite)
    await db.commit()
    await db.refresh(invite)
    return InviteCodeCreateResponse(
        invite=_serialize_invite(invite, now),
        plaintext_code=plaintext,
    )


@router.get("/invites/{invite_id}/reveal", response_model=InviteCodeRevealResponse)
async def reveal_invite(
    invite_id: str,
    response: Response,
    _admin: User = Depends(get_admin_user),
    settings: Settings = Depends(get_app_settings),
    db: AsyncSession = Depends(get_db),
) -> InviteCodeRevealResponse:
    response.headers["Cache-Control"] = "no-store"
    invite = (
        await db.execute(select(InviteCode).where(InviteCode.id == invite_id))
    ).scalar_one_or_none()
    if invite is None:
        raise NotFoundError("Invite code not found")

    now = datetime.now(UTC)
    expires_at = invite.expires_at
    if expires_at is not None and expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    is_expired = expires_at is not None and expires_at <= now

    if (
        invite.revoked_at is not None
        or is_expired
        or invite.used_count >= invite.max_uses
        or not invite.code_ciphertext
    ):
        raise ConflictError("invite_not_copyable", "Invite code cannot be copied")

    plaintext = decrypt_invite_code(invite.code_ciphertext, settings.secret_key)
    if not plaintext:
        raise ConflictError("invite_not_copyable", "Invite code cannot be copied")
    return InviteCodeRevealResponse(id=invite.id, plaintext_code=plaintext)


@router.delete("/invites/{invite_id}", response_model=InviteCodeSingleResponse)
async def revoke_invite(
    invite_id: str,
    _admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> InviteCodeSingleResponse:
    now = datetime.now(UTC)
    invite = (
        await db.execute(select(InviteCode).where(InviteCode.id == invite_id))
    ).scalar_one_or_none()
    if invite is None:
        raise NotFoundError("Invite code not found")

    if invite.revoked_at is None or invite.code_ciphertext is not None:
        if invite.revoked_at is None:
            invite.revoked_at = func.now()  # type: ignore[assignment]
        invite.code_ciphertext = None
        await db.commit()
        await db.refresh(invite)
    return InviteCodeSingleResponse(invite=_serialize_invite(invite, now))


@router.get("/users", response_model=AdminUserListResponse)
async def list_users(
    _admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> AdminUserListResponse:
    status_order = case(
        (User.status == "pending", 0),
        (User.is_admin.is_(True), 1),
        (User.status == "active", 2),
        else_=3,
    )
    users = (
        await db.execute(
            select(User).order_by(status_order.asc(), User.created_at.desc(), User.id.desc())
        )
    ).scalars().all()

    now = datetime.now(UTC)
    mem_counts = dict(
        (
            await db.execute(select(Memory.user_id, func.count(Memory.id)).group_by(Memory.user_id))
        ).all()
    )
    tok_counts = dict(
        (
            await db.execute(
                select(ApiToken.user_id, func.count(ApiToken.id))
                .where(
                    ApiToken.revoked_at.is_(None),
                    (ApiToken.expires_at.is_(None)) | (ApiToken.expires_at > now),
                )
                .group_by(ApiToken.user_id)
            )
        ).all()
    )
    invite_ids = {u.invited_by_code_id for u in users if u.invited_by_code_id}
    invite_map: dict[str, tuple[str, str | None]] = {}
    if invite_ids:
        rows = (
            await db.execute(
                select(InviteCode.id, InviteCode.code_prefix, InviteCode.note).where(
                    InviteCode.id.in_(invite_ids)
                )
            )
        ).all()
        invite_map = {row[0]: (row[1], row[2]) for row in rows}

    items: list[AdminUserItem] = []
    pending_count = 0
    for u in users:
        if u.status == "pending":
            pending_count += 1
        inv_meta = invite_map.get(u.invited_by_code_id) if u.invited_by_code_id else None
        items.append(
            AdminUserItem(
                id=u.id,
                username=u.username,
                is_admin=u.is_admin,
                status=u.status,  # type: ignore[arg-type]
                invited_by_code_prefix=inv_meta[0] if inv_meta else None,
                invited_by_note=inv_meta[1] if inv_meta else None,
                memory_count=int(mem_counts.get(u.id, 0)),
                active_token_count=int(tok_counts.get(u.id, 0)),
                approved_at=u.approved_at,
                created_at=u.created_at,
            )
        )
    return AdminUserListResponse(items=items, pending_count=pending_count)


@router.post("/users/{user_id}/approve", response_model=AdminUserSingleResponse)
async def approve_user(
    user_id: str,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> AdminUserSingleResponse:
    target = (
        await db.execute(select(User).where(User.id == user_id).with_for_update())
    ).scalar_one_or_none()
    if target is None:
        raise NotFoundError("User not found")
    if target.status != "pending":
        raise ConflictError("user_not_pending", "User is not awaiting approval")

    target.status = "active"
    target.approved_at = datetime.now(UTC)
    target.approved_by = admin.id
    await db.commit()
    await db.refresh(target)
    return AdminUserSingleResponse(user=await _serialize_admin_user(db, target))


@router.post("/users/{user_id}/reject", status_code=status.HTTP_204_NO_CONTENT)
async def reject_user(
    user_id: str,
    _admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    target = (
        await db.execute(select(User).where(User.id == user_id).with_for_update())
    ).scalar_one_or_none()
    if target is None:
        raise NotFoundError("User not found")
    if target.is_admin:
        raise ForbiddenError("Cannot reject an administrator account")
    if target.status != "pending":
        raise ConflictError("user_not_pending", "Only pending registrations can be rejected")

    await db.delete(target)
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/users/{user_id}/disable", response_model=AdminUserSingleResponse)
async def disable_user(
    user_id: str,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> AdminUserSingleResponse:
    target = (
        await db.execute(select(User).where(User.id == user_id).with_for_update())
    ).scalar_one_or_none()
    if target is None:
        raise NotFoundError("User not found")
    if target.id == admin.id or target.is_admin:
        raise ForbiddenError("Cannot disable an administrator account")
    if target.status == "pending":
        raise ConflictError("user_pending", "Pending accounts should be approved or rejected")

    if target.status != "disabled":
        target.status = "disabled"
        target.session_version += 1
        await db.commit()
        await db.refresh(target)
    return AdminUserSingleResponse(user=await _serialize_admin_user(db, target))


@router.post("/users/{user_id}/reset-password", response_model=AdminUserResetPasswordResponse)
async def reset_user_password(
    user_id: str,
    response: Response,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> AdminUserResetPasswordResponse:
    response.headers["Cache-Control"] = "no-store"
    target = (
        await db.execute(select(User).where(User.id == user_id).with_for_update())
    ).scalar_one_or_none()
    if target is None:
        raise NotFoundError("User not found")
    if target.id == admin.id or target.is_admin:
        raise ForbiddenError("Cannot reset an administrator password from user management")
    if target.status == "pending":
        raise ConflictError("user_pending", "Approve or reject pending registrations first")

    temporary_password = generate_temporary_password()
    target.password_hash = hash_password(temporary_password)
    target.session_version += 1
    await db.commit()
    await db.refresh(target)
    return AdminUserResetPasswordResponse(
        user=await _serialize_admin_user(db, target),
        temporary_password=temporary_password,
    )


@router.post("/users/{user_id}/enable", response_model=AdminUserSingleResponse)
async def enable_user(
    user_id: str,
    _admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> AdminUserSingleResponse:
    target = (
        await db.execute(select(User).where(User.id == user_id).with_for_update())
    ).scalar_one_or_none()
    if target is None:
        raise NotFoundError("User not found")
    if target.status == "pending":
        raise ConflictError("user_pending", "Use approve to activate a pending registration")

    if target.status != "active":
        target.status = "active"
        await db.commit()
        await db.refresh(target)
    return AdminUserSingleResponse(user=await _serialize_admin_user(db, target))


@router.delete("/users/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_user(
    user_id: str,
    admin: User = Depends(get_admin_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    target = (
        await db.execute(select(User).where(User.id == user_id).with_for_update())
    ).scalar_one_or_none()
    if target is None:
        raise NotFoundError("User not found")
    if target.id == admin.id or target.is_admin:
        raise ForbiddenError("Cannot delete an administrator account")

    await db.delete(target)
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
