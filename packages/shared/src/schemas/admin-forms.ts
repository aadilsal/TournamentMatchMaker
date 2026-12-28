import { z } from 'zod';
import {
  adminCreateBookingSchema,
  adminCreateBuybackSchema,
  adminCreateMatchSchema,
  adminCreateUserSchema,
  adminResetPasswordSchema,
  userRoleSchema,
} from './admin.js';
import { createVenueSchema } from './venue.js';
import { MAX_SLOTS_PER_REQUEST } from './slot.js';
import { passwordSchema } from './auth.js';
import { tournamentStatusSchema } from './tournament.js';
import {
  MAX_ROUND_DURATION_DAYS,
  MIN_ROUND_DURATION_DAYS,
  MINUTES_PER_DAY,
  isValidRoundDurationDays,
  roundDurationDaysToMinutes,
} from '../round-duration.js';
import {
  SCHEDULED_NORMAL_ROUNDS,
  minTournamentDaysForRoundDuration,
} from '../round-advancement.js';

export type FieldErrors = Record<string, string>;

export function zodFieldErrors(error: z.ZodError): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? '_form');
    if (!errors[key]) errors[key] = issue.message;
  }
  return errors;
}

export function validateAdminForm<T>(
  schema: z.ZodType<T>,
  data: unknown
): { ok: true; data: T } | { ok: false; errors: FieldErrors } {
  const result = schema.safeParse(data);
  if (result.success) return { ok: true, data: result.data };
  return { ok: false, errors: zodFieldErrors(result.error) };
}

const skillTierString = z
  .string()
  .min(1, 'Skill tier is required')
  .refine((v: string) => {
    const n = parseInt(v, 10);
    return Number.isInteger(n) && n >= 1 && n <= 5;
  }, 'Skill tier must be between 1 and 5');

const positiveIntString = (label: string) =>
  z.string().refine((v: string) => {
    if (!v.trim()) return true;
    const n = parseInt(v, 10);
    return Number.isInteger(n) && n >= 1;
  }, `${label} must be a positive whole number`);

const nonNegativeIntString = (label: string) =>
  z
    .string()
    .min(1, `${label} is required`)
    .refine((v: string) => {
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 0;
    }, `${label} must be 0 or greater`);

function parseDateTimeLocal(value: string): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** `1 day`, `1.5 days` — enough precision to explain a window without noise. */
function formatDays(days: number): string {
  const rounded = Math.round(days * 10) / 10;
  return `${rounded} ${rounded === 1 ? 'day' : 'days'}`;
}

/** Same calendar day in the admin's own timezone, which is what the picker shows. */
function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export const adminUserFormSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: passwordSchema,
  username: z
    .string()
    .min(3, 'Username must be at least 3 characters')
    .max(50)
    .regex(/^[a-zA-Z0-9_]+$/, 'Use letters, numbers, and underscores only'),
  country: z.string().max(100).optional(),
  city: z.string().max(100).optional(),
  role: userRoleSchema,
  skillTier: skillTierString,
  hasVrHeadset: z.boolean(),
});

export type AdminUserFormInput = z.infer<typeof adminUserFormSchema>;

export function toAdminCreateUserInput(form: AdminUserFormInput) {
  return adminCreateUserSchema.parse({
    email: form.email,
    password: form.password,
    username: form.username,
    country: form.country?.trim() || null,
    city: form.city?.trim() || null,
    role: form.role,
    skillTier: parseInt(form.skillTier, 10),
    hasVrHeadset: form.hasVrHeadset,
  });
}

const roundDurationDaysString = z
  .string()
  .min(1, 'Round duration is required')
  .refine((v: string) => {
    const n = parseInt(v, 10);
    return Number.isInteger(n) && n >= MIN_ROUND_DURATION_DAYS;
  }, 'Enter a whole number of days, at least 1');

