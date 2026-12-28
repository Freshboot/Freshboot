-- What a script sent with "Idempotency-Key", so asking twice opens one test.
ALTER TABLE tests ADD COLUMN idempotency_key TEXT;
ALTER TABLE tests ADD COLUMN idempotency_hash TEXT;
CREATE UNIQUE INDEX tests_idempotency ON tests (owner_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
