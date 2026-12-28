/** Draw-format tournaments: every round is one knockout match per player, drawn at round start. */

import type { RandomSource } from './bot-player.js';

export type PlayFormat = 'classic' | 'draw';

/** Tournaments and matches in the draw format carry this phase. */
export const DRAW_PHASE = 'draw';

export interface DrawEntrant {
  userId: string;
  rating: number;
}

/** One match of a draw; `player2Id` null means the tournament bot takes the seat. */
export interface DrawPairing {
  slot: number;
  player1Id: string;
  player2Id: string | null;
}

/** Highest rating first; equal ratings in random order. */
export function seedEntrants(entrants: readonly DrawEntrant[], random: RandomSource = Math.random): string[] {
  return entrants
    .map((e) => ({ ...e, tieBreak: random() }))
    .sort((a, b) => b.rating - a.rating || a.tieBreak - b.tieBreak)
    .map((e) => e.userId);
}

/** Bracket place of each match rank (0 = strongest), so the strongest meet as late as possible. */
function bracketOrder(matches: number): number[] {
  if (matches <= 1) return matches === 1 ? [0] : [];
  const groups = Math.ceil(matches / 2);
  const places = bracketOrder(groups);
  return Array.from({ length: matches }, (_, rank) =>
    rank < groups ? places[rank] * 2 : places[matches - 1 - rank] * 2 + 1
  );
}

/** Round 1: top meets bottom, an odd field gives the lowest seed the bot, and every match gets its bracket place. */
export function drawRound(entrants: readonly DrawEntrant[], random: RandomSource = Math.random): DrawPairing[] {
  const ids = [...new Set(seedEntrants(entrants, random))];
  const bye = ids.length % 2 === 1 ? ids.pop()! : null;
  const pairs: Array<[string, string | null]> = [];
  for (let i = 0, j = ids.length - 1; i < j; i++, j--) pairs.push([ids[i], ids[j]]);
  if (bye) pairs.push([bye, null]);
  const places = bracketOrder(pairs.length);
  return pairs
    .map(([player1Id, player2Id], rank) => ({ slot: places[rank], player1Id, player2Id }))
    .sort((a, b) => a.slot - b.slot);
}

/** A player going into the next round. */
export interface DrawSurvivor extends DrawEntrant {
  /** Bracket place of the match they won; null for a player who bought back in. */
  fromSlot: number | null;
  /** Has already had the bot as an opponent in this tournament. */
  facedBot: boolean;
}

/**
 * Next round of the fixed bracket: winners of neighbouring matches meet. Players with nobody across from
 * them and buyback players are paired with each other; if one is left over, they get the bot.
 */
export function drawNextRound(survivors: readonly DrawSurvivor[], random: RandomSource = Math.random): DrawPairing[] {
  const seeded = seedEntrants(survivors, random);
  const byId = new Map(survivors.map((s) => [s.userId, s]));
  const homes = new Map<number, string[]>();
  const waiting: Array<{ userId: string; home: number | null }> = [];
  for (const userId of seeded) {
    const from = byId.get(userId)!.fromSlot;
    if (from == null) waiting.push({ userId, home: null });
    else homes.set(Math.floor(from / 2), [...(homes.get(Math.floor(from / 2)) ?? []), userId]);
  }

  const pairings: DrawPairing[] = [];
  const homeless: Array<Omit<DrawPairing, 'slot'>> = [];
  for (const [slot, ids] of homes) {
    if (ids.length === 2) pairings.push({ slot, player1Id: ids[0], player2Id: ids[1] });
    else waiting.push({ userId: ids[0], home: slot });
  }
  waiting.sort((a, b) => seeded.indexOf(a.userId) - seeded.indexOf(b.userId));

  const place = (a: (typeof waiting)[number], b: (typeof waiting)[number] | null) => {
    const own = [a.home, b?.home ?? null].filter((h): h is number => h != null);
    const pair = { player1Id: a.userId, player2Id: b?.userId ?? null };
    if (own.length) pairings.push({ slot: Math.min(...own), ...pair });
    else homeless.push(pair);
  };
  if (waiting.length % 2 === 1) {
    const fresh = waiting.filter((w) => !byId.get(w.userId)!.facedBot);
    const bye = (fresh.length ? fresh : waiting).at(-1)!;
    waiting.splice(waiting.indexOf(bye), 1);
    place(bye, null);
  }
  while (waiting.length) place(waiting.shift()!, waiting.pop()!);

  const taken = new Set(pairings.map((p) => p.slot));
  let free = 0;
  for (const pair of homeless) {
    while (taken.has(free)) free++;
    taken.add(free);
    pairings.push({ slot: free, ...pair });
  }
  return pairings.sort((a, b) => a.slot - b.slot);
}

/** One match box of the bracket; `matchId` null is a match still to be drawn. */
export interface DrawTreeNode {
  key: string;
  matchId: string | null;
  slot: number;
  /** Vertical place, in match heights. */
  row: number;
  /** Keys of the matches that feed this one. */
  from: string[];
}

export interface DrawTreeColumn {
  roundNumber: number;
  nodes: DrawTreeNode[];
}

