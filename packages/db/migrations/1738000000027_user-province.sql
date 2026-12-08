-- Up Migration
-- Province / state chosen between country and city at sign-up.
ALTER TABLE users ADD COLUMN IF NOT EXISTS province VARCHAR(100);

-- Down Migration
ALTER TABLE users DROP COLUMN IF EXISTS province;