export const adminTournamentFormSchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(200, 'Name is too long'),
    game: z.string().min(1, 'Game is required').max(100, 'Game name is too long'),
    startDate: z.string().min(1, 'Start date is required'),
    endDate: z.string().min(1, 'End date is required'),
    registrationOpensAt: z.string().min(1, 'Registration open date is required'),
    registrationClosesAt: z.string().min(1, 'Registration close date is required'),
    status: tournamentStatusSchema,
    maxPlayers: positiveIntString('Max players'),
    skillTier: skillTierString,
    buybackPriceCents: nonNegativeIntString('Buyback price'),
    roundDurationDays: roundDurationDaysString,
  })
  .superRefine((data, ctx) => {
    const price = Number(data.buybackPriceCents);
    if (price > 0 && price < 50) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['buybackPriceCents'], message: 'Enter 0 (off) or at least $0.50' });
    }
    const start = parseDateTimeLocal(data.startDate);
    const end = parseDateTimeLocal(data.endDate);
    if (!start) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['startDate'], message: 'Invalid start date' });
    }
    if (!end) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endDate'], message: 'Invalid end date' });
    }
    if (start && end && end <= start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endDate'],
        message: 'End date must be after start date',
      });
    } else if (start && end && isSameLocalDay(start, end)) {
      // Rounds are whole days, so a window that opens and closes on one calendar
      // day cannot hold a single round — the tournament would end before its
      // first round could be played.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endDate'],
        message: 'End date must be on a later day than the start date',
      });
    }

    // The lifecycle runs off these four timestamps in order, so a window that
    // opens after it closes, or closes after play has begun, would leave the
    // tournament in a state it could never advance out of.
    const regOpens = parseDateTimeLocal(data.registrationOpensAt);
    const regCloses = parseDateTimeLocal(data.registrationClosesAt);
    if (!regOpens) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['registrationOpensAt'], message: 'Invalid date' });
    }
    if (!regCloses) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['registrationClosesAt'], message: 'Invalid date' });
    }
    if (regOpens && regCloses && regCloses <= regOpens) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['registrationClosesAt'],
        message: 'Registration must close after it opens',
      });
    }
    if (regCloses && start && regCloses > start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['registrationClosesAt'],
        message: 'Registration must close on or before the start date',
      });
    }

    const days = parseInt(data.roundDurationDays, 10);
    if (!isValidRoundDurationDays(days)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['roundDurationDays'],
        message: `Round duration must be between ${MIN_ROUND_DURATION_DAYS} and ${MAX_ROUND_DURATION_DAYS} days`,
      });
    } else if (start && end && end > start) {
      // Rounds run back to back from the start date, so the normal phase needs
      // room for all of them. Too short a window and a round begins at or after
      // the end date, where the end-date sweep completes the tournament and
      // expires its matches before anyone can play them.
      const windowDays = (end.getTime() - start.getTime()) / (MINUTES_PER_DAY * 60_000);
      const requiredDays = minTournamentDaysForRoundDuration(days);
      // A minute of slack, so a window that is exactly N days is not lost to
      // floating point or a DST hour.
      if (windowDays < requiredDays - 1 / MINUTES_PER_DAY) {
        const have = formatDays(windowDays);
        const fits = Math.floor(windowDays / SCHEDULED_NORMAL_ROUNDS);
        const remedy =
          fits >= MIN_ROUND_DURATION_DAYS
            ? `Shorten the round to ${fits} ${fits === 1 ? 'day' : 'days'}, or move the end date to at least ${requiredDays} days after the start.`
            : `Move the end date to at least ${SCHEDULED_NORMAL_ROUNDS} days after the start.`;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['roundDurationDays'],
          message: `${days}-day rounds need ${requiredDays} days of tournament — ${SCHEDULED_NORMAL_ROUNDS} normal rounds run back to back before the knockout — but this window is ${have}. ${remedy}`,
        });
      }
    }
  });

export type AdminTournamentFormInput = z.infer<typeof adminTournamentFormSchema>;

export function toTournamentApiBody(form: AdminTournamentFormInput) {
  return {
    name: form.name,
    game: form.game,
    startDate: new Date(form.startDate).toISOString(),
    endDate: new Date(form.endDate).toISOString(),
    registrationOpensAt: new Date(form.registrationOpensAt).toISOString(),
    registrationClosesAt: new Date(form.registrationClosesAt).toISOString(),
    status: form.status,
    maxPlayers: form.maxPlayers.trim() ? parseInt(form.maxPlayers, 10) : undefined,
    skillTier: parseInt(form.skillTier, 10),
    buybackPriceCents: parseInt(form.buybackPriceCents, 10),
    roundDurationMinutes: roundDurationDaysToMinutes(parseInt(form.roundDurationDays, 10)),
  };
}

export const adminVenueFormSchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(255, 'Name is too long'),
    address: z.string().min(1, 'Address is required'),
    city: z.string().min(1, 'City is required').max(100),
    country: z.string().min(1, 'Country is required').max(100),
    latitude: z.string().min(1, 'Select a city to resolve coordinates'),
    longitude: z.string().min(1, 'Select a city to resolve coordinates'),
    capacity: z
      .string()
      .min(1, 'Capacity is required')
      .refine((v: string) => {
        const n = parseInt(v, 10);
        return Number.isInteger(n) && n >= 1;
      }, 'Capacity must be at least 1'),
    active: z.boolean(),
  })
  .superRefine((data, ctx) => {
    const lat = parseFloat(data.latitude);
    const lng = parseFloat(data.longitude);
    if (Number.isNaN(lat) || lat < -90 || lat > 90) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['latitude'], message: 'Latitude must be between -90 and 90' });
    }
    if (Number.isNaN(lng) || lng < -180 || lng > 180) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['longitude'], message: 'Longitude must be between -180 and 180' });
    }
  });

