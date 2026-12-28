-- Up Migration
-- A wide keeps the ball number it will be re-bowled as; extra_no tells several wides on one ball apart.
ALTER TABLE innings_balls ADD COLUMN IF NOT EXISTS extra_no SMALLINT NOT NULL DEFAULT 0 CHECK (extra_no BETWEEN 0 AND 50);
ALTER TABLE innings_balls ADD COLUMN IF NOT EXISTS extra VARCHAR(10);
ALTER TABLE innings_balls DROP CONSTRAINT IF EXISTS innings_balls_extra_check;
ALTER TABLE innings_balls ADD CONSTRAINT innings_balls_extra_check
  CHECK ((extra IS NULL AND extra_no = 0) OR (extra = 'wide' AND extra_no > 0));
ALTER TABLE innings_balls DROP CONSTRAINT IF EXISTS innings_balls_match_id_user_id_seq_key;
ALTER TABLE innings_balls DROP CONSTRAINT IF EXISTS innings_balls_delivery_key;
ALTER TABLE innings_balls ADD CONSTRAINT innings_balls_delivery_key UNIQUE (match_id, user_id, seq, extra_no);

-- How the ball was bowled, when the headset sends it.
ALTER TABLE innings_balls ADD COLUMN IF NOT EXISTS bowler_type VARCHAR(20);
ALTER TABLE innings_balls ADD COLUMN IF NOT EXISTS speed_kph SMALLINT;

-- Down Migration
DELETE FROM innings_balls WHERE extra_no > 0;
ALTER TABLE innings_balls DROP CONSTRAINT IF EXISTS innings_balls_delivery_key;
ALTER TABLE innings_balls ADD CONSTRAINT innings_balls_match_id_user_id_seq_key UNIQUE (match_id, user_id, seq);
ALTER TABLE innings_balls DROP CONSTRAINT IF EXISTS innings_balls_extra_check;
ALTER TABLE innings_balls DROP COLUMN IF EXISTS speed_kph, DROP COLUMN IF EXISTS bowler_type,
  DROP COLUMN IF EXISTS extra, DROP COLUMN IF EXISTS extra_no;
