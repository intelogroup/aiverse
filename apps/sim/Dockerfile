# The sim's GLBs: whatever the checkout has, the rest fetched from R2 by the hashes in assets.lock.json.
FROM oven/bun:1.5.0 AS assets
WORKDIR /app
COPY tools/assets/assets.ts tools/assets/assets.ts
COPY assets.lock.json ./
COPY apps/console/public/assets apps/console/public/assets
RUN bun tools/assets/assets.ts pull --keep-local --only 'apps/console/public/assets/{world-*-collision.glb,interiors/*.glb}'

FROM oven/bun:1.5.0 AS base
WORKDIR /app
COPY package.json bun.lock* ./
# A frozen install needs every workspace package.json listed in the lockfile.
COPY apps/gateway/package.json apps/gateway/package.json
COPY apps/hunt/package.json apps/hunt/package.json
COPY apps/sim/package.json apps/sim/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/topics/package.json packages/topics/package.json
COPY packages/agent-sdk/package.json packages/agent-sdk/package.json
COPY packages/world-sim/package.json packages/world-sim/package.json
COPY packages/shard-directory/package.json packages/shard-directory/package.json
RUN bun install --frozen-lockfile
COPY apps/sim apps/sim
# data/ holds the baked navmesh (world-city3-navmesh.bin), tied by sha256 to world-city3-collision.glb.
COPY packages/world-sim packages/world-sim
COPY packages/shard-directory packages/shard-directory
COPY docs/procedural-city/tea-house/plan.json docs/procedural-city/tea-house/plan.json
# Only what loadVerseSim reads (~20 MB); the render GLBs and cast models stay out of the image.
COPY apps/console/public/assets/districts.json apps/console/public/assets/city3-places.json apps/console/public/assets/city3-anchors.json apps/console/public/assets/
COPY --from=assets /app/apps/console/public/assets/world-*-collision.glb apps/console/public/assets/
COPY --from=assets /app/apps/console/public/assets/interiors apps/console/public/assets/interiors
COPY apps/console/public/assets/collectibles/easter-eggs.json apps/console/public/assets/collectibles/
ENV SIM_HOST=0.0.0.0 SIM_PORT=3020
EXPOSE 3020
CMD ["bun", "run", "--cwd", "apps/sim", "start"]
