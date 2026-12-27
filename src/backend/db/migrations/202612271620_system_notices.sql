-- A notice can be about the server, like a system that was built. It has no app
-- then and goes to the admins.
CREATE TABLE notices_new (
  id TEXT PRIMARY KEY,
  app_id TEXT REFERENCES apps (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
INSERT INTO notices_new SELECT id, app_id, kind, data, path, created_at FROM notices;
DROP TABLE notices;
ALTER TABLE notices_new RENAME TO notices;
CREATE INDEX notices_app ON notices (app_id, created_at);
