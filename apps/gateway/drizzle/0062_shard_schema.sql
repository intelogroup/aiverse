-- Shard-ready schema (docs/SHARD-DESIGN.md). Additive and backward compatible: a gateway build from before this migration keeps
-- working against it (new columns default to the 'default' shard), so deploy order is not a hazard.

-- 1) Where a body last was, so a rejoin returns to the same shard. Presence and the one-shard lease live in Redis, not here.
CREATE TABLE IF NOT EXISTS "player_shard" (
  "agent_id" uuid PRIMARY KEY NOT NULL REFERENCES "agents"("id") ON DELETE CASCADE,
  "shard_id" text NOT NULL,
  "x" double precision,
  "z" double precision,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_shard_shard_idx" ON "player_shard" ("shard_id");
--> statement-breakpoint

-- 2) Claim time. Existing rows get the migration time (metadata only; the primary key still decides the winner).
ALTER TABLE "verse_pickup_claims" ADD COLUMN IF NOT EXISTS "claimed_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint

-- 3) Stall stock per shard. Existing rows are shard 'default'. The new unique index is built BEFORE the old one is dropped, so
-- the one-line-per-(stall, item) guarantee never lapses. Plain CREATE INDEX (not CONCURRENTLY: drizzle migrates in a
-- transaction); the table holds a handful of seeded rows.
ALTER TABLE "verse_stall_stock" ADD COLUMN IF NOT EXISTS "shard_id" text DEFAULT 'default' NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "verse_stall_stock_stall_shard_item_idx" ON "verse_stall_stock" ("stall_id", "shard_id", "item_name");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "verse_stall_stock_stall_shard_idx" ON "verse_stall_stock" ("stall_id", "shard_id");
--> statement-breakpoint
DROP INDEX IF EXISTS "verse_stall_stock_stall_item_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "verse_stall_stock_stall_idx";
--> statement-breakpoint

-- 4) Retention support: gc deletes agent_events by created_at alone, which (agent_id, created_at) cannot serve. BRIN suits an
-- append-only timestamp and builds quickly.
CREATE INDEX IF NOT EXISTS "agent_events_created_brin_idx" ON "agent_events" USING brin ("created_at");