/** Lays a draw tournament out as a tree: a column per round, including the rounds still to come. */
export function buildDrawTree(
  matches: ReadonlyArray<{ id: string; roundNumber: number; slot: number; player1Id: string; player2Id: string; winnerId: string | null }>
): DrawTreeColumn[] {
  const columns: DrawTreeColumn[] = [];
  const mean = (nodes: DrawTreeNode[]) => nodes.reduce((sum, n) => sum + n.row, 0) / nodes.length;
  // Keep the order but never let two matches overlap.
  const spread = (nodes: DrawTreeNode[]) => {
    nodes.sort((a, b) => a.row - b.row || a.slot - b.slot);
    nodes.forEach((n, i) => {
      if (i > 0) n.row = Math.max(n.row, nodes[i - 1].row + 1);
    });
    return nodes;
  };

  const winnerOf = new Map(matches.map((m) => [m.id, m.winnerId]));
  for (const roundNumber of [...new Set(matches.map((m) => m.roundNumber))].sort((a, b) => a - b)) {
    const inRound = matches.filter((m) => m.roundNumber === roundNumber).sort((a, b) => a.slot - b.slot);
    const before = columns.at(-1)?.nodes ?? [];
    const nodes = inRound.map((m, i): DrawTreeNode => {
      const won = before.filter((n) => [m.player1Id, m.player2Id].includes(winnerOf.get(n.key) ?? ''));
      const under = before.filter((n) => Math.floor(n.slot / 2) === m.slot);
      const row = under.length ? mean(under) : before.length ? Math.max(...before.map((n) => n.row)) + 1 : i;
      return { key: m.id, matchId: m.id, slot: m.slot, row, from: won.map((n) => n.key) };
    });
    columns.push({ roundNumber, nodes: spread(nodes) });
  }

  // Rounds still to come: neighbours meet, and matches without a neighbour are joined in order.
  while (columns.length && columns.at(-1)!.nodes.length > 1) {
    const { roundNumber, nodes } = columns.at(-1)!;
    const groups = new Map<number, DrawTreeNode[]>();
    for (const n of nodes) groups.set(Math.floor(n.slot / 2), [...(groups.get(Math.floor(n.slot / 2)) ?? []), n]);
    const pairs = [...groups.values()].filter((g) => g.length === 2);
    const alone = [...groups.values()].filter((g) => g.length === 1).flat();
    while (alone.length) pairs.push(alone.splice(0, 2));
    const next = pairs.map((g): DrawTreeNode => {
      const slot = Math.floor(Math.min(...g.map((n) => n.slot)) / 2);
      return { key: `r${roundNumber + 1}-${slot}`, matchId: null, slot, row: mean(g), from: g.map((n) => n.key) };
    });
    columns.push({ roundNumber: roundNumber + 1, nodes: spread(next) });
  }
  return columns;
}

export interface DrawMatchState {
  player1Id: string;
  player2Id: string;
  player1Score: number | null;
  player2Score: number | null;
  /** Who batted first in this match, when both have batted. */
  firstBatterId?: string | null;
  /** Who batted first in an earlier tied attempt at this match. */
  tiedFirstBatterId?: string | null;
}

/**
 * The winner of a draw match when its round closes, or null when nobody goes through.
 * Both batted → higher score (level → first to bat); one batted → them; neither → the
 * first batter of an earlier tie, else nobody.
 */
export function settleDrawMatch(m: DrawMatchState): string | null {
  const p1 = m.player1Score;
  const p2 = m.player2Score;
  if (p1 != null && p2 != null) {
    if (p1 > p2) return m.player1Id;
    if (p2 > p1) return m.player2Id;
    return m.tiedFirstBatterId ?? m.firstBatterId ?? null;
  }
  if (p1 != null) return m.player1Id;
  if (p2 != null) return m.player2Id;
  return m.tiedFirstBatterId ?? null;
}

/** Rounds still needed to crown a champion from a field of this size. */
export function roundsRemaining(fieldSize: number): number {
  return fieldSize <= 1 ? 0 : Math.ceil(Math.log2(fieldSize));
}

/** Name of a round from the number of players drawn into it. */
export function drawRoundLabel(fieldSize: number, roundNumber: number): string {
  const matches = Math.ceil(fieldSize / 2);
  if (matches <= 1) return 'Final';
  if (matches === 2) return 'Semi-final';
  if (matches <= 4) return 'Quarter-final';
  return `Round ${roundNumber}`;
}

/** When a scheduled round opens: start + (n − 1) × round length. */
export function drawRoundOpensAt(startDate: Date | string, roundMinutes: number, roundNumber: number): Date {
  return new Date(new Date(startDate).getTime() + (roundNumber - 1) * roundMinutes * 60_000);
}

/** Expected finish for a field, assuming no buybacks change its size. */
export function estimatedDrawFinish(startDate: Date | string, roundMinutes: number, fieldSize: number): Date {
  const rounds = Math.max(1, roundsRemaining(fieldSize));
  return drawRoundOpensAt(startDate, roundMinutes, rounds + 1);
}