export type AdminVenueFormInput = z.infer<typeof adminVenueFormSchema>;

export function toVenueApiBody(form: AdminVenueFormInput) {
  return createVenueSchema.parse({
    name: form.name,
    address: form.address,
    city: form.city,
    country: form.country,
    latitude: parseFloat(form.latitude),
    longitude: parseFloat(form.longitude),
    capacity: parseInt(form.capacity, 10),
    active: form.active,
  });
}

/**
 * Booking composer. Uses its own field messages instead of the API schema's bare
 * `.uuid()` so an empty form says "Select a player", not "Invalid uuid".
 */
export const adminBookingFormSchema = z.object({
  userId: z.string().uuid('Select a player'),
  venueId: z.string().uuid('Select a venue'),
  timeSlotId: z.string().uuid('Select a time slot'),
});

export type AdminBookingFormInput = z.infer<typeof adminBookingFormSchema>;

export function toAdminBookingInput(form: AdminBookingFormInput) {
  return adminCreateBookingSchema.parse({
    userId: form.userId,
    timeSlotId: form.timeSlotId,
  });
}

export const adminMatchFormSchema = z
  .object({
    player1Id: z.string().uuid('Select player 1'),
    player2Id: z.string().uuid('Select player 2'),
    tournamentId: z.string().optional(),
    venueId: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.player1Id === data.player2Id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['player2Id'],
        message: 'Players must be different',
      });
    }
    if (data.tournamentId && !z.string().uuid().safeParse(data.tournamentId).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tournamentId'],
        message: 'Invalid tournament',
      });
    }
    if (data.venueId && !z.string().uuid().safeParse(data.venueId).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['venueId'],
        message: 'Invalid venue',
      });
    }
  });

export type AdminMatchFormInput = z.infer<typeof adminMatchFormSchema>;

export function toAdminMatchInput(form: {
  player1Id: string;
  player2Id: string;
  tournamentId: string;
  venueId: string;
}) {
  return adminCreateMatchSchema.parse({
    player1Id: form.player1Id,
    player2Id: form.player2Id,
    tournamentId: form.tournamentId || null,
    venueId: form.venueId || null,
    status: 'pending_confirmation',
  });
}

export const adminBuybackFormSchema = z.object({
  userId: z.string().uuid('Select a player'),
  tournamentId: z.string().uuid('Select a tournament'),
  roundNumber: z
    .string()
    .min(1, 'Round is required')
    .refine((v: string) => {
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 1;
    }, 'Round must be at least 1'),
  amountDollars: z
    .string()
    .min(1, 'Amount is required')
    .refine((v: string) => {
      const n = parseFloat(v);
      return !Number.isNaN(n) && n >= 0;
    }, 'Amount must be 0 or greater'),
});

export type AdminBuybackFormInput = z.infer<typeof adminBuybackFormSchema>;

export function toAdminBuybackInput(form: AdminBuybackFormInput) {
  return adminCreateBuybackSchema.parse({
    userId: form.userId,
    tournamentId: form.tournamentId,
    roundNumber: parseInt(form.roundNumber, 10),
    amountCents: Math.round(parseFloat(form.amountDollars) * 100),
  });
}

export const adminRatingFormSchema = z.object({
  ratingPoints: z
    .string()
    .min(1, 'Rating is required')
    .refine((v: string) => {
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 0;
    }, 'Rating must be a non-negative whole number')
    .refine((v: string) => parseInt(v, 10) <= 5000, 'Rating cannot exceed 5000'),
});

export type AdminRatingFormInput = z.infer<typeof adminRatingFormSchema>;

export const adminPasswordFormSchema = adminResetPasswordSchema;

/* -------------------------------------------------------------------------- */
/* Inline admin forms                                                          */
/* -------------------------------------------------------------------------- */

const scoreString = (label: string) =>
  z
    .string()
    .min(1, `${label} score is required`)
    .refine((v: string) => {
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 0;
    }, `${label} score must be 0 or greater`)
    .refine((v: string) => parseInt(v, 10) <= 9999, `${label} score is unrealistically high`);

/** Manual score override on the admin match detail screen. */
export const adminScoreOverrideSchema = z.object({
  player1Score: scoreString('Player 1'),
  player2Score: scoreString('Player 2'),
});

export type AdminScoreOverrideInput = z.infer<typeof adminScoreOverrideSchema>;

/**
 * Types an admin may author in the broadcast composer. Deliberately narrow —
 * system events below are emitted by the backend, never hand-sent.
 */
export const NOTIFICATION_TYPE_OPTIONS = [
  { value: 'announcement', label: 'Announcement' },
  { value: 'tournament_update', label: 'Tournament update' },
  { value: 'match_reminder', label: 'Match reminder' },
  { value: 'system_maintenance', label: 'System maintenance' },
] as const;

