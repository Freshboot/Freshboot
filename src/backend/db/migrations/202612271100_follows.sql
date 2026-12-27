-- A repo an app takes new releases from.
CREATE TABLE follows (
  app_id TEXT PRIMARY KEY REFERENCES apps (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  base TEXT NOT NULL,
  api TEXT NOT NULL,
  path TEXT NOT NULL,
  prereleases INTEGER NOT NULL,
  -- Which tags count, like v*. Empty takes all.
  tag_pattern TEXT NOT NULL,
  -- Sealed.
  token TEXT,
  minutes INTEGER NOT NULL,
  -- The test to open for a new build. Null only adds the build.
  test TEXT,
  -- Releases published from here on are new. Null before the first look.
  since TEXT,
  validator TEXT,
  -- What the server said last, for when it says nothing changed.
  listing TEXT NOT NULL,
  checked_at TEXT,
  next_at TEXT NOT NULL,
  error TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  -- A repo that moved or a release that changed, in words.
  message TEXT
) STRICT;

CREATE TABLE follow_releases (
  app_id TEXT NOT NULL REFERENCES follows (app_id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  -- A release that is left out has 1 here.
  skipped INTEGER NOT NULL,
  -- What its files were when the build was made. Null before that.
  built TEXT,
  -- What its files were at the last look, and since when.
  seen TEXT,
  seen_at TEXT,
  build_id TEXT REFERENCES builds (id) ON DELETE SET NULL,
  -- The new build still has to be told and tested.
  pending INTEGER NOT NULL DEFAULT 0,
  -- The test that was opened and not yet told about.
  test_id TEXT REFERENCES tests (id) ON DELETE SET NULL,
  PRIMARY KEY (app_id, tag)
) STRICT;

CREATE TABLE webhooks (
  -- "server" or the id of an app.
  scope TEXT PRIMARY KEY,
  app_id TEXT REFERENCES apps (id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  -- Sealed, the address has a secret in it.
  url TEXT NOT NULL,
  error TEXT,
  sent_at TEXT
) STRICT;

CREATE TABLE notices (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX notices_app ON notices (app_id, created_at);

ALTER TABLE build_files ADD COLUMN version TEXT;
-- Opened by itself, so it waits behind the tests of people.
ALTER TABLE tests ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
