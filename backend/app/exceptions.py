from __future__ import annotations

from typing import Any


class MemVaultError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        status_code: int = 400,
        extra: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.extra = extra or {}
        self.headers = headers or {}


class NotFoundError(MemVaultError):
    def __init__(self, message: str = "Resource not found") -> None:
        super().__init__("not_found", message, status_code=404)


class UnauthorizedError(MemVaultError):
    def __init__(self, message: str = "Authentication required") -> None:
        super().__init__("unauthorized", message, status_code=401)


class ForbiddenError(MemVaultError):
    def __init__(self, message: str = "Operation not allowed") -> None:
        super().__init__("forbidden", message, status_code=403)


class ConflictError(MemVaultError):
    def __init__(self, code: str, message: str, extra: dict[str, Any] | None = None) -> None:
        super().__init__(code, message, status_code=409, extra=extra)


class DuplicateSuspectedError(ConflictError):
    def __init__(self, similar: list[dict[str, Any]]) -> None:
        super().__init__(
            "duplicate_suspected",
            "Similar active memory already exists",
            extra={"similar": similar},
        )
        self.similar = similar
