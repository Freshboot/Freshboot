-- Licenses somebody accepted before a system was built. Each is asked once.
CREATE TABLE accepted_licenses (
  license TEXT PRIMARY KEY,
  -- The name stays when the account is gone.
  accepted_by TEXT NOT NULL,
  accepted_at TEXT NOT NULL
) STRICT;
