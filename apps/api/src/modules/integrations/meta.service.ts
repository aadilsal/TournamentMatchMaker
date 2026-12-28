import type { Pool } from 'pg';
import type {
  MatchResultExtended,
  MetaCurrentMatchResponse,
  MetaMatchResponseData,
  MetaMatchDecision,
  MetaOpenMatchSummary,
  PlayerCard,
  MetaSoloTargetInput,
  MetaSoloTargetState,
  MetaSubmitScoreInput,
  MetaBallsInput,
  LiveBallEvent,
  InningsResume,
} from '@vr-tournament/shared';
import {
  CHALLENGE_PHASE,
  DRAW_PHASE,
  INNINGS_HEARTBEAT_INTERVAL_SECONDS,
  INNINGS_HEARTBEAT_TIMEOUT_MS,
  LATEST_BALL_ORDER_SQL,
  MATCH_RESULT_VISIBILITY_MS,
  NO_SCORE,
  QUEUE_MEMBER,
  ballsPerInnings,
  chaseTargetFor,
  generateBotInnings,
  neededToWin,
  isSlotEnded,
  knockoutRoundLabel,
  legalBallsAfter,
  isSlotStartPast,
  isTurnHoldActive,
  normalizeOvers,
  parseQueuePlayerMeta,
  queuePlayerKey,
  scaleScoreToOvers,
  turnHoldMsForOvers,
} from '@vr-tournament/shared';
import type { RedisClient } from '../../lib/redis.js';
import type { Env } from '../../config/env.js';
import { mapMatch } from '../../lib/mappers.js';
import { notifyChallengeTarget } from '../../lib/challenge-notify.js';
import { buildPlayerCard } from '../../lib/player-card.js';
import { notifyOpponentPlayed } from '../../lib/draw-notify.js';
import { AppError } from '../../lib/response.js';
import { applyMatchOutcome, assertMatchSlotPlayable, type Queryable } from '../../lib/match-outcome.js';
import { requeuePlayer } from '../../lib/requeue-player.js';
import { enqueueCloseRoundNow, enqueuePairNow } from '../../lib/matchmaking-queue.js';
import { emitMatchUpdated } from '../../socket/sync-events.js';
import { emitLive } from '../../socket/emitters.js';
import { toLiveBall } from '../live/live.service.js';
import { syncAchievementsQuietly } from '../../lib/achievements.js';

/** "Semi-final", "Round 2"…; draw matches carry their label, classic ones derive it from the round. */
/** The headset's 4s/6s/wickets, or nulls when they cannot be right (boundaries worth more than the score). */
function battingStats(input: MetaSubmitScoreInput): { fours: number | null; sixes: number | null; wicketsLost: number | null } {
  const fours = input.fours ?? null;
  const sixes = input.sixes ?? null;
  const boundaryRuns = (fours ?? 0) * 4 + (sixes ?? 0) * 6;
  if (boundaryRuns > input.score) {
    console.warn(`[meta] dropped 4s/6s for user ${input.userId}: ${boundaryRuns} boundary runs > score ${input.score}`);
    return { fours: null, sixes: null, wicketsLost: input.wicketsLost ?? null };
  }
  return { fours, sixes, wicketsLost: input.wicketsLost ?? null };
}

function matchRoundLabel(row: Record<string, unknown>): string | null {
  const stored = ((row.result ?? {}) as { roundLabel?: string }).roundLabel;
  if (stored) return stored;
  return row.tournament_id && row.round_number != null ? knockoutRoundLabel(Number(row.round_number)) : null;
}

/** The tie that sent a draw match back to be replayed, shown until either player bats again. */
function drawTieReplay(
  row: Record<string, unknown>,
  userId: string,
  myInnings: number | null,
  opponentInnings: number | null
): MetaMatchDecision | null {
  const tie = ((row.result ?? {}) as { lastTie?: { player1Score: number; player2Score: number; at: string } }).lastTie;
  if ((row.phase !== DRAW_PHASE && row.phase !== CHALLENGE_PHASE) || !tie || myInnings !== null || opponentInnings !== null) return null;
  const isP1 = row.player1_id === userId;
  return {
    matchId: row.id as string,
    winnerId: null,
    opponent: row.opponent_username as string,
    myScore: isP1 ? tie.player1Score : tie.player2Score,
    opponentScore: isP1 ? tie.player2Score : tie.player1Score,
    outcome: 'tie',
    rematchQueued: true,
    decidedAt: tie.at,
  };
}

/** A match against a bot, as `playPendingBotInnings` loads it. */
interface BotMatchRow {
  id: string;
  player1_id: string;
  player2_id: string;
  tournament_id: string | null;
  phase: string | null;
  round_number: number | null;
  time_slot_id: string | null;
  result: MatchResultExtended | null;
  bot_id: string;
  overs: number;
}

const MATCH_SELECT = `
  SELECT m.*,
         u1.username AS p1_username, u1.skill_tier AS p1_skill_tier, u1.has_vr_headset AS p1_has_vr,
         u2.username AS p2_username, u2.skill_tier AS p2_skill_tier, u2.has_vr_headset AS p2_has_vr,
         v.name AS venue_name, v.city AS venue_city, v.address AS venue_address,
         ts.start_time AS slot_start, ts.end_time AS slot_end
  FROM matches m
  JOIN users u1 ON u1.id = m.player1_id
  JOIN users u2 ON u2.id = m.player2_id
  LEFT JOIN venues v ON v.id = m.venue_id
  LEFT JOIN time_slots ts ON ts.id = m.time_slot_id
`;

/**
 * The match row as the Meta client deserialises it.
 *
 * Every field is always present. Their model declares the scores, targets and
 * round number as `int` and the rest as objects, so a null anywhere either
 * fails the parse or lands as a null reference — the sentinels stand in instead:
 * `-1` for a number, `"-1"` for a string, and a filled-in object rather than a
 * missing one.
 */
function toMetaMatchResponse(
  row: Record<string, unknown>,
  viewerId: string
): MetaMatchResponseData {
  const result = (row.result ?? {}) as MatchResultExtended;
  const viewerIsPlayer1 = row.player1_id === viewerId;
  const opponentScore = viewerIsPlayer1 ? result.player2Score : result.player1Score;
  // Strings carry null when there is nothing to report; only numbers use -1,
  // because the client's number fields cannot hold a null.
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
  const str = (v: unknown) => (v == null ? null : String(v));
  const num = (v: unknown) => (v == null ? NO_SCORE : Number(v));

  return {
    id: String(row.id),
    tournamentId: str(row.tournament_id),
    player1Id: String(row.player1_id),
    player2Id: String(row.player2_id),
    venueId: str(row.venue_id),
    timeSlotId: str(row.time_slot_id),
    status: String(row.status),
    result: {
      source: str(result.source),
      winnerId: str(result.winnerId),
      // Runs *this* player needs to win, which is one more than the opponent
      // made — the same meaning `chaseTarget` carries on the poll, so one client
      // model reads both. The stored value is the first batter's own score, and
      // returning that raw made the player who had just batted read their own
      // total as a target they had failed to beat: "you made 28" and "you lost",
      // on a match nobody had finished. `-1` while the opponent has not batted.
      chaseTarget:
        opponentScore == null ? NO_SCORE : chaseTargetFor(opponentScore),
      player1Score: num(result.player1Score),
      player2Score: num(result.player2Score),
      chasePlayerId: str(result.chasePlayerId),
      player1Target: num(result.player1Target),
      player2Target: num(result.player2Target),
      outcome: str(result.outcome),
    },
    scheduledAt: iso(row.scheduled_at),
    roundNumber: num(row.round_number),
    phase: str(row.phase),
    bracketSlot: str(row.bracket_slot),
    rematchOfMatchId: str(row.rematch_of_match_id),
    createdAt: iso(row.created_at) ?? '',
    updatedAt: iso(row.updated_at) ?? '',
    player1: {
      id: String(row.player1_id),
      username: str(row.p1_username) ?? '',
      skillTier: row.p1_skill_tier == null ? NO_SCORE : Number(row.p1_skill_tier),
      hasVrHeadset: row.p1_has_vr === true,
    },
    player2: {
      id: String(row.player2_id),
      username: str(row.p2_username) ?? '',
      skillTier: row.p2_skill_tier == null ? NO_SCORE : Number(row.p2_skill_tier),
      hasVrHeadset: row.p2_has_vr === true,
    },
    slot: {
      id: str(row.time_slot_id),
      startTime: iso(row.slot_start),
      endTime: iso(row.slot_end),
    },
  };
}

