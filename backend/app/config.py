from __future__ import annotations

import ipaddress
from functools import lru_cache
from urllib.parse import urlsplit, urlunsplit

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


def normalize_async_database_url(raw_url: str) -> str:
    """Ensure SQLAlchemy async engine always uses the asyncpg driver."""
    url = raw_url.strip()
    if not url:
        return url
    parts = urlsplit(url)
    if parts.scheme in {"postgres", "postgresql"}:
        return urlunsplit(
            ("postgresql+asyncpg", parts.netloc, parts.path, parts.query, parts.fragment)
        )
    return url


def normalize_sync_database_url(raw_url: str) -> str:
    """Convert asyncpg URL to a standard psycopg/postgresql URL when needed."""
    url = raw_url.strip()
    if not url:
        return url
    parts = urlsplit(url)
    if parts.scheme in {"postgres", "postgresql+asyncpg"}:
        return urlunsplit(("postgresql", parts.netloc, parts.path, parts.query, parts.fragment))
    return url


_DISALLOWED_SECRET_KEYS = frozenset(
    {
        "replace-with-a-random-string-at-least-32-chars-long",
        "change-me-in-env-at-least-32-characters-long",
        "your-secret-key-at-least-32-characters-long",
    }
)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="MEMVAULT_",
        case_sensitive=False,
        extra="ignore",
        # Prevent ValidationError tracebacks from echoing credentials or signing secrets.
        hide_input_in_errors=True,
    )

    database_url: str
    test_database_url: str | None = None
    secret_key: str
    embed_base_url: str = ""
    embed_api_key: str = ""
    embed_model: str = "Qwen3-Embedding-0.6B"
    embed_dim: int = 1024
    embed_send_dimensions: bool = False
    embed_timeout_seconds: float = 10.0
    host: str = "127.0.0.1"
    port: int = 8200
    allow_registration: bool = True
    auth_rate_limit_per_min: int = Field(default=15, ge=0)
    trusted_proxies: str = ""
    cookie_secure: bool = False
    public_url: str = "http://127.0.0.1:8200"
    allowed_origins: str = ""
    allowed_hosts: str = ""
    frontend_dist: str = "../frontend/dist"

    @field_validator("database_url")
    @classmethod
    def validate_database_url(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("MEMVAULT_DATABASE_URL must not be empty")
        try:
            parts = urlsplit(cleaned)
        except ValueError:
            raise ValueError("MEMVAULT_DATABASE_URL must be a valid PostgreSQL URL") from None
        if parts.scheme not in {"postgres", "postgresql", "postgresql+asyncpg"}:
            raise ValueError("MEMVAULT_DATABASE_URL must use a PostgreSQL URL scheme")
        return cleaned

    @field_validator("secret_key")
    @classmethod
    def validate_secret_key(cls, value: str) -> str:
        cleaned = value.strip()
        if len(cleaned) < 32:
            raise ValueError("MEMVAULT_SECRET_KEY must be at least 32 characters long")
        if cleaned.lower() in _DISALLOWED_SECRET_KEYS:
            raise ValueError(
                "MEMVAULT_SECRET_KEY must be replaced with a unique generated secret"
            )
        return cleaned

    @field_validator("embed_dim")
    @classmethod
    def validate_embed_dim(cls, value: int) -> int:
        if value <= 0:
            raise ValueError("MEMVAULT_EMBED_DIM must be positive")
        return value

    @field_validator("trusted_proxies")
    @classmethod
    def validate_trusted_proxies(cls, value: str) -> str:
        parse_trusted_proxy_networks(value)
        return value

    @property
    def trusted_proxy_networks(
        self,
    ) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
        return parse_trusted_proxy_networks(self.trusted_proxies)

    @property
    def async_database_url(self) -> str:
        return normalize_async_database_url(self.database_url)

    @property
    def embed_configured(self) -> bool:
        return bool(self.embed_base_url.strip())


def parse_trusted_proxy_networks(
    raw: str,
) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """Parse comma-separated proxy IPs or CIDR blocks for trusted X-Forwarded-For handling."""
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for entry in raw.split(","):
        cleaned = entry.strip()
        if not cleaned:
            continue
        try:
            networks.append(ipaddress.ip_network(cleaned, strict=False))
        except ValueError:
            raise ValueError(
                f"MEMVAULT_TRUSTED_PROXIES contains an invalid IP or CIDR: {cleaned!r}"
            ) from None
    return tuple(networks)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
