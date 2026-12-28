import type { Pool } from 'pg';
import { CHALLENGE_PHASE } from '@vr-tournament/shared';
import type { Env } from '../config/env.js';
import { enqueueNotification } from './bullmq.js';

export function sendChallengeNotice(
  env: Env,
  userId: string,
  type: string,
  key: string,
  notice: { title: string; message: string },
  extra: Record<string, unknown> = {}
) {
  enqueueNotification(env, {
    userId,
    type,
    channels: ['in_app'],
    payload: { ...notice, ...extra, link: '/my-tournaments' },
    idempotencyKey: `${key}:${userId}`,
  }).catch((err: unknown) => console.error(`Failed to enqueue ${type}:`, err));
}

async function players(pool: Pool, matchId: string) {
  const row = (
    await pool.query(
      `SELECT m.player1_id, m.player2_id, m.result, u1.username AS p1, u2.username AS p2
       FROM matches m JOIN users u1 ON u1.id = m.player1_id JOIN users u2 ON u2.id = m.player2_id
       WHERE m.id = $1 AND m.phase = $2`,
      [matchId, CHALLENGE_PHASE]
    )
  ).rows[0];
  if (!row) return null;
  const nameOf = (id: string) => (id === row.player1_id ? row.p1 : row.p2) as string;
  const otherOf = (id: string) => (id === row.player1_id ? row.player2_id : row.player1_id) as string;
  return { result: row.result ?? {}, ids: [row.player1_id, row.player2_id] as string[], nameOf, otherOf, player1Id: row.player1_id as string };
}

/** First innings in: the other player has a target to chase. */
export async function notifyChallengeTarget(pool: Pool, env: Env, matchId: string, batterId: string, score: number) {
  const m = await players(pool, matchId);
  if (!m) return;
  sendChallengeNotice(env, m.otherOf(batterId), 'opponent_played', `opponent-played:${matchId}:${Number(m.result.tieCount ?? 0)}`, {
    title: `${m.nameOf(batterId)} scored ${score}`,
    message: `Your turn: you need ${score + 1} to win your challenge.`,
  }, { matchId });
}

export async function notifyChallengeResult(pool: Pool, env: Env, matchId: string, winnerId: string) {
  const m = await players(pool, matchId);
  if (!m) return;
  for (const id of m.ids) {
    const won = id === winnerId;
    const [mine, theirs] = id === m.player1Id ? [m.result.player1Score, m.result.player2Score] : [m.result.player2Score, m.result.player1Score];
    sendChallengeNotice(env, id, won ? 'match_won' : 'match_lost', `challenge-result:${matchId}`, {
      title: won ? `You beat ${m.nameOf(m.otherOf(id))}!` : `${m.nameOf(winnerId)} won your challenge`,
      message: `${mine} – ${theirs}. Challenges do not change your ranking.`,
    }, { matchId });
  }
}

export async function notifyChallengeTie(pool: Pool, env: Env, matchId: string, score: number, attempt: number) {
  const m = await players(pool, matchId);
  if (!m) return;
  for (const id of m.ids) {
    sendChallengeNotice(env, id, 'match_tied', `match-tied:${matchId}:${attempt}`, {
      title: "It's a tie. Play it again",
      message: `${score} – ${score} against ${m.nameOf(m.otherOf(id))}. Replay your challenge in the Quest app.`,
    }, { matchId });
  }
}
