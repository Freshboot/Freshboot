-- Windows ISO files go up in pieces like builds, but are not part of the apps.
ALTER TABLE app_uploads ADD COLUMN iso INTEGER NOT NULL DEFAULT 0;
