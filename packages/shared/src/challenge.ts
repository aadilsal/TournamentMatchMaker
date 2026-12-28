/** Friendly one-on-one matches: no tournament, and no effect on points, records, badges or leaderboards. */

import { z } from 'zod';
import { DEFAULT_OVERS, MAX_OVERS } from './overs.js';

/** `matches.phase` of a challenge. */
export const CHALLENGE_PHASE = 'challenge';
export const CHALLENGE_ROUND_LABEL = 'Challenge';

/** Time to answer a challenge, and then again to play it. */
export const CHALLENGE_WINDOW_HOURS = 48;
/** Unanswered challenges one player may have out at once. */
export const MAX_PENDING_CHALLENGES = 5;

export const createChallengeSchema = z.object({
  username: z.string().trim().min(1).max(50),
  overs: z.number().int().min(1).max(MAX_OVERS).optional().default(DEFAULT_OVERS),
});
export type CreateChallengeInput = z.infer<typeof createChallengeSchema>;

export interface Challenge {
  id: string;
  direction: 'sent' | 'received';
  opponent: string;
  overs: number;
  /** `ready`: accepted and still to be decided. */
  status: 'pending' | 'ready' | 'finished' | 'declined' | 'cancelled' | 'expired';
  matchId: string | null;
  /** This player still has to bat. */
  myTurn: boolean;
  myScore: number | null;
  opponentScore: number | null;
  result: 'won' | 'lost' | null;
  /** When an unanswered challenge lapses, or an accepted one must be played by. */
  expiresAt: string;
  createdAt: string;
}
