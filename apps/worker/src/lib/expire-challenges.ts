import type { Pool } from 'pg';
import { CHALLENGE_PHASE, INNINGS_HEARTBEAT_TIMEOUT_MS } from '@vr-tournament/shared';

/** Closes challenges nobody answered, or that were not finished in time; an innings in progress is left to finish. */
export async function expireChallenges(pool: Pool): Promise<void> {
  await pool.query(`UPDATE challenges SET status = 'expired', updated_at = NOW() WHERE status = 'pending' AND expires_at <= NOW()`);
  await pool.query(
    `UPDATE matches m SET status = 'expired', active_player_id = NULL, active_player_since = NULL, updated_at = NOW()
     WHERE m.phase = $1 AND m.status IN ('confirmed', 'in_progress') AND m.play_by <= NOW()
       AND NOT EXISTS (
         SELECT 1 FROM innings_attempts a
         WHERE a.match_id = m.id AND a.last_heartbeat_at > NOW() - ($2::bigint * INTERVAL '1 millisecond')
           AND NOT EXISTS (SELECT 1 FROM match_innings mi WHERE mi.match_id = a.match_id AND mi.user_id = a.user_id)
       )`,
    [CHALLENGE_PHASE, INNINGS_HEARTBEAT_TIMEOUT_MS]
  );
}
