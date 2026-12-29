"""Add per-user monotonic short reference numbers for memories.

Revision ID: 0003_memory_short_ref
Revises: 0002_token_expiry_and_ciphertext
Create Date: 2026-12-29 13:30:00
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0003_memory_short_ref"
down_revision: str | None = "0002_token_expiry_and_ciphertext"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column(
            "next_memory_seq",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("1"),
        ),
    )
    op.add_column(
        "memories",
        sa.Column("seq_num", sa.Integer(), nullable=True),
    )

    op.execute(
        """
        WITH ranked AS (
            SELECT
                id,
                ROW_NUMBER() OVER (
                    PARTITION BY user_id
                    ORDER BY created_at ASC, id ASC
                ) AS rn
            FROM memories
        )
        UPDATE memories
        SET seq_num = ranked.rn
        FROM ranked
        WHERE memories.id = ranked.id
        """
    )
    op.execute(
        """
        UPDATE users
        SET next_memory_seq = COALESCE(
            (SELECT MAX(seq_num) + 1 FROM memories WHERE memories.user_id = users.id),
            1
        )
        """
    )

    op.alter_column("memories", "seq_num", existing_type=sa.Integer(), nullable=False)
    op.create_check_constraint(
        "ck_memories_seq_num_positive",
        "memories",
        "seq_num >= 1",
    )
    op.create_unique_constraint(
        "uq_memories_user_seq_num",
        "memories",
        ["user_id", "seq_num"],
    )


def downgrade() -> None:
    op.drop_constraint("uq_memories_user_seq_num", "memories", type_="unique")
    op.drop_constraint("ck_memories_seq_num_positive", "memories", type_="check")
    op.drop_column("memories", "seq_num")
    op.drop_column("users", "next_memory_seq")
