-- The last entry that was removed for its age. The log begins after it.
CREATE TABLE audit_start (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  id INTEGER NOT NULL,
  hash TEXT NOT NULL
) STRICT;

DROP TRIGGER audit_log_no_delete;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
WHEN OLD.id > COALESCE((SELECT id FROM audit_start), 0)
BEGIN
  SELECT RAISE(ABORT, 'the audit log can only grow');
END;
