-- A host has a key pair of its own now. The database only has the public half.
ALTER TABLE hosts RENAME COLUMN token_hash TO public_key;
UPDATE hosts SET public_key = NULL;
ALTER TABLE hosts ADD COLUMN joined_at TEXT;
-- The address it joined from.
ALTER TABLE hosts ADD COLUMN joined_from TEXT;

CREATE TABLE host_joins (
  -- The id the host gets.
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  server TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- Kept for a while, so a second try hears that it was used.
  used_at TEXT
) STRICT;
