import { z } from 'zod';
import { BALLS_PER_OVER, MAX_OVERS } from '../overs.js';
import { BOWLER_TYPES } from '../live-score.js';

export const metaSubmitScoreSchema = z.object({
  userId: z.string().uuid(),
  score: z.number().int().min(0).max(999),
  // Optional, recorded for checking only; never used to reject a score.
  ballsFaced: z.number().int().min(0).max(MAX_OVERS * BALLS_PER_OVER).optional(),
  // Optional batting breakdown for stats; dropped (not rejected) when it does not fit the score.
  fours: z.number().int().min(0).max(MAX_OVERS * BALLS_PER_OVER).optional(),
  sixes: z.number().int().min(0).max(MAX_OVERS * BALLS_PER_OVER).optional(),
  wicketsLost: z.number().int().min(0).max(MAX_OVERS * BALLS_PER_OVER).optional(),
});

/** `POST /matches/:id/heartbeat`: the batter's user id. */
export const metaInningsActionSchema = z.object({
  userId: z.string().uuid(),
});

/** `POST /matches/:id/start`; `resume: true` says this build can carry on from the last ball. */
export const metaStartInningsSchema = metaInningsActionSchema.extend({
  resume: z.boolean().optional().default(false),
});

/** Balls reported while batting; a batch lets the headset catch up after a dropped connection. */
export const metaBallsSchema = z.object({
  userId: z.string().uuid(),
  balls: z
    .array(
      z.object({
        // For a wide: the number of the ball that will be bowled again.
        seq: z.number().int().min(1).max(MAX_OVERS * BALLS_PER_OVER),
        extra: z.literal('wide').optional(),
        /** 1 for the first wide on this ball, 2 for the second… */
        extraNo: z.number().int().min(0).max(50).optional(),
        // Display only: an unknown value is dropped, never a reason to lose the ball.
        bowlerType: z.enum(BOWLER_TYPES).optional().catch(undefined),
        speedKph: z.number().min(20).max(200).transform(Math.round).optional().catch(undefined),
        runs: z.number().int().min(0).max(6),
        wicket: z.boolean().optional().default(false),
        totalRuns: z.number().int().min(0).max(999),
        wicketsLost: z.number().int().min(0).max(MAX_OVERS * BALLS_PER_OVER),
      }).refine((b) => (b.extra ? (b.extraNo ?? 0) >= 1 && b.runs >= 1 : !b.extraNo), {
        message: 'A wide needs extraNo (1, 2…) and at least 1 run; other balls have no extraNo',
      })
    )
    .min(1)
    .max(2 * MAX_OVERS * BALLS_PER_OVER),
});

export type MetaBallsInput = z.infer<typeof metaBallsSchema>;

export const metaSoloTargetSchema = z.object({
  userId: z.string().uuid(),
  tournamentId: z.string().uuid(),
  target: z.number().int().min(0).max(999),
});

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** Optional IANA time zone for human-readable times in responses. */
export const timeZoneQuerySchema = z.object({
  timeZone: z.string().max(64).refine(isTimeZone, 'Unknown time zone').optional(),
});

export const metaPlayerCardQuerySchema = z.object({
  userId: z.string().uuid(),
  /** IANA zone (e.g. Asia/Karachi) for the times in `statusText`; UTC when omitted. */
  timeZone: z.string().max(64).refine(isTimeZone, 'Unknown time zone').optional(),
});

export const metaCurrentMatchQuerySchema = z.object({
  userId: z.string().uuid(),
  /** Optional: only this tournament's match, for a player in several. */
  tournamentId: z.string().uuid().optional(),
  /** Optional: only this match, e.g. a challenge picked from `matches`. */
  matchId: z.string().uuid().optional(),
  /** `true` from headsets that call `/start`; polling then never claims the turn. */
  explicitStart: z.enum(['true', 'false']).optional(),
});

/**
 * Guards `POST /matches/:id/scores`. Without this a stale or malformed match id
 * (e.g. one the headset cached across a rematch) reaches Postgres as invalid
 * uuid syntax and surfaces as a 500 instead of a 400 the client can handle.
 */
export const metaMatchIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const metaVerifyLinkCodeSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{4}$/, 'Code must be a 4-digit code'),
});

export type MetaSubmitScoreInput = z.infer<typeof metaSubmitScoreSchema>;
export type MetaSoloTargetInput = z.infer<typeof metaSoloTargetSchema>;
export type MetaInningsActionInput = z.infer<typeof metaInningsActionSchema>;
export type MetaStartInningsInput = z.infer<typeof metaStartInningsSchema>;
export type MetaVerifyLinkCodeInput = z.infer<typeof metaVerifyLinkCodeSchema>;
