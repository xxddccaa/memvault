.PHONY: backend-sync backend-migrate backend-dev backend-test backend-lint backend-reembed docker-up docker-down

backend-sync:
	cd backend && uv sync --python 3.12

backend-migrate:
	cd backend && uv run alembic upgrade head

backend-dev:
	cd backend && uv run uvicorn app.main:app --host $${MEMVAULT_HOST:-127.0.0.1} --port $${MEMVAULT_PORT:-8200} --no-proxy-headers --reload

backend-lint:
	cd backend && uv run ruff check app tests

backend-test:
	cd backend && uv run pytest -q

backend-reembed:
	cd backend && uv run python -m app.cli reembed

docker-up:
	docker compose --env-file .env -f deploy/docker-compose.yml up --build -d

docker-down:
	docker compose --env-file .env -f deploy/docker-compose.yml down
