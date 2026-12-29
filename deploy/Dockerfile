# Stage 1: build the React SPA
FROM node:22-alpine AS frontend-builder
WORKDIR /src/frontend
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
COPY frontend/package.json frontend/pnpm-lock.yaml* ./
RUN pnpm install --frozen-lockfile
COPY frontend/ ./
RUN pnpm build

# Stage 2: Python 3.12 backend serving API, MCP, and built frontend
FROM python:3.12-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy \
    MEMVAULT_FRONTEND_DIST=/app/frontend/dist \
    MEMVAULT_HOST=0.0.0.0 \
    MEMVAULT_PORT=8200

COPY --from=ghcr.io/astral-sh/uv:0.9.18 /uv /usr/local/bin/uv

WORKDIR /app/backend
COPY backend/pyproject.toml backend/uv.lock* ./
RUN uv sync --no-dev --python 3.12

COPY backend/alembic.ini ./
COPY backend/alembic ./alembic
COPY backend/app ./app
COPY --from=frontend-builder /src/frontend/dist /app/frontend/dist

EXPOSE 8200
CMD ["sh", "-c", "uv run --no-sync alembic upgrade head && uv run --no-sync uvicorn app.main:app --host ${MEMVAULT_HOST:-0.0.0.0} --port ${MEMVAULT_PORT:-8200} --no-proxy-headers"]
