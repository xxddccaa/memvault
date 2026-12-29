"""Add expires_at and token_ciphertext columns to api_tokens.

Revision ID: 0002_token_expiry_and_ciphertext
Revises: 0001_initial
Create Date: 2026-12-29 11:20:00
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0002_token_expiry_and_ciphertext"
down_revision: str | None = "0001_initial"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "api_tokens",
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column(
        "api_tokens",
        sa.Column("token_ciphertext", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("api_tokens", "token_ciphertext")
    op.drop_column("api_tokens", "expires_at")
