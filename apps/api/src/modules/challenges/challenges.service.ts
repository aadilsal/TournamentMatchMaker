import type { Pool } from 'pg';
import {
  CHALLENGE_PHASE,
  CHALLENGE_ROUND_LABEL,
  CHALLENGE_WINDOW_HOURS,
  MAX_PENDING_CHALLENGES,
  oversLabel,
  type Challenge,
  type CreateChallengeInput,
} from '@vr-tournament/shared';
import type { Env } from '../../config/env.js';
import { AppError } from '../../lib/response.js';
import { sendChallengeNotice } from '../../lib/challenge-notify.js';
import { emitMatchUpdated } from '../../socket/sync-events.js';

const LIST_SIZE = 20;

const CHALLENGE_SELECT = `
  SELECT c.id, c.challenger_id, c.overs, c.status, c.match_id, c.expires_at, c.created_at,
         opp.username AS opponent, m.status AS match_status, m.play_by, m.result->>'winnerId' AS winner_id,
         mine.score AS my_score, theirs.score AS their_score
  FROM challenges c
  JOIN users opp ON opp.id = CASE WHEN c.challenger_id = $1 THEN c.opponent_id ELSE c.challenger_id END
  LEFT JOIN matches m ON m.id = c.match_id
  LEFT JOIN match_innings mine ON mine.match_id = c.match_id AND mine.user_id = $1
  LEFT JOIN match_innings theirs ON theirs.match_id = c.match_id AND theirs.user_id = opp.id`;

function toChallenge(r: Record<string, unknown>, userId: string): Challenge {
  const num = (v: unknown) => (v == null ? null : Number(v));
  const open = ['confirmed', 'in_progress'].includes(r.match_status as string);
  const status: Challenge['status'] =
    r.status !== 'accepted'
      ? (r.status as Challenge['status'])
      : r.match_status === 'completed'
        ? 'finished'
        : open
          ? 'ready'
          : 'expired';
  return {
    id: r.id as string,
    direction: r.challenger_id === userId ? 'sent' : 'received',
    opponent: r.opponent as string,
    overs: Number(r.overs),
    status,
    matchId: (r.match_id as string | null) ?? null,
    myTurn: status === 'ready' && r.my_score == null,
    myScore: num(r.my_score),
    opponentScore: num(r.their_score),
    result: status === 'finished' && r.winner_id ? (r.winner_id === userId ? 'won' : 'lost') : null,
    expiresAt: ((r.play_by ?? r.expires_at) as Date).toISOString(),
    createdAt: (r.created_at as Date).toISOString(),
  };
}

/** Friendly challenges between two players. */
export class ChallengesService {
  constructor(
    private pool: Pool,
    private env: Env
  ) {}

  async list(userId: string): Promise<Challenge[]> {
    const rows = await this.pool.query(
      `${CHALLENGE_SELECT}
       WHERE c.challenger_id = $1 OR c.opponent_id = $1
       ORDER BY (c.status = 'pending' OR (c.status = 'accepted' AND m.status IN ('confirmed', 'in_progress'))) DESC, c.created_at DESC
       LIMIT ${LIST_SIZE}`,
      [userId]
    );
    return rows.rows.map((r) => toChallenge(r, userId));
  }

  private async one(userId: string, id: string): Promise<Challenge> {
    const row = (await this.pool.query(`${CHALLENGE_SELECT} WHERE c.id = $2`, [userId, id])).rows[0];
    return toChallenge(row, userId);
  }

  private async nameOf(userId: string): Promise<string> {
    return (await this.pool.query(`SELECT username FROM users WHERE id = $1`, [userId])).rows[0]?.username ?? 'A player';
  }

