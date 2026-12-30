"""Add admin role, user approval status, and invite codes.

Revision ID: 0004_admin_invites_and_approval
Revises: 0003_memory_short_ref
Create Date: 2026-12-30 12:55:00
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0004_admin_invites_and_approval"
down_revision: str | None = "0003_memory_short_ref"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "invite_codes",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "created_by",
            sa.Text(),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("code_prefix", sa.Text(), nullable=False),
        sa.Column("code_hash", sa.Text(), nullable=False, unique=True),
        sa.Column("code_ciphertext", sa.Text(), nullable=True),
        sa.Column("max_uses", sa.Integer(), nullable=False, server_default=sa.text("1")),
        sa.Column("used_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint("max_uses >= 1", name="ck_invite_codes_max_uses_positive"),
        sa.CheckConstraint(
            "used_count >= 0 AND used_count <= max_uses",
            name="ck_invite_codes_used_count_bounds",
        ),
    )
    op.create_index(
        "idx_invite_codes_created_at",
        "invite_codes",
        [sa.text("created_at DESC")],
    )

    op.add_column(
        "users",
        sa.Column(
            "is_admin",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
    )
    op.add_column(
        "users",
        sa.Column(
            "status",
            sa.Text(),
            nullable=False,
            server_default=sa.text("'active'"),
        ),
    )
    op.add_column(
        "users",
        sa.Column(
            "invited_by_code_id",
            sa.Text(),
            sa.ForeignKey("invite_codes.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.add_column(
        "users",
        sa.Column("approved_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column(
        "users",
        sa.Column(
            "approved_by",
            sa.Text(),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.create_check_constraint(
        "ck_users_status_valid",
        "users",
        "status IN ('pending', 'active', 'disabled')",
    )

    # Promote the earliest pre-existing user to administrator when upgrading a populated database.
    op.execute(
        """
        UPDATE users
        SET is_admin = true
        WHERE id = (
            SELECT id
            FROM users
            ORDER BY created_at ASC, id ASC
            LIMIT 1
        )
        AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin = true)
        """
    )


def downgrade() -> None:
    op.drop_constraint("ck_users_status_valid", "users", type_="check")
    op.drop_column("users", "approved_by")
    op.drop_column("users", "approved_at")
    op.drop_column("users", "invited_by_code_id")
    op.drop_column("users", "status")
    op.drop_column("users", "is_admin")

    op.drop_index("idx_invite_codes_created_at", table_name="invite_codes")
    op.drop_table("invite_codes")
