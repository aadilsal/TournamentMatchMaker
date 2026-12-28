import { describe, expect, it } from '@jest/globals';
import { buildDrawTree, drawNextRound, drawRound, type DrawSurvivor } from '@vr-tournament/shared';

const field = (n: number) => Array.from({ length: n }, (_, i) => ({ userId: `p${i + 1}`, rating: 1000 - i }));
const survivor = (userId: string, rating: number, fromSlot: number | null, facedBot = false): DrawSurvivor => ({ userId, rating, fromSlot, facedBot });

describe('fixed bracket', () => {
  it('keeps the top two seeds apart until the final', () => {
    const pairs = drawRound(field(8), () => 0.5);
    const slotOf = (id: string) => pairs.find((p) => p.player1Id === id || p.player2Id === id)!.slot;
    expect(pairs.map((p) => p.slot).sort()).toEqual([0, 1, 2, 3]);
    expect(Math.floor(slotOf('p1') / 2)).not.toBe(Math.floor(slotOf('p2') / 2));
    expect(Math.floor(slotOf('p1') / 2)).toBe(Math.floor(slotOf('p4') / 2));
  });

  it('sends the winners of neighbouring matches into the same next match', () => {
    const next = drawNextRound([survivor('a', 10, 0), survivor('b', 90, 1), survivor('c', 50, 2), survivor('d', 40, 3)], () => 0.5);
    expect(next).toEqual([
      { slot: 0, player1Id: 'b', player2Id: 'a' },
      { slot: 1, player1Id: 'c', player2Id: 'd' },
    ]);
  });

  it('puts a buyback player into the empty place instead of moving anyone else', () => {
    const next = drawNextRound(
      [survivor('a', 90, 0), survivor('b', 80, 1), survivor('c', 70, 2), survivor('back', 60, null)],
      () => 0.5
    );
    expect(next).toEqual([
      { slot: 0, player1Id: 'a', player2Id: 'b' },
      { slot: 1, player1Id: 'c', player2Id: 'back' },
    ]);
  });

  it('gives an odd player the bot, preferring someone who has not had one', () => {
    const next = drawNextRound(
      [survivor('a', 90, 0), survivor('b', 80, 2), survivor('c', 10, 4, true)],
      () => 0.5
    );
    expect(next.filter((p) => p.player2Id === null)).toEqual([{ slot: 1, player1Id: 'b', player2Id: null }]);
    expect(next).toContainEqual({ slot: 0, player1Id: 'a', player2Id: 'c' });
  });

  it('always makes ceil(n/2) matches, one bot at most, on different slots', () => {
    for (let n = 2; n <= 33; n++) {
      for (let backs = 0; backs <= n; backs++) {
        const people = Array.from({ length: n }, (_, i) => survivor(`p${i}`, i, i < backs ? null : i * 2 - backs + (i % 3)));
        const seen = new Set<number>();
        const valid = people.map((p) => (p.fromSlot == null || (!seen.has(p.fromSlot) && seen.add(p.fromSlot)) ? p : { ...p, fromSlot: null }));
        const next = drawNextRound(valid);
        expect(next).toHaveLength(Math.ceil(n / 2));
        expect(new Set(next.map((p) => p.slot)).size).toBe(next.length);
        expect(next.filter((p) => p.player2Id === null)).toHaveLength(n % 2);
        expect(new Set(next.flatMap((p) => [p.player1Id, p.player2Id ?? 'bot'])).size).toBe(n + (n % 2));
      }
    }
  });
});

describe('bracket tree', () => {
  const m = (id: string, roundNumber: number, slot: number, p1: string, p2: string, winnerId: string | null = null) => ({ id, roundNumber, slot, player1Id: p1, player2Id: p2, winnerId });

  it('shows the rounds still to come, down to one final', () => {
    const tree = buildDrawTree(field(5).map((_, i) => m(`m${i}`, 1, i, `a${i}`, `b${i}`)));
    expect(tree.map((c) => c.nodes.length)).toEqual([5, 3, 2, 1]);
    expect(tree[1].nodes[0]).toMatchObject({ matchId: null, from: ['m0', 'm1'] });
  });

  it('joins a match to the ones its players won', () => {
    const tree = buildDrawTree([m('a', 1, 0, 'p1', 'p2', 'p1'), m('b', 1, 1, 'p3', 'p4', 'p4'), m('f', 2, 0, 'p1', 'p4')]);
    expect(tree).toHaveLength(2);
    expect(tree[1].nodes).toEqual([{ key: 'f', matchId: 'f', slot: 0, row: 0.5, from: ['a', 'b'] }]);
  });

  it('never overlaps two matches in a column', () => {
    const tree = buildDrawTree([m('a', 1, 0, 'p1', 'p2', 'p1'), m('b', 1, 1, 'p3', 'p4', 'p3'), m('c', 2, 0, 'p1', 'p3'), m('d', 2, 1, 'p2', 'p4')]);
    const rows = tree[1].nodes.map((n) => n.row);
    expect(rows[1] - rows[0]).toBeGreaterThanOrEqual(1);
  });

  it('is empty before the draw', () => expect(buildDrawTree([])).toEqual([]));
});
