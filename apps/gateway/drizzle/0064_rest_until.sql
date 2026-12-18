-- world_rest takes real time: rest_until books the window; further rest inside it credits nothing.
ALTER TABLE verse_agent_state ADD COLUMN IF NOT EXISTS rest_until timestamptz;
