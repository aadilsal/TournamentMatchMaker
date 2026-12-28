-- Up Migration
-- A tournament may hold several bots, one per bot match, so a player never meets the same name twice.
DROP INDEX IF EXISTS idx_users_bot_tournament;
CREATE INDEX IF NOT EXISTS idx_users_bot_tournament_all
  ON users(bot_tournament_id) WHERE bot_tournament_id IS NOT NULL;

-- Down Migration
-- The one-bot-per-tournament rule cannot be restored while a tournament holds several.
DROP INDEX IF EXISTS idx_users_bot_tournament_all;
CREATE INDEX IF NOT EXISTS idx_users_bot_tournament
  ON users(bot_tournament_id) WHERE bot_tournament_id IS NOT NULL;
