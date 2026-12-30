"""Add user session_version and memory recall tracking columns.

Revision ID: 0005_session_and_insights
Revises: 0004_admin_invites_and_approval
Create Date: 2026-12-30 13:30:00
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0005_session_and_insights"
down_revision: str | None = "0004_admin_invites_and_approval"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column(
            "session_version",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("1"),
        ),
    )
    op.create_check_constraint(
        "ck_users_session_version_positive",
        "users",
        "session_version >= 1",
    )

    op.add_column(
        "memories",
        sa.Column(
            "recall_count",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("0"),
        ),
    )
    op.add_column(
        "memories",
        sa.Column("last_recalled_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_check_constraint(
        "ck_memories_recall_count_non_negative",
        "memories",
        "recall_count >= 0",
    )
    op.create_index(
        "idx_memories_user_status_recall",
        "memories",
        ["user_id", "status", sa.text("recall_count DESC"), sa.text("last_recalled_at DESC")],
    )
    op.create_index(
        "idx_mcp_audit_logs_user_zero_hits",
        "mcp_audit_logs",
        ["user_id", sa.text("created_at DESC")],
        postgresql_where=sa.text("tool_name = 'recall_memories' AND hit_count = 0"),
    )


def downgrade() -> None:
    op.drop_index("idx_mcp_audit_logs_user_zero_hits", table_name="mcp_audit_logs")
    op.drop_index("idx_memories_user_status_recall", table_name="memories")
    op.drop_constraint("ck_memories_recall_count_non_negative", "memories", type_="check")
    op.drop_column("memories", "last_recalled_at")
    op.drop_column("memories", "recall_count")

    op.drop_constraint("ck_users_session_version_positive", "users", type_="check")
    op.drop_column("users", "session_version")
