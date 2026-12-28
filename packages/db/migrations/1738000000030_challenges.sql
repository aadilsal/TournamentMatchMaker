-- Up Migration
-- Friendly one-on-one matches: outside any tournament, never counted in rankings.
ALTER TABLE matches DROP CONSTRAINT IF EXISTS matches_phase_check;
ALTER TABLE matches ADD CONSTRAINT matches_phase_check CHECK (phase IN ('normal', 'knockout', 'draw', 'challenge'));
-- Set on challenges only; tournament matches take both from the tournament and its round.
ALTER TABLE matches ADD COLUMN IF NOT EXISTS overs SMALLINT CHECK (overs BETWEEN 1 AND 20);
ALTER TABLE matches ADD COLUMN IF NOT EXISTS play_by TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  challenger_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  opponent_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  overs SMALLINT NOT NULL DEFAULT 1 CHECK (overs BETWEEN 1 AND 20),
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
  match_id UUID REFERENCES matches(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (challenger_id <> opponent_id)
);
-- One unanswered challenge between two players, whoever sent it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_challenges_one_pending
  ON challenges (LEAST(challenger_id, opponent_id), GREATEST(challenger_id, opponent_id)) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_challenges_challenger ON challenges (challenger_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_challenges_opponent ON challenges (opponent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_matches_challenge_play_by ON matches (play_by) WHERE phase = 'challenge';

-- Down Migration
DROP TABLE IF EXISTS challenges;
DELETE FROM matches WHERE phase = 'challenge';
DROP INDEX IF EXISTS idx_matches_challenge_play_by;
ALTER TABLE matches DROP COLUMN IF EXISTS play_by, DROP COLUMN IF EXISTS overs;
ALTER TABLE matches DROP CONSTRAINT IF EXISTS matches_phase_check;
ALTER TABLE matches ADD CONSTRAINT matches_phase_check CHECK (phase IN ('normal', 'knockout', 'draw'));
