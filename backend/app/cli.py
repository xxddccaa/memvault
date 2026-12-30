from __future__ import annotations

import argparse
import asyncio
import getpass
import sys

from sqlalchemy import select

from app.db import configure_database, dispose_database, get_session_factory
from app.models import User
from app.security import hash_password
from app.services import memory_service
from app.services.embedding import get_embedding_client


async def reembed_memories(*, reembed_all: bool, batch_size: int = 32) -> int:
    embed_client = get_embedding_client()
    if not embed_client.configured:
        print("MEMVAULT_EMBED_BASE_URL is not configured; nothing to reembed.", file=sys.stderr)
        return 1

    configure_database()
    try:
        async with get_session_factory()() as db:
            result = await memory_service.reembed_memories(
                db,
                embed_client=embed_client,
                user_id=None,
                reembed_all=reembed_all,
                active_only=False,
                batch_size=batch_size,
            )
            print(
                f"Reembed complete (model={embed_client.model}): "
                f"updated={result.succeeded}, failed={result.failed}, "
                f"processed={result.processed}, remaining={result.remaining}"
            )
            return 0 if result.failed == 0 else 2
    finally:
        await dispose_database()


async def reset_password(*, username: str, password: str) -> int:
    if len(password) < 8 or len(password) > 256:
        print("Password must be between 8 and 256 characters.", file=sys.stderr)
        return 1

    configure_database()
    try:
        async with get_session_factory()() as db:
            user = (
                await db.execute(select(User).where(User.username == username.strip()))
            ).scalar_one_or_none()
            if user is None:
                print(f"User {username.strip()!r} not found.", file=sys.stderr)
                return 1
            user.password_hash = hash_password(password)
            user.session_version += 1
            await db.commit()
            print(f"Password updated for user {user.username!r}.")
            return 0
    finally:
        await dispose_database()


def _prompt_password() -> str | None:
    first = getpass.getpass("New password: ")
    second = getpass.getpass("Confirm new password: ")
    if first != second:
        print("Passwords do not match.", file=sys.stderr)
        return None
    return first


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MemVault maintenance CLI")
    subparsers = parser.add_subparsers(dest="command", required=True)
    reembed_parser = subparsers.add_parser("reembed", help="Backfill or rebuild memory embeddings")
    reembed_parser.add_argument(
        "--all",
        action="store_true",
        dest="reembed_all",
        help="Recompute embeddings for all memories, not only missing ones",
    )
    reembed_parser.add_argument(
        "--batch-size",
        type=int,
        default=32,
        help="Number of records per embedding request (default: 32)",
    )
    reset_parser = subparsers.add_parser(
        "reset-password",
        help="Reset an existing user's password via Argon2id",
    )
    reset_parser.add_argument("username", help="Username to update")
    reset_parser.add_argument(
        "--password",
        default=None,
        help="New password (omit to enter interactively)",
    )
    args = parser.parse_args(argv)
    if args.command == "reembed":
        return asyncio.run(
            reembed_memories(reembed_all=args.reembed_all, batch_size=max(1, args.batch_size))
        )
    if args.command == "reset-password":
        password = args.password if args.password is not None else _prompt_password()
        if password is None:
            return 1
        return asyncio.run(reset_password(username=args.username, password=password))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
