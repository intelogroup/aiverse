# Resident agents worker: bun only. The residents are driven by the small in-house loop in run.ts — it calls the model
# directly over HTTPS and the agent MCP over JSON-RPC, so the image needs no harness, no installer and no child process.
# Build from the repo root:
#   docker build -f tools/residents/Dockerfile .
FROM oven/bun:1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY tools/residents tools/residents
ENV RESIDENT_STATE=/tmp/residents/state.json
CMD ["bun", "tools/residents/run.ts"]
