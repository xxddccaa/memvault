from __future__ import annotations

import logging
import math
import struct
from urllib.parse import urlsplit

import httpx

from app.config import Settings, get_settings

logger = logging.getLogger(__name__)

_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
# Keep float4 norms well inside IEEE-754 single-precision normal range so pgvector
# cosine_distance cannot overflow or underflow to NaN.
_MIN_EMBEDDING_NORM = 1e-12
_MAX_EMBEDDING_NORM = 1e12


def _parse_pgvector_embedding(raw_vec: object, expected_dim: int) -> list[float] | None:
    if not isinstance(raw_vec, list) or len(raw_vec) != expected_dim:
        return None
    parsed: list[float] = []
    packed_values: list[float] = []
    max_abs = 0.0
    for element in raw_vec:
        if isinstance(element, bool) or not isinstance(element, (int, float)):
            return None
        try:
            value = float(element)
            # pgvector stores float4 elements; reject values that overflow or turn non-finite.
            packed = struct.unpack("<f", struct.pack("<f", value))[0]
        except (OverflowError, ValueError, struct.error):
            return None
        if not math.isfinite(value) or not math.isfinite(packed):
            return None
        abs_packed = abs(packed)
        if abs_packed > max_abs:
            max_abs = abs_packed
        parsed.append(value)
        packed_values.append(packed)
    if not math.isfinite(max_abs) or max_abs == 0.0:
        return None
    scaled_sq_sum = 0.0
    for packed in packed_values:
        scaled = packed / max_abs
        scaled_sq_sum += scaled * scaled
    if not math.isfinite(scaled_sq_sum) or scaled_sq_sum <= 0.0:
        return None
    raw_norm = max_abs * math.sqrt(scaled_sq_sum)
    if not math.isfinite(raw_norm) or not (_MIN_EMBEDDING_NORM <= raw_norm <= _MAX_EMBEDDING_NORM):
        return None
    return parsed


def _parse_embedding_response(
    body: object,
    expected_count: int,
    expected_dim: int,
) -> list[list[float]] | None:
    if not isinstance(body, dict):
        logger.warning(
            "Embedding response top-level payload was not an object; degrading gracefully"
        )
        return None

    items = body.get("data")
    if not isinstance(items, list) or len(items) != expected_count:
        logger.warning("Embedding response shape mismatch; degrading gracefully")
        return None

    by_index: dict[int, list[float]] = {}
    for item in items:
        if not isinstance(item, dict):
            logger.warning("Embedding response item was not an object; degrading gracefully")
            return None
        index = item.get("index")
        if type(index) is not int or index < 0 or index >= expected_count or index in by_index:
            logger.warning("Embedding response contained invalid batch index; degrading gracefully")
            return None
        vector = _parse_pgvector_embedding(item.get("embedding"), expected_dim)
        if vector is None:
            logger.warning(
                "Embedding vector failed dimension or finite-float validation (expected %d); "
                "degrading gracefully",
                expected_dim,
            )
            return None
        by_index[index] = vector

    return [by_index[idx] for idx in range(expected_count)]


def build_embedding_text(
    *,
    scope: str,
    category: str,
    tags: list[str],
    title: str,
    content: str,
) -> str:
    tags_csv = ", ".join(tags)
    return f"[{scope}] [{category}] tags: {tags_csv}\n{title}\n\n{content[:500]}"


def is_loopback_url(url: str) -> bool:
    host = (urlsplit(url).hostname or "").lower()
    return host in _LOOPBACK_HOSTS


class EmbeddingClient:
    def __init__(
        self,
        settings: Settings | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._settings = settings
        self._transport = transport

    @property
    def settings(self) -> Settings:
        return self._settings if self._settings is not None else get_settings()

    @property
    def model(self) -> str:
        return self.settings.embed_model

    @property
    def dim(self) -> int:
        return self.settings.embed_dim

    @property
    def configured(self) -> bool:
        return self.settings.embed_configured

    async def embed_text(self, text: str) -> list[float] | None:
        results = await self.embed_texts([text])
        if not results:
            return None
        return results[0]

    async def embed_texts(self, texts: list[str]) -> list[list[float]] | None:
        if not texts:
            return []
        cfg = self.settings
        base_url = cfg.embed_base_url.strip().rstrip("/")
        if not base_url:
            return None

        url = f"{base_url}/embeddings"
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if cfg.embed_api_key.strip():
            headers["Authorization"] = f"Bearer {cfg.embed_api_key.strip()}"

        payload: dict[str, object] = {"model": cfg.embed_model, "input": texts}
        if cfg.embed_send_dimensions:
            payload["dimensions"] = cfg.embed_dim

        try:
            # Disable env proxy lookup for loopback embedding services to prevent proxy hijacking.
            trust_env = not is_loopback_url(url)
            async with httpx.AsyncClient(
                timeout=cfg.embed_timeout_seconds,
                trust_env=trust_env,
                transport=self._transport,
            ) as client:
                response = await client.post(url, json=payload, headers=headers)
                response.raise_for_status()
                body = response.json()
            return _parse_embedding_response(body, len(texts), cfg.embed_dim)
        except Exception as exc:
            logger.warning(
                "Embedding request failed (%s); degrading gracefully", type(exc).__name__
            )
            return None


_embedding_client = EmbeddingClient()


def get_embedding_client() -> EmbeddingClient:
    return _embedding_client
