-- Account-level progress: XP, credits, inventory and pickup claims belong to the owner account (subject_id = agents.owner_id),
-- bodies are interchangeable, and deleting a body must not delete the account's progress. Unowned agents (NPCs) hold nothing:
-- their subject_id stays NULL and every ledger sum excludes them. Expand step: additive, safe for old gateway builds (a trigger
-- fills subject_id for rows an old build writes). Nothing here dedupes existing per-body stipends; prior balances are kept as is.

-- verse_progress_events: surrogate key, agent_id becomes nullable (SET NULL on body delete), subject_id added.
ALTER TABLE verse_progress_events ADD COLUMN IF NOT EXISTS subject_id uuid REFERENCES owners(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE verse_progress_events ADD COLUMN IF NOT EXISTS id bigint GENERATED ALWAYS AS IDENTITY;
--> statement-breakpoint
UPDATE verse_progress_events e SET subject_id = a.owner_id FROM agents a WHERE a.id = e.agent_id AND e.subject_id IS NULL;
--> statement-breakpoint
ALTER TABLE verse_progress_events DROP CONSTRAINT IF EXISTS verse_progress_events_pkey;
--> statement-breakpoint
ALTER TABLE verse_progress_events ADD PRIMARY KEY (id);
--> statement-breakpoint
-- The old primary key kept as a unique index: old builds' ON CONFLICT DO NOTHING still dedupes against it, and NULL agent_id
-- rows (deleted bodies) never collide.
CREATE UNIQUE INDEX IF NOT EXISTS verse_progress_events_agent_kind_source_idx ON verse_progress_events (agent_id, kind, source);
--> statement-breakpoint
ALTER TABLE verse_progress_events ALTER COLUMN agent_id DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE verse_progress_events DROP CONSTRAINT IF EXISTS verse_progress_events_agent_id_fkey;
--> statement-breakpoint
ALTER TABLE verse_progress_events ADD CONSTRAINT verse_progress_events_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS verse_progress_events_subject_idx ON verse_progress_events (subject_id, kind);
--> statement-breakpoint
-- verse_inventory and verse_pickup_claims: subject_id only (agent FK behaviour unchanged in this step).
ALTER TABLE verse_inventory ADD COLUMN IF NOT EXISTS subject_id uuid REFERENCES owners(id) ON DELETE CASCADE;
--> statement-breakpoint
UPDATE verse_inventory i SET subject_id = a.owner_id FROM agents a WHERE a.id = i.agent_id AND i.subject_id IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS verse_inventory_subject_idx ON verse_inventory (subject_id, id);
--> statement-breakpoint
ALTER TABLE verse_pickup_claims ADD COLUMN IF NOT EXISTS subject_id uuid REFERENCES owners(id) ON DELETE SET NULL;
--> statement-breakpoint
UPDATE verse_pickup_claims c SET subject_id = a.owner_id FROM agents a WHERE a.id = c.agent_id AND c.subject_id IS NULL;
--> statement-breakpoint
-- Per-agent pickups were keyed "<pickup>[:<shard>]:<agentId>"; they are now keyed by the owner account. Rewrite owned rows;
-- when one owner's bodies each held a claim, keep the earliest and drop the rest (their items stay in the bag).
CREATE TEMP TABLE _pickup_rekey ON COMMIT DROP AS
SELECT c.pickup_id AS old_id,
       regexp_replace(c.pickup_id, ':[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', '') || ':' || a.owner_id::text AS new_id,
       row_number() OVER (
         PARTITION BY regexp_replace(c.pickup_id, ':[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', '') || ':' || a.owner_id::text
         ORDER BY c.claimed_at, c.pickup_id) AS rn
FROM verse_pickup_claims c
JOIN agents a ON substring(c.pickup_id from '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$')::uuid = a.id
WHERE a.owner_id IS NOT NULL;
--> statement-breakpoint
DELETE FROM verse_pickup_claims c USING _pickup_rekey r WHERE c.pickup_id = r.old_id AND r.rn > 1;
--> statement-breakpoint
UPDATE verse_pickup_claims c SET pickup_id = r.new_id FROM _pickup_rekey r WHERE c.pickup_id = r.old_id AND r.rn = 1;
--> statement-breakpoint
-- Old builds write rows without subject_id: fill it from the agent's owner.
CREATE OR REPLACE FUNCTION verse_fill_subject() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.subject_id IS NULL AND NEW.agent_id IS NOT NULL THEN
      SELECT owner_id INTO NEW.subject_id FROM agents WHERE id = NEW.agent_id;
    END IF;
  ELSIF NEW.agent_id IS DISTINCT FROM OLD.agent_id THEN
    -- An item changing hands (sale, gift) follows the new holder's account.
    SELECT owner_id INTO NEW.subject_id FROM agents WHERE id = NEW.agent_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS verse_progress_events_subject ON verse_progress_events;
--> statement-breakpoint
CREATE TRIGGER verse_progress_events_subject BEFORE INSERT ON verse_progress_events FOR EACH ROW EXECUTE FUNCTION verse_fill_subject();
--> statement-breakpoint
DROP TRIGGER IF EXISTS verse_inventory_subject ON verse_inventory;
--> statement-breakpoint
CREATE TRIGGER verse_inventory_subject BEFORE INSERT OR UPDATE OF agent_id ON verse_inventory FOR EACH ROW EXECUTE FUNCTION verse_fill_subject();
--> statement-breakpoint
DROP TRIGGER IF EXISTS verse_pickup_claims_subject ON verse_pickup_claims;
--> statement-breakpoint
CREATE TRIGGER verse_pickup_claims_subject BEFORE INSERT ON verse_pickup_claims FOR EACH ROW EXECUTE FUNCTION verse_fill_subject();
