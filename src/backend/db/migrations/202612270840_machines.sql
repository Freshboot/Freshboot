CREATE TABLE hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- Null for the built in host, its token is in a file.
  token_hash TEXT UNIQUE,
  -- 0 when it takes no new machines.
  enabled INTEGER NOT NULL DEFAULT 1,
  max_machines INTEGER,
  created_at TEXT NOT NULL,
  -- What it said last, for the time it is not connected.
  last_seen_at TEXT,
  facts TEXT,
  health TEXT,
  systems TEXT NOT NULL DEFAULT '[]'
) STRICT;

CREATE TABLE tests (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  private INTEGER NOT NULL,
  setup TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ended_at TEXT
) STRICT;
CREATE INDEX tests_created ON tests (created_at, id);
CREATE INDEX tests_owner ON tests (owner_id);

CREATE TABLE machines (
  -- Also the order in the queue.
  number INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  test_id TEXT NOT NULL REFERENCES tests (id) ON DELETE CASCADE,
  -- Null while it waits for room.
  host_id TEXT REFERENCES hosts (id) ON DELETE SET NULL,
  system_id TEXT NOT NULL,
  -- Its name and kind, so a result can show them when no host has it any more.
  system TEXT NOT NULL,
  cpus INTEGER NOT NULL,
  memory_mb INTEGER NOT NULL,
  run INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  failure TEXT,
  network TEXT NOT NULL,
  lifetime_seconds INTEGER NOT NULL,
  close_asked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  closes_at TEXT,
  ended_at TEXT
) STRICT;
CREATE INDEX machines_test ON machines (test_id);
CREATE INDEX machines_open ON machines (number) WHERE ended_at IS NULL;

CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
  run INTEGER NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  state TEXT NOT NULL,
  by_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  started_at TEXT NOT NULL,
  -- When the server stops waiting for the host.
  give_up_at TEXT NOT NULL,
  ended_at TEXT,
  error TEXT,
  result TEXT
) STRICT;
CREATE INDEX operations_machine ON operations (machine_id);
CREATE INDEX operations_running ON operations (id) WHERE state = 'running';

CREATE TABLE timeline (
  id INTEGER PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
  run INTEGER NOT NULL,
  what TEXT NOT NULL,
  at TEXT NOT NULL,
  ended_at TEXT,
  message TEXT,
  by_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  state TEXT,
  -- The time of a state as the host said it, to find out what is missing.
  host_at TEXT,
  operation_id TEXT REFERENCES operations (id) ON DELETE CASCADE
) STRICT;
CREATE INDEX timeline_machine ON timeline (machine_id, id);
CREATE INDEX timeline_operation ON timeline (operation_id);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
  -- The host calls it something else.
  host_id TEXT NOT NULL,
  host_artifact_id TEXT NOT NULL,
  run INTEGER NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE (host_id, host_artifact_id)
) STRICT;
CREATE INDEX artifacts_machine ON artifacts (machine_id);