  async create(userId: string, input: CreateChallengeInput): Promise<Challenge> {
    const opponent = (
      await this.pool.query(
        `SELECT id FROM users WHERE LOWER(username) = LOWER($1) AND NOT is_bot AND role = 'player' AND suspended_at IS NULL`,
        [input.username]
      )
    ).rows[0];
    if (!opponent) throw new AppError('NOT_FOUND', 'Player not found', 404);
    if (opponent.id === userId) throw new AppError('BAD_REQUEST', 'You cannot challenge yourself', 400);

    // A lapsed challenge must not block a new one while it waits for the sweep.
    await this.pool.query(
      `UPDATE challenges SET status = 'expired', updated_at = NOW()
       WHERE status = 'pending' AND expires_at <= NOW() AND (challenger_id = $1 OR opponent_id = $1)`,
      [userId]
    );
    const open = (
      await this.pool.query(
        `SELECT COUNT(*) FILTER (WHERE c.status = 'pending' AND c.challenger_id = $1)::int AS sent,
                COUNT(*) FILTER (WHERE $2 IN (c.challenger_id, c.opponent_id))::int AS between
         FROM challenges c LEFT JOIN matches m ON m.id = c.match_id
         WHERE $1 IN (c.challenger_id, c.opponent_id)
           AND (c.status = 'pending' OR (c.status = 'accepted' AND m.status IN ('confirmed', 'in_progress')))`,
        [userId, opponent.id]
      )
    ).rows[0];
    const duplicate = () => new AppError('CONFLICT', 'You already have an open challenge with this player', 409);
    if (open.between > 0) throw duplicate();
    if (open.sent >= MAX_PENDING_CHALLENGES) {
      throw new AppError('CONFLICT', `You can have ${MAX_PENDING_CHALLENGES} unanswered challenges at a time`, 409);
    }

    const created = await this.pool.query(
      `INSERT INTO challenges (challenger_id, opponent_id, overs, expires_at)
       VALUES ($1, $2, $3, NOW() + make_interval(hours => $4))
       ON CONFLICT DO NOTHING RETURNING id`,
      [userId, opponent.id, input.overs, CHALLENGE_WINDOW_HOURS]
    );
    if (!created.rows[0]) throw duplicate();
    const id = created.rows[0].id as string;
    const me = await this.nameOf(userId);
    sendChallengeNotice(this.env, opponent.id, 'challenge_received', `challenge-received:${id}`, {
      title: `${me} challenged you`,
      message: `${me} wants a friendly ${oversLabel(input.overs)} match. It does not affect your ranking. Accept within ${CHALLENGE_WINDOW_HOURS} hours.`,
    });
    return this.one(userId, id);
  }

  async accept(userId: string, id: string): Promise<Challenge> {
    const client = await this.pool.connect();
    let challengerId: string;
    let matchId: string;
    try {
      await client.query('BEGIN');
      const c = (await client.query(`SELECT * FROM challenges WHERE id = $1 AND opponent_id = $2 FOR UPDATE`, [id, userId])).rows[0];
      if (!c) throw new AppError('NOT_FOUND', 'Challenge not found', 404);
      if (c.status !== 'pending' || c.expires_at.getTime() <= Date.now()) {
        throw new AppError('CONFLICT', 'This challenge is no longer open', 409);
      }
      challengerId = c.challenger_id;
      const match = await client.query(
        `INSERT INTO matches (player1_id, player2_id, status, scheduled_at, phase, overs, play_by, result)
         VALUES ($1, $2, 'confirmed', NOW(), $3, $4, NOW() + make_interval(hours => $5), $6) RETURNING id`,
        [challengerId, userId, CHALLENGE_PHASE, c.overs, CHALLENGE_WINDOW_HOURS, JSON.stringify({ roundLabel: CHALLENGE_ROUND_LABEL })]
      );
      matchId = match.rows[0].id;
      await client.query(`UPDATE challenges SET status = 'accepted', match_id = $2, updated_at = NOW() WHERE id = $1`, [id, matchId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const me = await this.nameOf(userId);
    sendChallengeNotice(this.env, challengerId, 'challenge_accepted', `challenge-accepted:${id}`, {
      title: `${me} accepted your challenge`,
      message: `Play it in the Quest app within ${CHALLENGE_WINDOW_HOURS} hours. Whoever bats first sets the target.`,
    });
    emitMatchUpdated([challengerId, userId], { matchId, status: 'confirmed', tournamentId: null });
    return this.one(userId, id);
  }

  /** The opponent declines, or the challenger takes it back; only while unanswered. */
  async close(userId: string, id: string, status: 'declined' | 'cancelled'): Promise<Challenge> {
    const owner = status === 'declined' ? 'opponent_id' : 'challenger_id';
    const mine = (await this.pool.query(`SELECT challenger_id FROM challenges WHERE id = $1 AND ${owner} = $2`, [id, userId])).rows[0];
    if (!mine) throw new AppError('NOT_FOUND', 'Challenge not found', 404);
    const closed = await this.pool.query(
      `UPDATE challenges SET status = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING id`,
      [id, status]
    );
    if (!closed.rowCount) throw new AppError('CONFLICT', 'This challenge is no longer open', 409);
    if (status === 'declined') {
      const me = await this.nameOf(userId);
      sendChallengeNotice(this.env, mine.challenger_id, 'challenge_declined', `challenge-declined:${id}`, {
        title: `${me} declined your challenge`,
        message: 'You can challenge another player from their profile.',
      });
    }
    return this.one(userId, id);
  }
}
