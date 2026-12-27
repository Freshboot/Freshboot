-- What a person said about a test or a machine.
ALTER TABLE tests ADD COLUMN mark TEXT;
ALTER TABLE tests ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
-- Stays when the account is deleted.
ALTER TABLE tests ADD COLUMN owner_name TEXT;
ALTER TABLE machines ADD COLUMN mark TEXT;
-- Its host, system and app as they were when it opened.
ALTER TABLE machines ADD COLUMN about TEXT;

-- growing while the host still writes it, incomplete when the end is missing.
ALTER TABLE artifacts ADD COLUMN state TEXT NOT NULL DEFAULT 'complete';
ALTER TABLE artifacts ADD COLUMN moment TEXT;
-- Set for an edited copy a person made. Its host is "".
ALTER TABLE artifacts ADD COLUMN copy_of TEXT;
ALTER TABLE artifacts ADD COLUMN by_id TEXT REFERENCES users (id) ON DELETE SET NULL;
