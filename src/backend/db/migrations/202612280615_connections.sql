-- What machines connected to, or tried to. The content is never read.
CREATE TABLE connections (
  machine_id TEXT NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
  run INTEGER NOT NULL,
  -- The host counts them, from 1 in each run.
  id INTEGER NOT NULL,
  -- Counts up with each change, to get only what is new.
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  ended_at TEXT,
  protocol TEXT NOT NULL,
  address TEXT NOT NULL,
  port INTEGER NOT NULL,
  name TEXT,
  bytes_up INTEGER NOT NULL,
  bytes_down INTEGER NOT NULL,
  allowed INTEGER NOT NULL,
  reason TEXT,
  -- Null when the system has no list of its own traffic.
  system INTEGER,
  PRIMARY KEY (machine_id, run, id)
) STRICT;
CREATE INDEX connections_seq ON connections (machine_id, seq);
-- Connections of a machine that were not kept since there were too many.
ALTER TABLE machines ADD COLUMN dropped_connections INTEGER NOT NULL DEFAULT 0;
