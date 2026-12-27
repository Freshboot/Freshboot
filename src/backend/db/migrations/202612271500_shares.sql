CREATE TABLE shares (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  terms TEXT NOT NULL,
  -- A link ends with who made it and with what it shares.
  by_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  test_id TEXT REFERENCES tests (id) ON DELETE CASCADE,
  machine_id TEXT REFERENCES machines (id) ON DELETE CASCADE,
  build_id TEXT REFERENCES builds (id) ON DELETE CASCADE,
  password_hash TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT
) STRICT;
CREATE INDEX shares_by ON shares (by_id);
CREATE INDEX shares_test ON shares (test_id);
CREATE INDEX shares_machine ON shares (machine_id);
CREATE INDEX shares_build ON shares (build_id);

-- Browsers that opened a link.
CREATE TABLE share_guests (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  -- Set for somebody with an account, and it ends with their session.
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
) STRICT;
CREATE INDEX share_guests_share ON share_guests (share_id, last_seen_at);
CREATE INDEX share_guests_user ON share_guests (user_id);
CREATE INDEX share_guests_session ON share_guests (session_id);

-- Tests that a link opened. They count for its limits, also when the test or
-- the guest is gone.
CREATE TABLE share_starts (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
  guest_id TEXT REFERENCES share_guests (id) ON DELETE SET NULL,
  test_id TEXT REFERENCES tests (id) ON DELETE SET NULL,
  -- The address, or the network with IPv6.
  network TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX share_starts_share ON share_starts (share_id);
CREATE INDEX share_starts_guest ON share_starts (guest_id);
CREATE INDEX share_starts_test ON share_starts (test_id);