export class MetaIntegrationService {
  constructor(
    private pool: Pool,
    private redis: RedisClient,
    private env?: Env
  ) {}

  /**
   * Make a bot opponent bat, if it is holding a match and has not yet.
   *
   * The worker creates the bot match but deliberately leaves the bot's innings
   * unplayed, so that generating it and resolving what it decides both happen
   * here — through `applyMatchOutcome`, the same path a human score takes.
   * Rating, standings, the next round and the notifications are one
   * implementation rather than two that have to be kept in step.
   *
   * `submitScore` calls this straight after a draw score; the poll is the backup.
   *
   * Two shapes arrive here:
   *
   *  - The player already batted this round, so their solo innings is the
   *    target and the bot chases it. Both innings are complete the moment this
   *    runs and the match resolves immediately.
   *  - The player has not batted. The bot bats first and sets the target, which
   *    is why this runs before the poll is answered — the innings and the
   *    number the player is shown are written together, so they can never see a
   *    chase with nothing to chase.
   */
  private async playPendingBotInnings(userId: string, matchId: string | null = null): Promise<void> {
    const pending = await this.pool.query(
      `SELECT m.id, m.player1_id, m.player2_id, m.tournament_id, m.phase,
              m.round_number, m.time_slot_id, m.result,
              bot.id AS bot_id, COALESCE(t.overs, 1) AS overs
       FROM matches m
       JOIN users bot ON bot.id = CASE WHEN m.player1_id = $1 THEN m.player2_id ELSE m.player1_id END
       LEFT JOIN tournaments t ON t.id = m.tournament_id
       WHERE (m.player1_id = $1 OR m.player2_id = $1)
         AND m.status IN ('confirmed', 'in_progress')
         AND bot.is_bot = TRUE
         AND ($2::uuid IS NULL OR m.id = $2::uuid)
       ORDER BY m.created_at ASC`,
      [userId, matchId]
    );
    for (const row of pending.rows) await this.playBotInnings(userId, row as BotMatchRow);
  }

