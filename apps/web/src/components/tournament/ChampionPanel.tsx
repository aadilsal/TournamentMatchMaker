import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Crown } from 'lucide-react';
import { matchesQueryKey } from '@/components/tournament/DrawRoundsView';
import type { Match, TournamentPlayer } from '@vr-tournament/shared';
import { apiGet } from '@/lib/api';
import { buttonVariants } from '@/components/ui/button';

type DrawResult = { player1Score?: number | null; player2Score?: number | null; winnerId?: string | null; roundLabel?: string; walkover?: boolean };

/** Who won a finished tournament, who they beat, and by what score. */
export function ChampionPanel({ tournamentId, players }: { tournamentId: string; players?: TournamentPlayer[] }) {
  const matches = useQuery({ queryKey: matchesQueryKey(tournamentId), queryFn: () => apiGet<Match[]>(`/tournaments/${tournamentId}/matches`) });
  if (!players || matches.isLoading) return null;
  const champion = players.find((p) => p.status === 'champion');
  if (!champion) {
    return (
      <section aria-label="Champion" className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-card)] p-5">
        <p className="text-lg font-semibold">No champion this time</p>
        <p className="text-sm text-[var(--color-muted-foreground)]">Nobody came through the last round, so the title was not awarded.</p>
      </section>
    );
  }
  const lastWin = (matches.data ?? [])
    .filter((m) => (m.result as DrawResult | null)?.winnerId === champion.userId)
    .sort((a, b) => (b.roundNumber ?? 0) - (a.roundNumber ?? 0))[0];
  const r = (lastWin?.result ?? {}) as DrawResult;
  const isP1 = lastWin?.player1Id === champion.userId;
  const runnerUp = isP1 ? lastWin?.player2?.username : lastWin?.player1?.username;
  const [mine, theirs] = isP1 ? [r.player1Score, r.player2Score] : [r.player2Score, r.player1Score];
  const isFinal = r.roundLabel === 'Final';

  return (
    <section
      aria-label="Champion"
      className="flex flex-wrap items-center justify-between gap-5 rounded-2xl border border-amber-400/40 bg-gradient-to-r from-amber-500/20 to-[var(--color-card)] p-5 sm:p-6"
    >
      <div className="flex min-w-0 items-center gap-4">
        <span className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-amber-400/20 text-amber-300">
          <Crown className="h-8 w-8" aria-hidden />
        </span>
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wider text-amber-300">Champion</p>
          <Link to={`/players/${encodeURIComponent(champion.username)}`} title="See the champion's profile" className="block truncate text-3xl font-extrabold hover:underline">
            {champion.username}
          </Link>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            {!lastWin
              ? 'The last player standing'
              : r.walkover || mine == null || theirs == null
                ? `Won ${isFinal ? 'the final' : 'the last match'} by walkover against ${runnerUp ?? 'their opponent'}`
                : `Beat ${runnerUp ?? 'their opponent'} ${mine} – ${theirs} in the ${isFinal ? 'final' : 'last match'}`}
            {` · ${champion.wins} win${champion.wins === 1 ? '' : 's'}`}
          </p>
          {isFinal && runnerUp && <p className="mt-1 text-sm">Runner-up: <span className="font-semibold">{runnerUp}</span></p>}
        </div>
      </div>
      {lastWin && (
        <Link to={`/matches/${lastWin.id}/live`} title="See every ball of the deciding match" className={buttonVariants({ variant: 'outline' })}>
          {isFinal ? 'Final scorecard' : 'Scorecard'}
        </Link>
      )}
    </section>
  );
}
