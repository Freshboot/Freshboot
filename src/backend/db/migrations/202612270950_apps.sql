CREATE TABLE apps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  private INTEGER NOT NULL,
  -- How a new build is told to belong to this app.
  key TEXT NOT NULL,
  -- Null keeps every build.
  keep_builds INTEGER,
  -- The number of the last build, so one that was deleted is not used again.
  last_number INTEGER NOT NULL DEFAULT 0,
  icon BLOB,
  icon_type TEXT,
  -- How each system installs and opens it, where that is not the default.
  install TEXT NOT NULL DEFAULT '{}',
  -- Which file name people picked for a system.
  rules TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX apps_created ON apps (created_at, id);
CREATE INDEX apps_key ON apps (key);

CREATE TABLE builds (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  version TEXT,
  notes TEXT NOT NULL,
  state TEXT NOT NULL,
  error TEXT,
  source TEXT NOT NULL,
  -- The address a web build opens.
  url TEXT,
  -- Files people picked for a system.
  chosen TEXT NOT NULL DEFAULT '{}',
  by_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  UNIQUE (app_id, number)
) STRICT;

CREATE TABLE build_files (
  id TEXT PRIMARY KEY,
  build_id TEXT NOT NULL REFERENCES builds (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  -- Null while nobody knows.
  size INTEGER,
  sha256 TEXT,
  -- Where it came from. Null for an upload.
  url TEXT,
  -- Where it is downloaded, when that is another address.
  fetch_url TEXT,
  state TEXT NOT NULL,
  error TEXT,
  info TEXT NOT NULL
) STRICT;
CREATE INDEX build_files_build ON build_files (build_id, position);
CREATE INDEX build_files_sha256 ON build_files (sha256);

-- Uploads that are not a build yet. A cut upload goes on where it stopped.
CREATE TABLE app_uploads (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  touched_at TEXT NOT NULL
) STRICT;

CREATE TABLE github_tokens (
  user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  sealed TEXT NOT NULL
) STRICT;

ALTER TABLE tests ADD COLUMN app_id TEXT REFERENCES apps (id) ON DELETE SET NULL;
CREATE INDEX tests_app ON tests (app_id, created_at);
-- The file of the build that goes on this machine.
ALTER TABLE machines ADD COLUMN build_file TEXT;
