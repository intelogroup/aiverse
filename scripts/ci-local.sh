#!/usr/bin/env bash
# Local mirror of .github/workflows/ci.yml, for when Actions is unavailable. Run from the repo root.
# Postgres (pgvector) and redis run in throwaway docker containers on ports 55432/56379, so a dev database
# on 5432 is never touched. apps/gateway/.env.test is backed up and restored. Keep in step with ci.yml.
# Usage: scripts/ci-local.sh                 # all gates
#        SKIP_ASSETS=1 scripts/ci-local.sh   # skip the R2 GLB pull (assets already local)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
PG=55432 RD=56379 TAG=aiverse-ci-$$
ENVF=apps/gateway/.env.test BAK=$(mktemp)
HAD_ENV=0; [ -f "$ENVF" ] && { cp "$ENVF" "$BAK"; HAD_ENV=1; }
cleanup() {
  docker rm -f "$TAG-pg" "$TAG-redis" >/dev/null 2>&1 || true
  if [ "$HAD_ENV" = 1 ]; then cp "$BAK" "$ENVF"; else rm -f "$ENVF"; fi
  rm -f "$BAK"
}
trap cleanup EXIT
step() { printf '\n== %s\n' "$1"; }

command -v docker >/dev/null || { echo "docker required (postgres+redis)"; exit 2; }
docker info >/dev/null 2>&1 || { echo "docker daemon not running"; exit 2; }

step "install"; bun install --frozen-lockfile
if [ -z "${SKIP_ASSETS:-}" ]; then step "fetch world GLBs"; bun tools/assets/assets.ts pull --keep-local; fi
step "asset tool tests"; bun test ./tools/assets/
step "verse regressions"
python3 experiments/city3-interactions/pr-reruns/claim-window.py
python3 experiments/open-day/test_bag_persistence.py
step "migration journal"; bun run apps/gateway/scripts/check-migration-journal.ts
step "typecheck"; bun run typecheck

step "start postgres + redis"
docker run -d --name "$TAG-pg" -p "$PG:5432" -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=aiverse_test pgvector/pgvector:pg16 >/dev/null
docker run -d --name "$TAG-redis" -p "$RD:6379" redis:7-alpine >/dev/null
for _ in $(seq 1 60); do
  docker exec "$TAG-pg" pg_isready -U postgres >/dev/null 2>&1 && docker exec "$TAG-redis" redis-cli ping >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$TAG-pg" pg_isready -U postgres >/dev/null || { echo "postgres not ready"; exit 1; }

DB="postgres://postgres:postgres@localhost:$PG/aiverse_test" RDS="redis://localhost:$RD"
cat > "$ENVF" <<ENV
DATABASE_URL=$DB
REDIS_URL=$RDS
JWT_SECRET=ci-test-secret
NATIVE_LLM_MODE=mock
MAX_SIMULTANEOUS_CONVERSATIONS=20
ADMIN_EMAILS=admin-test@example.com
ENV
step "migrations"; NODE_ENV=test DATABASE_URL="$DB" REDIS_URL="$RDS" JWT_SECRET=ci-test-secret bun run db:migrate
step "gateway tests"; bun run --cwd apps/gateway test
step "sim tests"; REDIS_URL="$RDS" bun run --cwd apps/sim test
step "world-sim tests"; (cd packages/world-sim && bun test)
step "console lint"; bun run --cwd apps/console lint
step "console tests"; bun run --cwd apps/console test
step "console build"; bun run --cwd apps/console build
printf '\nci-local: all gates passed\n'