  /** One bot match on this player's poll. */
  private async playBotInnings(userId: string, row: BotMatchRow): Promise<void> {
    // In the draw format the bot always bats second, chasing the human's score.
    if (row.phase === DRAW_PHASE) {
      const batted = await this.pool.query(
        `SELECT 1 FROM match_innings WHERE match_id = $1 AND user_id = $2`,
        [row.id, userId]
      );
      if (!batted.rowCount) return;
    }

    // A closed round must not be revived by a bot innings — `settleOpenMatches`
    // owns a match whose window has passed, and generating a score here would
    // overwrite the abandonment it is about to record.
    try {
      await assertMatchSlotPlayable(this.pool, row.time_slot_id, {
        tournament_id: row.tournament_id,
        round_number: row.round_number,
      });
    } catch {
      return;
    }

    const botId = row.bot_id as string;
    const botIsPlayer1 = row.player1_id === botId;

    // This match's human innings first (the bot chases it), then recent form (for setting a target).
    const humanInnings = await this.pool.query(
      `SELECT mi.score, mi.match_id = $1 AS this_match, COALESCE(t.overs, 1) AS overs
       FROM match_innings mi
       JOIN matches m ON m.id = mi.match_id
       LEFT JOIN tournaments t ON t.id = m.tournament_id
       WHERE mi.user_id = $2 AND mi.source <> 'bot'
       ORDER BY (mi.match_id = $1) DESC, mi.played_at DESC
       LIMIT 6`,
      [row.id, userId]
    );
    const thisMatch = humanInnings.rows.find((r) => r.this_match);
    // Recent form is compared at this match's length: same run rate, this match's overs.
    const score = generateBotInnings({
      opponentScore: thisMatch ? Number(thisMatch.score) : null,
      recentScores: humanInnings.rows
        .filter((r) => !r.this_match)
        .map((r) => scaleScoreToOvers(Number(r.score), Number(r.overs), Number(row.overs))),
      overs: Number(row.overs),
    });

    let resolvable: { p1: number; p2: number; result: MatchResultExtended } | null = null;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // The insert is the claim. Two polls landing together would otherwise
      // both generate an innings, and the second would silently replace the
      // first — changing a target the player may already be batting against.
      //
      // Losing the claim is not a reason to stop. The bot's innings may have
      // been recorded by an earlier poll that then failed to resolve the match
      // — a crash or a dropped connection between the two — and returning here
      // would leave that match stuck in `in_progress` with a complete
      // scoreline, which nothing downstream settles. So fall through and read
      // the innings that are actually on record.
      const claimed = await client.query(
        `INSERT INTO match_innings (match_id, user_id, score, source)
         VALUES ($1, $2, $3, 'bot')
         ON CONFLICT (match_id, user_id) DO NOTHING`,
        [row.id, botId, score]
      );
      const freshlyBatted = (claimed.rowCount ?? 0) > 0;

      const recorded = await client.query(
        `SELECT user_id, score FROM match_innings WHERE match_id = $1`,
        [row.id]
      );
      const scoreByUser = new Map<string, number>(
        recorded.rows.map((r) => [r.user_id as string, r.score as number])
      );
      const botScore = scoreByUser.get(botId) ?? score;
      const opponentScore = scoreByUser.get(userId) ?? null;

      const current = (row.result ?? {}) as MatchResultExtended;
      const updated: MatchResultExtended = {
        ...current,
        player1Score: botIsPlayer1 ? botScore : opponentScore,
        player2Score: botIsPlayer1 ? opponentScore : botScore,
        // Batting first makes the bot the target-setter, and the record of that
        // has to be written now: resolution reads `chasePlayerId` to decide who
        // was defending, and a level score goes to the defender.
        chaseTarget: current.chaseTarget ?? botScore,
        chasePlayerId: current.chasePlayerId ?? userId,
      };

      if (freshlyBatted) {
        await client.query(
          `UPDATE matches SET result = $1, status = 'in_progress', updated_at = NOW() WHERE id = $2`,
          [JSON.stringify(updated), row.id]
        );
      }
      await client.query('COMMIT');

      if (opponentScore != null) {
        resolvable = {
          p1: botIsPlayer1 ? botScore : opponentScore,
          p2: botIsPlayer1 ? opponentScore : botScore,
          result: updated,
        };
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (resolvable) {
      await applyMatchOutcome(
        this.pool,
        this.redis,
        this.env,
        row.id,
        row,
        resolvable.result,
        resolvable.p1,
        resolvable.p2
      );
    }
  }

  /**
   * The player's most recently decided match, if it ended just now.
   *
   * Whoever bats first never sees their own result at submission time — the
   * match was still open, waiting on the opponent — so without this they would
   * only ever see the match vanish. That matters most for a tie: the pair are
   * re-queued immediately, and a player who is not shown the level scoreline
   * first simply finds themselves in a new match with no explanation.
   *
   * Restricted to matches carrying an `outcome`, which is written only when a
   * match is genuinely settled. A match cancelled by a decline has no outcome
   * and is not a result anyone needs to see.
   */
  private async loadLastDecision(userId: string): Promise<MetaMatchDecision | null> {
    const decided = await this.pool.query(
      `SELECT m.id, m.player1_id, m.result, m.updated_at,
              opp.username AS opponent_username
       FROM matches m
       JOIN users opp ON opp.id = CASE WHEN m.player1_id = $1 THEN m.player2_id ELSE m.player1_id END
       WHERE (m.player1_id = $1 OR m.player2_id = $1)
         AND m.status IN ('completed', 'cancelled')
         AND m.result->>'outcome' IS NOT NULL
         AND m.updated_at > NOW() - ($2::bigint * INTERVAL '1 millisecond')
       ORDER BY m.updated_at DESC
       LIMIT 1`,
      [userId, MATCH_RESULT_VISIBILITY_MS]
    );

    const row = decided.rows[0];
    if (!row) return null;

    const result = (row.result ?? {}) as MatchResultExtended;
    const isP1 = row.player1_id === userId;
    const tied = result.outcome === 'rematch';

    return {
      matchId: row.id,
      // A tie has no winner, so the sentinel rather than a null.
      winnerId: (result.winnerId as string | null) ?? null,
      opponent: row.opponent_username,
      myScore: (isP1 ? result.player1Score : result.player2Score) ?? NO_SCORE,
      opponentScore: (isP1 ? result.player2Score : result.player1Score) ?? NO_SCORE,
      outcome: tied ? 'tie' : result.winnerId === userId ? 'win' : 'loss',
      rematchQueued: tied,
      decidedAt: (row.updated_at as Date).toISOString(),
    };
  }

  /**
   * Started innings that stopped sending heartbeats give up the turn, so the opponent is never blocked.
   * With no ball bowled the attempt is forgotten; otherwise it stays, to be resumed from the last ball.
   */
  private async pauseStaleInnings(matchIds: string[]): Promise<void> {
    if (matchIds.length === 0) return;
    const stale = `last_heartbeat_at < NOW() - ($2::bigint * INTERVAL '1 millisecond')`;
    const params = [matchIds, INNINGS_HEARTBEAT_TIMEOUT_MS];
    await this.pool.query(
      `UPDATE matches m SET active_player_id = NULL, active_player_since = NULL
       FROM innings_attempts a
       WHERE a.match_id = ANY($1) AND a.${stale}
         AND m.id = a.match_id AND m.active_player_id = a.user_id`,
      params
    );
    await this.pool.query(
      `DELETE FROM innings_attempts a
       WHERE a.match_id = ANY($1) AND a.${stale}
         AND NOT EXISTS (SELECT 1 FROM innings_balls b WHERE b.match_id = a.match_id AND b.user_id = a.user_id)
         AND NOT EXISTS (SELECT 1 FROM match_innings mi WHERE mi.match_id = a.match_id AND mi.user_id = a.user_id)`,
      params
    );
  }

  /** Where this player's unfinished innings stands; null when no ball has been bowled. */
  private async resumePoint(db: Queryable, matchId: string, userId: string): Promise<InningsResume | null> {
    const last = (
      await db.query(
        `SELECT seq, extra_no, total_runs, wickets_lost FROM innings_balls
         WHERE match_id = $1 AND user_id = $2 ORDER BY ${LATEST_BALL_ORDER_SQL} LIMIT 1`,
        [matchId, userId]
      )
    ).rows[0];
    if (!last) return null;
    const legalBalls = legalBallsAfter(Number(last.seq), Number(last.extra_no));
    return { nextBall: legalBalls + 1, legalBalls, totalRuns: Number(last.total_runs), wicketsLost: Number(last.wickets_lost) };
  }

  /** The batter pressed Play: claims the turn (when batting first), or carries on an innings from its last ball. */
  async startInnings(matchId: string, userId: string, canResume = false) {
    await this.pauseStaleInnings([matchId]);
    const client = await this.pool.connect();
    let startedAt: Date;
    let chaseTarget = NO_SCORE;
    let overs = 1;
    let players: string[] = [];
    let resume: InningsResume | null = null;
    let tournamentId: string | null = null;
    try {
      await client.query('BEGIN');
      const m = (await client.query(`SELECT * FROM matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!m) throw new AppError('NOT_FOUND', 'Match not found', 404);
      if (m.player1_id !== userId && m.player2_id !== userId) {
        throw new AppError('FORBIDDEN', 'User is not a participant in this match', 403);
      }
      if (!['confirmed', 'in_progress'].includes(m.status as string)) {
        throw new AppError('CONFLICT', 'Match is not currently playable', 409);
      }
      players = [m.player1_id, m.player2_id];
      tournamentId = m.tournament_id ?? null;
      await assertMatchSlotPlayable(client, m.time_slot_id, { tournament_id: m.tournament_id, round_number: m.round_number });
      if (m.overs != null) {
        overs = normalizeOvers(m.overs);
      } else if (m.tournament_id) {
        overs = normalizeOvers((await client.query(`SELECT overs FROM tournaments WHERE id = $1`, [m.tournament_id])).rows[0]?.overs);
      }

      const opponentId = m.player1_id === userId ? m.player2_id : m.player1_id;
      const innings = await client.query(`SELECT user_id, score FROM match_innings WHERE match_id = $1`, [matchId]);
      if (innings.rows.some((r) => r.user_id === userId)) {
        throw new AppError('CONFLICT', 'You have already played your innings in this match', 409);
      }
      const attempts = await client.query(
        `SELECT user_id, last_heartbeat_at > NOW() - ($2::bigint * INTERVAL '1 millisecond') AS fresh
         FROM innings_attempts WHERE match_id = $1`,
        [matchId, INNINGS_HEARTBEAT_TIMEOUT_MS]
      );
      // Before the first ball, pressing Play again is harmless; after it, only a resume may carry on.
      resume = await this.resumePoint(client, matchId, userId);
      if (resume && !canResume) {
        throw new AppError('INNINGS_ALREADY_STARTED', 'Your innings has already started — resume it from the last ball', 409);
      }

      const theirs = innings.rows.find((r) => r.user_id === opponentId);
      if (theirs) {
        chaseTarget = chaseTargetFor(Number(theirs.score));
      } else {
        const opponentBatting = attempts.rows.some((r) => r.user_id === opponentId && r.fresh);
        const legacyHold =
          m.active_player_id === opponentId &&
          isTurnHoldActive(m.active_player_id, m.active_player_since, Date.now(), turnHoldMsForOvers(overs));
        if (opponentBatting || legacyHold) {
          throw new AppError('CONFLICT', 'Your opponent is playing this match right now — wait for their score, then chase it', 409);
        }
        await client.query(
          `UPDATE matches SET active_player_id = $1, active_player_since = NOW(), updated_at = NOW() WHERE id = $2`,
          [userId, matchId]
        );
      }

      startedAt = (
        await client.query(
          `INSERT INTO innings_attempts (match_id, user_id) VALUES ($1, $2)
           ON CONFLICT (match_id, user_id) DO UPDATE SET last_heartbeat_at = NOW()
           RETURNING started_at`,
          [matchId, userId]
        )
      ).rows[0].started_at as Date;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // The other player's dashboard switches to "batting now" straight away.
    emitMatchUpdated(players, { matchId, status: 'in_progress', tournamentId });
    emitLive([`match:${matchId}`, tournamentId ? `tournament:${tournamentId}` : ''], 'live:innings', {
      matchId,
      tournamentId,
      batterId: userId,
      state: 'batting',
    });

    return {
      matchId,
      startedAt: startedAt.toISOString(),
      amChasing: chaseTarget !== NO_SCORE,
      chaseTarget,
      overs,
      ballsPerInnings: ballsPerInnings(overs),
      resume,
      heartbeatIntervalSeconds: INNINGS_HEARTBEAT_INTERVAL_SECONDS,
      abandonAfterSeconds: INNINGS_HEARTBEAT_TIMEOUT_MS / 1000,
    };
  }

  /** Keeps a started innings alive; three minutes without one and it is paused. */
  async heartbeat(matchId: string, userId: string) {
    await this.pauseStaleInnings([matchId]);
    const takenOver = await this.pool.query(
      `SELECT 1 FROM innings_attempts mine
       JOIN innings_attempts theirs ON theirs.match_id = mine.match_id AND theirs.user_id <> mine.user_id
       WHERE mine.match_id = $1 AND mine.user_id = $2
         AND theirs.last_heartbeat_at > NOW() - ($3::bigint * INTERVAL '1 millisecond')
         AND NOT EXISTS (SELECT 1 FROM match_innings mi WHERE mi.match_id = mine.match_id)`,
      [matchId, userId, INNINGS_HEARTBEAT_TIMEOUT_MS]
    );
    if (takenOver.rowCount) {
      throw new AppError('INNINGS_PAUSED', 'You were away, so your opponent is batting now — resume your innings when they finish', 409);
    }
    const alive = await this.pool.query(
      `UPDATE innings_attempts a SET last_heartbeat_at = NOW()
       WHERE a.match_id = $1 AND a.user_id = $2
         AND NOT EXISTS (SELECT 1 FROM match_innings mi WHERE mi.match_id = a.match_id AND mi.user_id = a.user_id)
       RETURNING a.last_heartbeat_at`,
      [matchId, userId]
    );
    if (!alive.rows[0]) {
      const recorded = await this.pool.query(
        `SELECT source FROM match_innings WHERE match_id = $1 AND user_id = $2`,
        [matchId, userId]
      );
      if (recorded.rows[0]?.source === 'abandoned') {
        throw new AppError('INNINGS_ABANDONED', 'The round closed before this innings finished — the runs made so far were counted', 409);
      }
      if (recorded.rows[0]) throw new AppError('CONFLICT', 'Your innings is already recorded', 409);
      throw new AppError('INNINGS_NOT_STARTED', 'Start the innings first', 409);
    }
    // Keeps the turn hold fresh too, so a long innings never loses its turn.
    await this.pool.query(
      `UPDATE matches SET active_player_since = NOW() WHERE id = $1 AND active_player_id = $2`,
      [matchId, userId]
    );
    const last = alive.rows[0].last_heartbeat_at as Date;
    return { ok: true, abandonsAt: new Date(last.getTime() + INNINGS_HEARTBEAT_TIMEOUT_MS).toISOString() };
  }

  /** Balls from the headset while batting: stored once each, pushed to fans, and counted as a heartbeat. */
  async recordBalls(matchId: string, input: MetaBallsInput) {
    const { userId } = input;
    const beat = await this.heartbeat(matchId, userId);
    const m = (
      await this.pool.query(
        `SELECT m.player1_id, m.player2_id, m.tournament_id, COALESCE(m.overs, t.overs) AS overs, u.username
         FROM matches m LEFT JOIN tournaments t ON t.id = m.tournament_id JOIN users u ON u.id = $2
         WHERE m.id = $1`,
        [matchId, userId]
      )
    ).rows[0];
    const perInnings = ballsPerInnings(normalizeOvers(m?.overs));
    const balls = input.balls.map((b) => ({ ...b, extraNo: b.extraNo ?? 0 }));
    balls.sort((a, b) => a.seq - b.seq || (a.extraNo || Infinity) - (b.extraNo || Infinity));
    if (balls.some((b) => b.seq > perInnings)) {
      throw new AppError('VALIDATION_ERROR', `This match has ${perInnings} balls per innings`, 400);
    }

    const inserted = await this.pool.query(
      `INSERT INTO innings_balls (match_id, user_id, seq, runs, is_wicket, total_runs, wickets_lost, extra_no, extra, bowler_type, speed_kph)
       SELECT $1, $2, b.seq, b.runs, b.wicket, b.total_runs, b.wickets_lost, b.extra_no, b.extra, b.bowler_type, b.speed_kph
       FROM unnest($3::smallint[], $4::smallint[], $5::boolean[], $6::smallint[], $7::smallint[], $8::smallint[], $9::text[], $10::text[], $11::smallint[])
            AS b(seq, runs, wicket, total_runs, wickets_lost, extra_no, extra, bowler_type, speed_kph)
       ON CONFLICT (match_id, user_id, seq, extra_no) DO NOTHING
       RETURNING seq, runs, is_wicket, total_runs, wickets_lost, extra_no, extra, bowler_type, speed_kph, created_at`,
      [
        matchId,
        userId,
        balls.map((b) => b.seq),
        balls.map((b) => b.runs),
        balls.map((b) => b.wicket ?? false),
        balls.map((b) => b.totalRuns),
        balls.map((b) => b.wicketsLost),
        balls.map((b) => b.extraNo),
        balls.map((b) => b.extra ?? null),
        balls.map((b) => b.bowlerType ?? null),
        balls.map((b) => b.speedKph ?? null),
      ]
    );

    const opponentId = m.player1_id === userId ? m.player2_id : m.player1_id;
    const theirs = (await this.pool.query(`SELECT score FROM match_innings WHERE match_id = $1 AND user_id = $2`, [matchId, opponentId])).rows[0];
    const target = theirs ? chaseTargetFor(Number(theirs.score)) : null;
    const now = await this.resumePoint(this.pool, matchId, userId);

    const rooms = [`match:${matchId}`, m.tournament_id ? `tournament:${m.tournament_id}` : ''];
    for (const r of inserted.rows.map(toLiveBall).sort((a, b) => a.seq - b.seq || (a.extraNo || Infinity) - (b.extraNo || Infinity))) {
      const event: LiveBallEvent = {
        matchId,
        tournamentId: m.tournament_id ?? null,
        batterId: userId,
        batter: m.username as string,
        ball: r,
        needed: neededToWin(target, r.totalRuns, legalBallsAfter(r.seq, r.extraNo), perInnings),
      };
      emitLive(rooms, 'live:ball', event);
    }

    const accepted = inserted.rowCount ?? 0;
    return {
      accepted,
      duplicates: balls.length - accepted,
      legalBalls: now?.legalBalls ?? 0,
      totalRuns: now?.totalRuns ?? 0,
      wicketsLost: now?.wicketsLost ?? 0,
      needed: neededToWin(target, now?.totalRuns ?? 0, now?.legalBalls ?? 0, perInnings),
      abandonsAt: beat.abandonsAt,
    };
  }

  /** Personalised card for the headset: profile, record and standing in each tournament. No private data. */
  async getPlayerCard(userId: string, timeZone?: string): Promise<PlayerCard> {
    return buildPlayerCard(this.pool, userId, timeZone);
  }

  /** Tournaments the headset's Tournament button can lead into: open or running. */
  async listLiveTournaments() {
    // Same window rule as TournamentsService.assertRegistrationWindowOpen.
    const result = await this.pool.query(
      `SELECT t.id, t.name, t.status, t.start_date, t.end_date, t.overs, t.max_players, t.play_format,
              t.current_round_number, t.round_duration_minutes,
              tr.ends_at AS round_closes_at,
              (SELECT COUNT(*)::int FROM tournament_registrations r JOIN users u ON u.id = r.user_id
                WHERE r.tournament_id = t.id AND NOT u.is_bot) AS player_count,
              (t.status = 'open'
                AND (t.registration_opens_at IS NULL OR t.registration_opens_at <= NOW())
                AND (t.registration_closes_at IS NULL OR t.registration_closes_at > NOW())) AS registration_open
       FROM tournaments t
       LEFT JOIN tournament_rounds tr
         ON tr.tournament_id = t.id AND tr.round_number = t.current_round_number AND t.status = 'in_progress'
       WHERE t.status IN ('open', 'in_progress')
       ORDER BY (t.status = 'in_progress') DESC, t.start_date ASC
       LIMIT 20`
    );
    const tournaments = result.rows.map((r) => {
      const overs = normalizeOvers(r.overs);
      const live = r.status === 'in_progress';
      return {
        id: r.id as string,
        name: r.name as string,
        status: r.status as 'open' | 'in_progress',
        startDate: (r.start_date as Date).toISOString(),
        endDate: (r.end_date as Date).toISOString(),
        registrationOpen: r.registration_open === true,
        overs,
        ballsPerInnings: ballsPerInnings(overs),
        playerCount: Number(r.player_count ?? 0),
        maxPlayers: (r.max_players as number | null) ?? null,
        roundDurationMinutes: Number(r.round_duration_minutes),
        currentRoundNumber: live ? Number(r.current_round_number ?? 1) : null,
        roundClosesAt: live ? ((r.round_closes_at as Date | null)?.toISOString() ?? null) : null,
      };
    });
    return { hasLiveTournament: tournaments.length > 0, tournaments };
  }

  async getCurrentMatch(
    userId: string,
    tournamentId?: string | null,
    explicitStart = false,
    matchId: string | null = null
  ): Promise<MetaCurrentMatchResponse> {
    // Innings left behind give up the turn before anything is read, so the opponent sees the real state.
    const open = await this.pool.query(
      `SELECT id FROM matches WHERE (player1_id = $1 OR player2_id = $1) AND status IN ('confirmed', 'in_progress')`,
      [userId]
    );
    await this.pauseStaleInnings(open.rows.map((r) => r.id as string));

    // Before anything is read: a bot opponent bats on the player's first poll,
    // so the answer below already reflects its innings — either as the target
    // to chase, or as a match that has just been decided.
    await this.playPendingBotInnings(userId);

    // `pending_confirmation` is not playable so it is never surfaced as `match`,
    // but it still blocks a solo innings — submitSoloTarget rejects on it. Pull it
    // here too so `canSubmitSoloTarget` can never promise something /solo-target
    // would 409 on.
    // A player can be in several tournaments: list every open match, soonest deadline first.
    const activeMatch = await this.pool.query(
      `SELECT m.id, m.tournament_id, m.player1_id, m.player2_id, m.status, m.result, m.phase, m.round_number,
              m.active_player_id, m.active_player_since,
              m.venue_id, m.time_slot_id,
              opp.username AS opponent_username,
              v.name AS venue_name,
              t.name AS tournament_name, COALESCE(m.overs, t.overs, 1) AS overs, m.play_by,
              ts.start_time AS slot_start, ts.end_time AS slot_end,
              tr.starts_at AS round_starts, tr.ends_at AS round_ends
       FROM matches m
       JOIN users opp ON opp.id = CASE WHEN m.player1_id = $1 THEN m.player2_id ELSE m.player1_id END
       LEFT JOIN venues v ON v.id = m.venue_id
       LEFT JOIN time_slots ts ON ts.id = m.time_slot_id
       LEFT JOIN tournaments t ON t.id = m.tournament_id
       LEFT JOIN tournament_rounds tr ON tr.tournament_id = m.tournament_id AND tr.round_number = m.round_number
       WHERE (m.player1_id = $1 OR m.player2_id = $1)
         AND m.status IN ('pending_confirmation', 'confirmed', 'in_progress')
         AND ($2::uuid IS NULL OR m.tournament_id = $2::uuid)
         AND ($3::uuid IS NULL OR m.id = $3::uuid)
       -- A challenge never goes ahead of a tournament match.
       ORDER BY (m.status <> 'pending_confirmation') DESC,
                (m.phase IS NOT DISTINCT FROM 'challenge') ASC,
                COALESCE(ts.end_time, tr.ends_at, m.play_by) ASC NULLS LAST,
                m.created_at DESC`,
      [userId, tournamentId ?? null, matchId]
    );

    const playable = activeMatch.rows.filter((r) => r.status !== 'pending_confirmation');
    const batted = playable.length
      ? await this.pool.query(`SELECT match_id FROM match_innings WHERE user_id = $1 AND match_id = ANY($2)`, [
          userId,
          playable.map((r) => r.id),
        ])
      : { rows: [] as Array<{ match_id: string }> };
    const battedIn = new Set<string>(batted.rows.map((r) => r.match_id as string));
    const matches: MetaOpenMatchSummary[] = playable.map((r) => ({
      id: r.id as string,
      tournamentId: (r.tournament_id as string | null) ?? null,
      tournamentName: (r.tournament_name as string | null) ?? null,
      roundLabel: matchRoundLabel(r),
      overs: normalizeOvers(r.overs),
      ballsPerInnings: ballsPerInnings(r.overs),
      opponent: r.opponent_username as string,
      isChallenge: r.phase === CHALLENGE_PHASE,
      state: battedIn.has(r.id as string) ? 'waiting_for_opponent' : 'your_turn',
      deadline: ((r.slot_end ?? r.round_ends ?? r.play_by) as Date | null)?.toISOString() ?? null,
    }));

    let row = activeMatch.rows[0];
    // Queued for a classic tournament: a challenge must not hide the queue unless it was asked for.
    if (row?.phase === CHALLENGE_PHASE && !matchId && (await this.redis.sismember(QUEUE_MEMBER, userId))) row = undefined;
    if (row && row.status !== 'pending_confirmation') {
      const opponentId = row.player1_id === userId ? row.player2_id : row.player1_id;

      // The innings table is the arbiter of who has batted, not the scoreline.
      // `matches.result` can be missing a half that was genuinely played — that
      // is exactly the hole that let a player bat twice — while a row here is
      // written under a primary key that makes a second innings impossible.
      const innings = await this.pool.query(
        `SELECT user_id, score FROM match_innings WHERE match_id = $1`,
        [row.id]
      );
      const scoreByUser = new Map<string, number>(
        innings.rows.map((r) => [r.user_id as string, r.score as number])
      );
      const myInnings = scoreByUser.get(userId) ?? null;
      const opponentInnings = scoreByUser.get(opponentId) ?? null;

      // Runs needed to *win*, which is one more than the opponent made. `-1`
      // stands for "no target yet" and can never be mistaken for a real
      // innings: an opponent out for a duck sets a target of 1.
      const chaseTarget =
        opponentInnings === null ? NO_SCORE : chaseTargetFor(opponentInnings);

      const attemptRows = await this.pool.query(
        `SELECT user_id, started_at, last_heartbeat_at,
                last_heartbeat_at > NOW() - ($2::bigint * INTERVAL '1 millisecond') AS fresh
         FROM innings_attempts WHERE match_id = $1`,
        [row.id, INNINGS_HEARTBEAT_TIMEOUT_MS]
      );
      const myAttempt = myInnings === null ? attemptRows.rows.find((r) => r.user_id === userId) : undefined;
      const oppAttempt = opponentInnings === null ? attemptRows.rows.find((r) => r.user_id === opponentId) : undefined;

      let amSettingTarget = false;
      let amChasing = false;
      let waitingForOpponent = false;

      if (myInnings !== null) {
        // Already batted. There is nothing left for this player to do in this
        // match — no second innings, whatever the result turns out to be. Every
        // flag off and `waitingForOpponent` on tells the headset to show the
        // scoreline and keep polling.
        //
        // Note what is deliberately absent: no outcome is reported here. The
        // match is not decided until the opponent bats, so there is nothing to
        // announce yet — not a win, not a loss, and above all not a tie. The
        // result reaches this player through `lastResult` once it exists, which
        // is what keeps a rematch prompt from appearing mid-match.
        waitingForOpponent = true;
      } else if (opponentInnings !== null) {
        // The opponent's innings is on the board, so there is no contention
        // left to resolve — this player chases a real number.
        amChasing = true;
      } else if (oppAttempt?.fresh) {
        // The opponent pressed Play and is still sending heartbeats.
        waitingForOpponent = true;
      } else if (myAttempt || explicitStart) {
        // Headsets that call /start claim the turn there, never by polling.
        const legacyHeld =
          !myAttempt &&
          row.active_player_id === opponentId &&
          isTurnHoldActive(row.active_player_id, row.active_player_since, Date.now(), turnHoldMsForOvers(normalizeOvers(row.overs)));
        if (legacyHeld) waitingForOpponent = true;
        else amSettingTarget = true;
      } else {
        // Neither has batted, and both may be standing in front of the match
        // right now. Exactly one of them may bat; the other waits and then
        // chases what the first one sets.
        const claimed = await this.claimTurn(row.id, userId, normalizeOvers(row.overs));
        if (claimed) {
          amSettingTarget = true;
        } else {
          waitingForOpponent = true;
        }
      }

      return {
        inQueue: false,
        tournamentId: row.tournament_id ?? null,
        canSubmitSoloTarget: false,
        // Surfaced on the existing state field as well as the flag below, so a
        // client that switches on one string has the case covered without
        // reading the match object.
        soloTargetState: waitingForOpponent ? 'waiting_for_opponent' : 'in_match',
        match: {
          id: row.id,
          status: row.status as string,
          tournamentName: (row.tournament_name as string | null) ?? null,
          roundLabel: matchRoundLabel(row),
          overs: normalizeOvers(row.overs),
          ballsPerInnings: ballsPerInnings(row.overs),
          opponent: row.opponent_username,
          // A headset owner plays from home, so they hold a slot but no venue.
          // Both flows carry the same fields either way; the ones that do not
          // apply are null. Only numbers use the -1 sentinel.
          venueId: row.venue_id ?? null,
          venue: row.venue_name ?? null,
          timeSlotId: row.time_slot_id ?? null,
          // Draw matches have no slot: the round is the play window.
          startTime: (row.slot_start ?? (row.phase === DRAW_PHASE ? row.round_starts : null))?.toISOString() ?? null,
          endTime: (row.slot_end ?? (row.phase === DRAW_PHASE ? row.round_ends : row.play_by))?.toISOString() ?? null,
          chaseTarget,
          amChasing,
          amSettingTarget,
          myScore: myInnings ?? NO_SCORE,
          opponentScore: opponentInnings ?? NO_SCORE,
          waitingForOpponent,
          myInningsStartedAt: myAttempt ? (myAttempt.started_at as Date).toISOString() : null,
          opponentBattingSince: oppAttempt?.fresh ? (oppAttempt.started_at as Date).toISOString() : null,
          turnFreesAt: oppAttempt?.fresh
            ? new Date((oppAttempt.last_heartbeat_at as Date).getTime() + INNINGS_HEARTBEAT_TIMEOUT_MS).toISOString()
            : null,
          resume: myAttempt ? await this.resumePoint(this.pool, row.id, userId) : null,
        },
        // Only a draw match replayed after a tie has a decision to report while still open.
        lastResult: drawTieReplay(row, userId, myInnings, opponentInnings),
        matches,
      };
    }

    // No playable match — report queue state and whether a solo innings may be played now.
    const inQueue = await this.redis.sismember(QUEUE_MEMBER, userId);
    if (!inQueue) {
      return {
        inQueue: false,
        tournamentId: null,
        canSubmitSoloTarget: false,
        soloTargetState: 'not_queued',
        match: null,
        lastResult: await this.loadLastDecision(userId),
        matches,
      };
    }

    const queueMeta = parseQueuePlayerMeta(await this.redis.hgetall(queuePlayerKey(userId)));
    const soloTargetState = await this.resolveSoloTargetState(userId, queueMeta, !!row);

    return {
      inQueue: true,
      tournamentId: queueMeta?.tournamentId ?? null,
      canSubmitSoloTarget: soloTargetState === 'available',
      soloTargetState,
      match: null,
      // Carries the just-finished match, including a tie that put this player
      // straight back in the queue — which is exactly the state they are in
      // here, and would otherwise be unexplained.
      lastResult: await this.loadLastDecision(userId),
      matches,
    };
  }

  /**
   * Take the match's turn for this player, if it is free.
   *
   * The whole decision is one conditional UPDATE because two headsets polling
   * in the same instant is the case this exists to settle: read-then-write
   * would let both observe a free match and both start batting, which is the
   * behaviour being fixed. Postgres picks exactly one winner here.
   *
   * The hold is claimable when nobody holds it, when this player already holds
   * it (a re-poll must not lose their own turn), or when the current hold has
   * gone stale — `MATCH_TURN_HOLD_MS` since it was granted, so a player who
   * claims the match and walks away cannot lock their opponent out for the rest
   * of the round.
   *
   * `active_player_since` is deliberately not refreshed for a player who
   * already holds the turn: the expiry runs from the grant, so a client left
   * polling on a shelf cannot renew it forever.
   */
  private async claimTurn(matchId: string, userId: string, overs: number): Promise<boolean> {
    const claimed = await this.pool.query(
      `UPDATE matches
       SET active_player_id = $1,
           active_player_since = CASE WHEN active_player_id = $1 THEN active_player_since ELSE NOW() END,
           updated_at = NOW()
       WHERE id = $2
         AND (
           active_player_id IS NULL
           OR active_player_id = $1
           OR active_player_since IS NULL
           OR active_player_since < NOW() - ($3::bigint * INTERVAL '1 millisecond')
         )
       RETURNING active_player_id`,
      [userId, matchId, turnHoldMsForOvers(overs)]
    );
    return (claimed.rowCount ?? 0) > 0;
  }

  /**
   * Every branch here mirrors one rejection in `submitSoloTarget`, so the two
   * cannot drift into disagreeing about whether an innings is playable — the
   * documented promise is that `POST /solo-target` never fails a precondition
   * the poll said was met.
   */
  private async resolveSoloTargetState(
    userId: string,
    queueMeta: ReturnType<typeof parseQueuePlayerMeta>,
    holdsMatch: boolean
  ): Promise<MetaSoloTargetState> {
    // Only a pending_confirmation match reaches here — not playable, so it is
    // never surfaced as `match`, but it still blocks an innings.
    if (holdsMatch) return 'in_match';
    if (!queueMeta?.tournamentId) return 'not_participant';

    const round = await this.pool.query(
      `SELECT tp.status, tp.solo_target, tr.ends_at
       FROM tournament_participants tp
       JOIN tournament_rounds tr ON tr.tournament_id = tp.tournament_id AND tr.round_number = tp.round_number
       WHERE tp.tournament_id = $1 AND tp.user_id = $2 AND tr.status = 'active'`,
      [queueMeta.tournamentId, userId]
    );
    const r = round.rows[0];

    // The state of the round is settled before anything about the player,
    // because a player who has already batted is precisely who sits waiting at
    // a boundary — and asking about their innings first would answer
    // `already_played` and return without ever noticing the round had run out.
    // The close would then never be requested by the people most likely to be
    // watching for it.
    //
    // No open round means either that none has been opened for them yet or —
    // far more often — that the one they were in has just ended and has not
    // been swept up. Until that close happens they can neither bat nor be
    // paired, so ask for it now rather than wait for the sweep.
    if (!r) {
      await this.requestRoundClose(queueMeta.tournamentId);
      return 'round_closed';
    }
    if (new Date(r.ends_at).getTime() <= Date.now()) {
      await this.requestRoundClose(queueMeta.tournamentId);
      return 'round_closed';
    }
    if (!['active', 'advanced'].includes(r.status)) return 'not_participant';
    // The participant row is the arbiter, not the queue hash: `submitSoloTarget`
    // enforces this against the row, and consulting a second copy is what let
    // the two drift apart in the first place.
    if (r.solo_target != null) return 'already_played';
    return 'available';
  }

  /** Best effort: a poll must still answer if the queue cannot be reached. */
  private async requestRoundClose(tournamentId: string) {
    if (!this.env) return;
    // Logged rather than swallowed: losing the nudge is survivable — the sweep
    // still closes the round — but it is the difference between a changeover
    // taking a second and taking fifteen, and a silent catch here is what hid
    // the id being rejected outright.
    await enqueueCloseRoundNow(this.env, tournamentId).catch((err) => {
      console.error('close-round-now enqueue failed:', err);
    });
  }

  async submitScore(matchId: string, input: MetaSubmitScoreInput) {
    const { userId, score } = input;
    const stats = battingStats(input);

    // Claim this player's half of the scoreline under a row lock. Two headsets
    // finishing at the same instant used to read the same empty result and both
    // write it, so one score was silently dropped and the match never resolved.
    // Serialising the read-modify-write means the second writer sees the first
    // one's score: it either 409s as a duplicate or completes the pair.
    const client = await this.pool.connect();
    let match: Record<string, unknown> & {
      player1_id: string;
      player2_id: string;
      tournament_id: string | null;
      phase: string | null;
      round_number: number | null;
      time_slot_id: string | null;
    };
    let current: Record<string, unknown>;
    let updated: Record<string, unknown> & { player1Score: number | null; player2Score: number | null };
    let isPlayer1: boolean;
    // Whether this submission completed the match. True only when the opponent
    // already had an innings on record, so the pair is genuinely finished.
    let bothInningsIn = false;

    try {
      await client.query('BEGIN');

      const matchResult = await client.query(`SELECT * FROM matches WHERE id = $1 FOR UPDATE`, [
        matchId,
      ]);
      match = matchResult.rows[0];
      if (!match) throw new AppError('NOT_FOUND', 'Match not found', 404);
      if (match.player1_id !== userId && match.player2_id !== userId) {
        throw new AppError('FORBIDDEN', 'User is not a participant in this match', 403);
      }
      if (!['confirmed', 'in_progress'].includes(match.status as string)) {
        throw new AppError('CONFLICT', 'Match is not currently playable', 409);
      }

      // Pass the match so a tournament score is judged against its round
      // deadline rather than one player's slot — the two players' windows need
      // not overlap.
      await assertMatchSlotPlayable(client, match.time_slot_id, {
        tournament_id: match.tournament_id,
        round_number: match.round_number,
      });

      isPlayer1 = match.player1_id === userId;
      const opponentId = isPlayer1 ? match.player2_id : match.player1_id;
      current = (match.result ?? {
        player1Score: null,
        player2Score: null,
        winnerId: null,
      }) as Record<string, unknown>;

      // Who has already batted, read from the record that cannot be wrong. The
      // match row is locked above, so this cannot change underneath us.
      const innings = await client.query(
        `SELECT user_id, score, source FROM match_innings WHERE match_id = $1`,
        [matchId]
      );
      const mine = innings.rows.find((r) => r.user_id === userId);
      const theirs = innings.rows.find((r) => r.user_id === opponentId);

      // One innings per player per match. This is the guard that was missing:
      // it used to be inferred from `result`, and any match paired without its
      // chase fields carried no trace that the setter had already played — so
      // they were handed a second innings, this time knowing the score to beat.
      if (mine) {
        throw new AppError(
          'CONFLICT',
          mine.source === 'solo'
            ? 'Your solo target is already recorded as your score for this match — only the chaser submits'
            : 'You have already played your innings in this match',
          409
        );
      }

      // The turn lock. A player may bat when the opponent's innings is already
      // on the board (they are the chaser, and there is nothing to contend
      // with), or when they hold the match. Anyone else is being told to wait,
      // and a score arriving from them is an innings played blind — the exact
      // parallel play this prevents.
      if (!theirs) {
        const holder = match.active_player_id as string | null;
        const heldSince = match.active_player_since as Date | null;
        const oversRow = match.overs != null
          ? { rows: [{ overs: Number(match.overs) }] }
          : match.tournament_id
          ? await client.query(`SELECT overs FROM tournaments WHERE id = $1`, [match.tournament_id])
          : { rows: [] as Array<{ overs: number }> };
        const holdMs = turnHoldMsForOvers(normalizeOvers(oversRow.rows[0]?.overs));
        const opponentBatting = await client.query(
          `SELECT 1 FROM innings_attempts
           WHERE match_id = $1 AND user_id = $2 AND last_heartbeat_at > NOW() - ($3::bigint * INTERVAL '1 millisecond')`,
          [matchId, opponentId, INNINGS_HEARTBEAT_TIMEOUT_MS]
        );
        const holdStands = isTurnHoldActive(holder, heldSince, Date.now(), holdMs) || (opponentBatting.rowCount ?? 0) > 0;
        if (holdStands && holder !== userId) {
          throw new AppError(
            'CONFLICT',
            'Your opponent is playing this match right now — wait for their score, then chase it',
            409
          );
        }
        // Nobody holds it, or the hold lapsed: this submission claims it.
        await client.query(
          `UPDATE matches SET active_player_id = $1, active_player_since = NOW() WHERE id = $2`,
          [userId, matchId]
        );
      }

      await client.query(
        `INSERT INTO match_innings (match_id, user_id, score, source, balls_faced, fours, sixes, wickets_lost)
         VALUES ($1, $2, $3, 'meta', $4, $5, $6, $7)`,
        [matchId, userId, score, input.ballsFaced ?? null, stats.fours, stats.sixes, stats.wicketsLost]
      );

      // Matches paired before the setter's innings was recorded still carry an
      // empty half. Filling it from the opponent's recorded innings means those
      // resolve on this submission too, instead of hanging until the round
      // expires waiting on an innings that was already played.
      const opponentScore = theirs ? (theirs.score as number) : null;
      // The opponent had already batted, so this submission is the second and
      // last one — the match is decided now. Read off the innings table rather
      // than the scoreline: a chase seeds the setter's score half at pairing,
      // so "both halves non-null" can be true while only one innings has
      // actually been played. Resolving on that would declare a tie against a
      // seeded placeholder and re-queue a player mid-innings.
      bothInningsIn = !!theirs;

      updated = {
        ...current,
        player1Score: isPlayer1
          ? score
          : ((current.player1Score as number | null) ?? opponentScore),
        player2Score: isPlayer1
          ? ((current.player2Score as number | null) ?? opponentScore)
          : score,
        // Batting first makes this player the target-setter, and that has to be
        // recorded now rather than inferred later: resolution reads
        // `chasePlayerId` to decide who was defending, and a level score goes to
        // the defender. Without this a plain match carried no chase at all, and
        // a tie fell back on player1 winning — which is only right when player1
        // happens to be the one who batted first. Under the turn lock that is a
        // coin flip, so the tie would have gone to the wrong player half the time.
        chaseTarget: (current.chaseTarget as number | null) ?? score,
        chasePlayerId: (current.chasePlayerId as string | null) ?? opponentId,
        source: 'meta' as const,
      };

      // The turn is released on the way out: whichever player was holding it,
      // their innings is now recorded, and the other player must be free to
      // chase it immediately rather than wait out the hold.
      await client.query(
        `UPDATE matches
         SET result = $1, status = 'in_progress',
             active_player_id = NULL, active_player_since = NULL,
             updated_at = NOW()
         WHERE id = $2`,
        [JSON.stringify(updated), matchId]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    emitLive([`match:${matchId}`, match.tournament_id ? `tournament:${match.tournament_id}` : ''], 'live:innings', {
      matchId,
      tournamentId: match.tournament_id ?? null,
      batterId: userId,
      state: 'done',
    });
    // The final score is official; a different ball-by-ball total is logged for review.
    const lastBall = await this.resumePoint(this.pool, matchId, userId);
    if (lastBall && lastBall.totalRuns !== score) {
      console.warn(`[balls] total mismatch match=${matchId} user=${userId} balls=${lastBall.totalRuns} final=${score}`);
    }

    const p1 = updated.player1Score;
    const p2 = updated.player2Score;

    // Only the request that completed the pair resolves the match. The lock
    // above guarantees exactly one submission observes both innings on record.
    //
    // `bothInningsIn` is the gate, not the scoreline: while the opponent still
    // has an innings to play there is nothing to decide, and in particular no
    // tie to declare. The first submission always returns here.
    if (!bothInningsIn || p1 === null || p2 === null) {
      if (!bothInningsIn && match.phase === DRAW_PHASE && this.env) {
        await notifyOpponentPlayed(this.pool, this.env, matchId, userId, score);
      }
      if (!bothInningsIn && match.phase === CHALLENGE_PHASE && this.env) {
        await notifyChallengeTarget(this.pool, this.env, matchId, userId, score);
      }
      // 4s, 6s and runs from this innings can unlock titles and badges straight away.
      await syncAchievementsQuietly(this.pool, [userId], this.env);
      // First innings in: both dashboards refresh now, not on the next poll.
      emitMatchUpdated([match.player1_id, match.player2_id], { matchId, status: 'in_progress', tournamentId: match.tournament_id });
      // A bot chases now: headsets often close without polling again. The score is saved, so a failure must not fail it.
      if (match.phase === DRAW_PHASE) {
        await this.playPendingBotInnings(userId, matchId).catch((err) => console.error(`Bot innings failed for match ${matchId}:`, err));
      }
      const full = await this.pool.query(`${MATCH_SELECT} WHERE m.id = $1`, [matchId]);
      return toMetaMatchResponse(full.rows[0], userId);
    }

    await applyMatchOutcome(
      this.pool,
      this.redis,
      this.env,
      matchId,
      match,
      {
        ...updated,
        winnerId: null,
        player1Target: (current.player1Target as number | null) ?? null,
        player2Target: (current.player2Target as number | null) ?? null,
        // chaseTarget / chasePlayerId come from `updated`, not `current`.
        // Re-reading `current` here would drop the chase this submission just
        // established when it was the first innings of a plain match, and the
        // tie would fall back on player1 rather than whoever was defending.
      },
      p1,
      p2
    );

    const full = await this.pool.query(`${MATCH_SELECT} WHERE m.id = $1`, [matchId]);
    return toMetaMatchResponse(full.rows[0], userId);
  }

  async submitSoloTarget(input: MetaSoloTargetInput) {
    const { userId, tournamentId, target } = input;

    const inQueue = await this.redis.sismember(QUEUE_MEMBER, userId);
    if (!inQueue) {
      throw new AppError('CONFLICT', 'Player must be in queue to submit a solo target', 409);
    }

    const activeMatch = await this.pool.query(
      `SELECT id FROM matches
       WHERE (player1_id = $1 OR player2_id = $1)
         AND status IN ('pending_confirmation', 'confirmed', 'in_progress')
         AND phase IS DISTINCT FROM 'challenge'
       LIMIT 1`,
      [userId]
    );
    if (activeMatch.rows[0]) {
      throw new AppError('CONFLICT', 'Cannot submit solo target while in an active match', 409);
    }

    const participant = await this.pool.query(
      `SELECT tp.*, tr.ends_at AS round_ends
       FROM tournament_participants tp
       JOIN tournament_rounds tr ON tr.tournament_id = tp.tournament_id AND tr.round_number = tp.round_number
       WHERE tp.tournament_id = $1 AND tp.user_id = $2 AND tr.status = 'active'`,
      [tournamentId, userId]
    );
    const p = participant.rows[0];
    if (!p) throw new AppError('FORBIDDEN', 'Not an active tournament participant', 403);
    if (!['active', 'advanced'].includes(p.status)) {
      throw new AppError('FORBIDDEN', 'Participant is not active in this round', 403);
    }
    if (new Date(p.round_ends).getTime() <= Date.now()) {
      throw new AppError('CONFLICT', 'Round has ended', 409);
    }
    // One innings per round. A headset retrying after a network timeout used to
    // overwrite the stored target, which silently changes who sets the chase.
    if (p.solo_target !== null && p.solo_target !== undefined) {
      throw new AppError('CONFLICT', 'Solo target already submitted for this round', 409);
    }

    const reg = await this.pool.query(
      `SELECT b.id AS booking_id, ts.start_time, ts.end_time
       FROM tournament_registrations tr
       LEFT JOIN bookings b ON b.id = tr.booking_id AND b.status = 'confirmed'
       LEFT JOIN time_slots ts ON ts.id = b.time_slot_id
       WHERE tr.tournament_id = $1 AND tr.user_id = $2`,
      [tournamentId, userId]
    );
    const booking = reg.rows[0];
    if (booking?.end_time && isSlotEnded(booking.end_time)) {
      throw new AppError('CONFLICT', 'Your booked slot has ended', 409);
    }
    if (booking?.start_time && isSlotStartPast(booking.start_time) && booking?.end_time && !isSlotEnded(booking.end_time)) {
      // slot in progress — allowed
    }

    const soloPlayedAt = Date.now();
    // `solo_target IS NULL` makes the write itself the arbiter, so two
    // simultaneous submissions can never both land.
    const claimed = await this.pool.query(
      `UPDATE tournament_participants
       SET solo_target = $1, solo_played_at = $2, updated_at = NOW()
       WHERE tournament_id = $3 AND user_id = $4 AND solo_target IS NULL`,
      [target, new Date(soloPlayedAt), tournamentId, userId]
    );
    if (claimed.rowCount === 0) {
      throw new AppError('CONFLICT', 'Solo target already submitted for this round', 409);
    }

    const queueKey = queuePlayerKey(userId);
    await this.redis.hset(queueKey, {
      hasPlayedSolo: '1',
      soloTarget: String(target),
      soloPlayedAt: String(soloPlayedAt),
    });

    let preferredVenueId: string | null = null;
    const bookingId = booking?.booking_id ?? null;
    if (bookingId) {
      const v = await this.pool.query(
        `SELECT ts.venue_id, ts.end_time FROM bookings b
         JOIN time_slots ts ON ts.id = b.time_slot_id WHERE b.id = $1`,
        [bookingId]
      );
      preferredVenueId = v.rows[0]?.venue_id ?? null;
      if (v.rows[0]?.end_time) {
        await this.redis.hset(queueKey, {
          slotEndAt: String(new Date(v.rows[0].end_time).getTime()),
        });
      }
    }

    await requeuePlayer(
      this.pool,
      this.redis,
      userId,
      {
        tournamentId,
        roundNumber: p.round_number,
        preferredVenueId,
        bookingId,
        hasPlayedSolo: true,
        soloTarget: target,
        soloPlayedAt,
        refreshIfQueued: true,
      },
      this.env
    );

    if (this.env) {
      await enqueuePairNow(this.env, tournamentId);
    }

    return { target, soloPlayedAt: new Date(soloPlayedAt).toISOString(), inQueue: true };
  }
}
