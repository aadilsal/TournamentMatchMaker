import { Link } from 'react-router-dom';
import { Bot } from 'lucide-react';
import { buildDrawTree, drawRoundLabel, type LiveMatch, type Match } from '@vr-tournament/shared';
import { cn } from '@/lib/utils';

const BOX_W = 184;
const BOX_H = 66;
const COL_GAP = 36;
const ROW_H = 84;
const HEAD_H = 36;

type DrawResult = { player1Score?: number | null; player2Score?: number | null; winnerId?: string | null; roundLabel?: string; versusBot?: boolean };

/** Knockout tree: a column per round, lines from each match to the one its winner plays next. */
export function BracketTree({ matches, live, meId }: { matches: Match[]; live: Map<string, LiveMatch>; meId?: string }) {
  const byId = new Map(matches.map((m) => [m.id, m]));
  const columns = buildDrawTree(
    matches.map((m, i) => ({
      id: m.id,
      roundNumber: m.roundNumber ?? 1,
      slot: m.bracketSlot ?? i,
      player1Id: m.player1Id,
      player2Id: m.player2Id ?? '',
      winnerId: (m.result as DrawResult | null)?.winnerId ?? null,
    }))
  );
  const rows = Math.max(0, ...columns.flatMap((c) => c.nodes.map((n) => n.row))) + 1;
  const width = columns.length * (BOX_W + COL_GAP) - COL_GAP;
  const height = HEAD_H + rows * ROW_H;
  const x = (col: number) => col * (BOX_W + COL_GAP);
  const y = (row: number) => HEAD_H + row * ROW_H + (ROW_H - BOX_H) / 2;

  return (
    <div className="overflow-x-auto pb-3" role="region" aria-label="Tournament bracket" tabIndex={0}>
      <div className="relative" style={{ width, height }}>
        <svg className="pointer-events-none absolute inset-0" width={width} height={height} aria-hidden>
          {columns.slice(1).flatMap((c, i) =>
            c.nodes.flatMap((n) =>
              n.from.map((key) => {
                const from = columns[i]!.nodes.find((p) => p.key === key)!;
                const x1 = x(i) + BOX_W;
                const y1 = y(from.row) + BOX_H / 2;
                const y2 = y(n.row) + BOX_H / 2;
                const mid = x1 + COL_GAP / 2;
                return (
                  <path
                    key={`${key}-${n.key}`}
                    d={`M${x1} ${y1} H${mid} V${y2} H${x(i + 1)}`}
                    fill="none"
                    stroke={n.matchId ? 'var(--color-primary)' : 'var(--color-border)'}
                    strokeWidth={n.matchId ? 2 : 1.5}
                    strokeDasharray={n.matchId ? undefined : '4 4'}
                  />
                );
              })
            )
          )}
        </svg>
        {columns.map((c, i) => {
          const drawn = c.nodes.map((n) => (n.matchId ? (byId.get(n.matchId)?.result as DrawResult | null)?.roundLabel : null)).find(Boolean);
          return (
            <section key={c.roundNumber} aria-label={drawn ?? drawRoundLabel(c.nodes.length * 2, c.roundNumber)}>
              <h3 className="absolute text-center text-xs font-semibold uppercase tracking-wider text-[var(--color-muted-foreground)]" style={{ left: x(i), width: BOX_W, top: 4 }}>
                {drawn ?? drawRoundLabel(c.nodes.length * 2, c.roundNumber)}
              </h3>
              {c.nodes.map((n) => (
                <div key={n.key} className="absolute" style={{ left: x(i), top: y(n.row), width: BOX_W, height: BOX_H }}>
                  {n.matchId ? (
                    <MatchBox match={byId.get(n.matchId)!} live={live.get(n.matchId)} meId={meId} />
                  ) : (
                    <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-[var(--color-border)] text-xs text-[var(--color-muted-foreground)]">
                      To be decided
                    </div>
                  )}
                </div>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function MatchBox({ match: m, live, meId }: { match: Match; live?: LiveMatch; meId?: string }) {
  const r = (m.result ?? {}) as DrawResult;
  const mine = !!meId && (m.player1Id === meId || m.player2Id === meId);
  const batting = live?.state === 'batting';
  const side = (id: string | null, name: string | undefined, score: number | null | undefined, liveSide: LiveMatch['player1'] | undefined, bot: boolean) => {
    const won = !!r.winnerId && r.winnerId === id;
    const shown =
      score ?? liveSide?.score ?? (liveSide?.live ? `${liveSide.live.runs}/${liveSide.live.wickets}` : m.status === 'completed' ? 'DNB' : '');
    return (
      <span className={cn('flex h-8 items-center justify-between gap-2 px-2.5 text-sm', won && 'bg-[var(--color-primary)]/15 font-bold', r.winnerId && !won && 'text-[var(--color-muted-foreground)]')}>
        <span className="flex min-w-0 items-center gap-1.5">
          {bot && <Bot className="h-3.5 w-3.5 shrink-0" aria-label="Computer player" />}
          <span className="truncate">{name ?? 'Player'}{meId && id === meId ? ' (you)' : ''}</span>
        </span>
        <span className="shrink-0 tabular-nums">{shown}</span>
      </span>
    );
  };
  return (
    <Link
      to={`/matches/${m.id}/live`}
      title={m.status === 'expired' ? 'Neither player batted' : batting ? 'Watch this match live' : 'Open the scorecard'}
      className={cn(
        'block h-full overflow-hidden rounded-lg border bg-[var(--color-card)] transition-colors hover:border-[var(--color-primary)]',
        batting ? 'border-red-500/70' : mine ? 'border-[var(--color-primary)]' : 'border-[var(--color-border)]',
        m.status === 'expired' && 'opacity-60'
      )}
    >
      {side(m.player1Id, m.player1?.username, r.player1Score, live?.player1, false)}
      <span className="block border-t border-[var(--color-border)]" aria-hidden />
      {side(m.player2Id ?? null, m.player2?.username, r.player2Score, live?.player2, !!r.versusBot)}
    </Link>
  );
}
