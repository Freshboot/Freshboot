ALTER TABLE users ADD COLUMN last_seen_at TEXT;
-- Sealed. Null while the account has no second step.
ALTER TABLE users ADD COLUMN second_step TEXT;

CREATE TABLE sso_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  -- Sealed. Null for a client without a secret.
  client_secret TEXT,
  scopes TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  create_accounts INTEGER NOT NULL,
  default_role TEXT NOT NULL CHECK (default_role IN ('viewer', 'member', 'admin')),
  email_domains TEXT NOT NULL,
  groups_claim TEXT NOT NULL,
  -- The groups that give each role.
  role_groups TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

-- Who a provider says somebody is. Only the subject counts, never the email.
CREATE TABLE sso_accounts (
  provider_id TEXT NOT NULL REFERENCES sso_providers (id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- What the provider calls them, only to show it.
  name TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  -- Null until they signed in this way.
  last_sign_in_at TEXT,
  PRIMARY KEY (provider_id, subject),
  UNIQUE (provider_id, user_id)
) STRICT;
CREATE INDEX sso_accounts_user ON sso_accounts (user_id);

-- Metrics are off while there is no row.
CREATE TABLE metrics_token (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