export const notificationTypeSchema = z.enum([
  'announcement',
  'tournament_update',
  'match_reminder',
  'system_maintenance',
]);

/**
 * Types the notifications list can actually contain: the admin-authored ones
 * above plus every type the API/worker emits. Filtering by a type the system
 * never produces would silently return an empty table.
 */
export const NOTIFICATION_FILTER_TYPE_OPTIONS = [
  ...NOTIFICATION_TYPE_OPTIONS,
  { value: 'match_found', label: 'Match found' },
  { value: 'match_confirmed', label: 'Match confirmed' },
  { value: 'match_declined', label: 'Match declined' },
  { value: 'match_expired', label: 'Match expired' },
  { value: 'match_won', label: 'Match won' },
  { value: 'match_lost', label: 'Match lost' },
  { value: 'opponent_withdrew_requeued', label: 'Opponent withdrew' },
  { value: 'tournament_registered', label: 'Tournament registered' },
  { value: 'tournament_starting_soon', label: 'Tournament starting soon' },
  { value: 'round_started', label: 'Round started' },
  { value: 'round_closing_soon', label: 'Round closing soon' },
  { value: 'opponent_played', label: 'Opponent played' },
  { value: 'match_tied', label: 'Match tied' },
  { value: 'challenge_received', label: 'Challenge received' },
  { value: 'challenge_accepted', label: 'Challenge accepted' },
  { value: 'challenge_declined', label: 'Challenge declined' },
  { value: 'tournament_finished', label: 'Tournament finished' },
  { value: 'buyback_completed', label: 'Buyback completed' },
  { value: 'admin_test', label: 'Admin test' },
] as const;

/** Broadcast composer on the admin notifications screen. */
export const adminBroadcastFormSchema = z.object({
  type: notificationTypeSchema,
  message: z
    .string()
    .trim()
    .min(3, 'Message must be at least 3 characters')
    .max(500, 'Message must be 500 characters or fewer'),
});

export type AdminBroadcastFormInput = z.infer<typeof adminBroadcastFormSchema>;

/** Hourly slots per day the venue page generates (10am–8pm). */
export const SLOT_GENERATION_HOURS_PER_DAY = 10;

/** Max days per run so the API's per-request slot cap is never exceeded. */
export const MAX_SLOT_GENERATION_DAYS = Math.floor(MAX_SLOTS_PER_REQUEST / SLOT_GENERATION_HOURS_PER_DAY);

function parseDateOnly(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Slot generation on the admin venue detail screen. */
export const adminSlotGenerationFormSchema = z
  .object({
    startDate: z.string().min(1, 'Start date is required'),
    endDate: z.string().min(1, 'End date is required'),
  })
  .superRefine((data, ctx) => {
    const start = parseDateOnly(data.startDate);
    const end = parseDateOnly(data.endDate);

    if (!start) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['startDate'], message: 'Invalid start date' });
    }
    if (!end) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endDate'], message: 'Invalid end date' });
    }
    if (!start || !end) return;

    if (end < start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endDate'],
        message: 'End date must be on or after the start date',
      });
      return;
    }

    const days = Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1;
    if (days > MAX_SLOT_GENERATION_DAYS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endDate'],
        message: `Generate at most ${MAX_SLOT_GENERATION_DAYS} days at a time (selected ${days})`,
      });
    }
  });

export type AdminSlotGenerationFormInput = z.infer<typeof adminSlotGenerationFormSchema>;

export const PARTICIPANT_STATUS_OPTIONS = [
  {
    value: 'active',
    label: 'Active',
    help: 'Still in the tournament and eligible for pairing in the current round.',
  },
  {
    value: 'advanced',
    label: 'Advanced',
    help: 'Won their round and is waiting to be paired in the next round.',
  },
  {
    value: 'eliminated',
    label: 'Eliminated',
    help: 'Knocked out of the normal rounds. Can still buy back while the round is open.',
  },
  {
    value: 'knockout',
    label: 'Knockout',
    help: 'Promoted into the knockout bracket. Only set this during the knockout phase.',
  },
  {
    value: 'out',
    label: 'Out',
    help: 'Permanently removed from the bracket. Cannot buy back or be paired again.',
  },
] as const;

export const participantStatusSchema = z.enum([
  'active',
  'eliminated',
  'advanced',
  'knockout',
  'out',
]);

export const adminParticipantFormSchema = z.object({
  status: participantStatusSchema,
  roundNumber: z
    .string()
    .min(1, 'Round is required')
    .refine((v: string) => {
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 1;
    }, 'Round must be a whole number of at least 1'),
});

export type AdminParticipantFormInput = z.infer<typeof adminParticipantFormSchema>;
