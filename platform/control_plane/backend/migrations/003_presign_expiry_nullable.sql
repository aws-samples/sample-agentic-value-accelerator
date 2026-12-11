-- Migration: make projects.expires_at nullable
-- Reason: a presigned URL's expiry must be measured, not derived
-- Date: 2026-10-23

-- WHY
-- ---
-- `projects.expires_at` was NOT NULL, and its only writer
-- (api/routes/projects.py, step 8) filled it from
-- `S3Service.get_expiration_time()`, which returned `utcnow() + 7 days`. That number was
-- derived from a constant and never from the credentials that signed the URL.
--
-- S3 stops honouring a presigned URL the moment the credentials that signed it expire,
-- whatever ExpiresIn said. Once the backend reaches AWS through an assumed role
-- (AVA_GOVERN_ROLE_ARN, see core/aws_clients.py) those credentials last about an hour, so
-- the stored date overstated the real lifetime by roughly two orders of magnitude - and
-- because it was persisted, the row kept asserting it long after the link had died. The
-- failure arrives as a signature error at click time, which reads as a broken link rather
-- than as an expiry.
--
-- The NOT NULL constraint is what forced the fabrication. On the ambient-credential path
-- the signing credentials' expiry genuinely is not measurable by the backend (an IAM user
-- key, an instance profile botocore refreshes, or an SSO session that ends in twenty
-- minutes - indistinguishable from inside the process), and the column had no way to say
-- so. NULL now means precisely "not measurable", which a consumer can tell apart from a
-- measured expiry. See core.aws_clients.PresignLifetime.
--
-- Existing rows are NOT rewritten. Their stored value is a fabrication, but it is also
-- the only record of when the row was created, and silently nulling it would destroy
-- information while asserting nothing new. New rows carry a measured expiry or NULL.

-- PostgreSQL
ALTER TABLE projects
ALTER COLUMN expires_at DROP NOT NULL;

-- SQLite (the default DATABASE_URL is sqlite:///./control_plane.db) does not support
-- ALTER COLUMN. SQLite 3.35+ also ignores NOT NULL enforcement changes without a table
-- rebuild, so run the rebuild below instead of the statement above:
--
--   PRAGMA foreign_keys=OFF;
--   BEGIN TRANSACTION;
--   CREATE TABLE projects_new AS SELECT * FROM projects;
--   DROP TABLE projects;
--   -- recreate via core.database.init_db(), which now declares expires_at as nullable
--   -- (Base.metadata.create_all), then:
--   INSERT INTO projects SELECT * FROM projects_new;
--   DROP TABLE projects_new;
--   COMMIT;
--   PRAGMA foreign_keys=ON;
--
-- A development database can simply be recreated: `init_db()` reads the model, which is
-- now nullable, so no migration is needed for a fresh file.

-- Rollback (PostgreSQL). Note this will FAIL if any row has been written with a NULL,
-- which is the correct outcome: restoring NOT NULL means restoring the fabrication.
-- ALTER TABLE projects ALTER COLUMN expires_at SET NOT NULL;
