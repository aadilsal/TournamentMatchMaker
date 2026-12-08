import { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import type {
  QueuePairFailedEvent,
  QueueStatus,
  QueueUpdatedEvent,
  Tournament,
  User,
} from '@vr-tournament/shared';
import { apiGet, apiGetList, getAccessToken } from '@/lib/api';
import {
  LIVE_QUERY_KEYS,
  LIVE_STALE_TIME,
  SAFETY_POLL_MS,
  queueNeedsPolling,
} from '@/lib/query-keys';
import { useSocketEvent } from '@/hooks/useSocket';
import { useMyTournaments } from '@/lib/journey';
import { Button, buttonVariants } from '@/components/ui/button';
import { QueryError } from '@/components/ui/query-error';
import { formatDate } from '@/lib/format';
import { Badge, tournamentStatusBadge } from '@/components/ui/badge';
import { Tabs } from '@/components/ui/tabs';
import { GridSkeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { CricketBallLoader } from '@/components/ui/cricket-loader';
import { Trophy, Calendar, Users, Info } from 'lucide-react';
import { motion } from 'motion/react';
import { oversLabel } from '@vr-tournament/shared';
import { ChevronLeft, ChevronRight, Crown } from 'lucide-react';

type TournamentView = 'active' | 'completed';
const PAGE_SIZE = 10;

export function TournamentsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isLoggedIn = !!getAccessToken();
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  // Finished seasons are noise on the default view — they stay one click away.
  const [view, setView] = useState<TournamentView>('active');

  const [pages, setPages] = useState<Record<TournamentView, number>>({ active: 1, completed: 1 });
  const page = pages[view];

  // 'active' includes closed tournaments: registration is shut but they still have to be played.
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['tournaments', view, page],
    queryFn: () => apiGetList<Tournament>('/tournaments', { view, page, limit: PAGE_SIZE }),
    placeholderData: keepPreviousData,
  });

  const visible = data?.items ?? [];
  const counts = data?.meta.counts;
  const totalPages = Math.max(1, Math.ceil((data?.meta.total ?? 0) / PAGE_SIZE));
  const goToPage = (p: number) => {
    setPages((prev) => ({ ...prev, [view]: p }));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const { data: queueStatus } = useQuery({
    queryKey: LIVE_QUERY_KEYS.matchmakingStatus,
    queryFn: () => apiGet<QueueStatus>('/matchmaking/status'),
    enabled: isLoggedIn,
    staleTime: LIVE_STALE_TIME,
    refetchInterval: (q) => (queueNeedsPolling(q.state.data) ? SAFETY_POLL_MS : false),
  });

  // A player may hold a place in only one unfinished tournament at a time. The
  // API enforces it either way; reading it here means we can say so up front
  // instead of letting them click Join and take a 409.
  const { data: me } = useQuery({
    queryKey: LIVE_QUERY_KEYS.me,
    queryFn: () => apiGet<User>('/players/me'),
    enabled: isLoggedIn,
    staleTime: LIVE_STALE_TIME,
  });
  const liveTournament = me?.liveTournament ?? null;

  useSocketEvent('queue:pair_failed', (data: QueuePairFailedEvent) => {
    setQueueNotice(data.message);
  });

  // Leaving the queue happens to the player, not because of anything they did
  // here — the round closed, or the tournament finished. Take the server's word
  // for it immediately instead of leaving "Finding opponent…" on screen until
  // the next safety poll.
  useSocketEvent('queue:updated', (data: QueueUpdatedEvent) => {
    queryClient.setQueryData(LIVE_QUERY_KEYS.matchmakingStatus, (prev: QueueStatus | undefined) =>
      prev ? { ...prev, ...data } : prev
    );
    if (!data.inQueue) setQueueNotice(null);
    void queryClient.invalidateQueries({ queryKey: LIVE_QUERY_KEYS.matchmakingStatus });
  });

  // Tournaments the player is already registered in (upcoming or running).
  const mine = useMyTournaments();
  const joinedIds = new Set((mine.data?.tournaments ?? []).map((x) => x.id));

  const handleJoin = (t: Tournament) => {
    const target = t.playFormat === 'draw' ? `/join/${t.id}` : `/play?tournament=${t.id}`;
    if (!isLoggedIn) {
      navigate(`/register?returnTo=${encodeURIComponent(target)}`);
      return;
    }
    navigate(target);
  };

  return (
    <div className="space-y-8">
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
      >
        <div className="flex items-center gap-2 mb-1">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-[var(--color-primary)]/15 border border-[var(--color-primary)]/25">
            <Trophy className="h-4.5 w-4.5 text-[var(--color-primary)]" />
          </span>
          <h1 className="text-2xl font-bold tracking-tight">Tournaments</h1>
        </div>
        <p className="text-[var(--color-muted-foreground)] mt-1 ml-11">
          {isLoggedIn
            ? 'Pick a tournament — we match you automatically once you enter.'
            : 'Browse open tournaments. Register to join.'}
        </p>
      </motion.div>

      {isLoggedIn && liveTournament && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-4 flex items-start gap-3"
        >
          <Info className="h-4.5 w-4.5 mt-0.5 shrink-0 text-[var(--color-primary)]" />
          <div className="min-w-0">
            <p className="text-sm font-medium">
              You&rsquo;re already playing in{' '}
              <Link
                to={`/tournaments/${liveTournament.id}`}
                className="text-[var(--color-primary)] hover:underline"
              >
                {liveTournament.name}
              </Link>
            </p>
            <p className="text-sm text-[var(--color-muted-foreground)] mt-0.5">
              You can join another tournament once this one finishes, or if you withdraw from it.
            </p>
          </div>
        </motion.div>
      )}

      {isLoggedIn && queueStatus?.inQueue && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className="rounded-xl border border-[var(--color-primary)]/30 bg-[var(--color-primary)]/5 p-5 flex items-center gap-4"
        >
          <CricketBallLoader size="md" />
          <div>
            <p className="font-semibold">Finding opponent…</p>
            <p className="text-sm text-[var(--color-muted-foreground)]">
              {queueNotice ??
                (queueStatus.queueSize && queueStatus.queueSize > 1
                  ? `${queueStatus.queueSize} players in queue — matching now…`
                  : "Waiting for another player to join…")}
            </p>
          </div>
        </motion.div>
      )}

      {!isLoading && (counts?.active ?? 0) + (counts?.completed ?? 0) > 0 && (
        <Tabs
          active={view}
          onChange={(id) => setView(id as TournamentView)}
          tabs={[
            { id: 'active', label: `Live & upcoming (${counts?.active ?? 0})` },
            { id: 'completed', label: `Completed (${counts?.completed ?? 0})` },
          ]}
        />
      )}

      {isLoading ? (
        <GridSkeleton cols={2} count={4} />
      ) : error ? (
        <QueryError error={error} resource="tournaments" onRetry={() => refetch()} />
      ) : visible.length === 0 ? (
        <EmptyState
          icon={<Trophy className="h-12 w-12" />}
          title={view === 'completed' ? 'No completed tournaments' : 'No live or upcoming tournaments'}
          description={
            view === 'completed'
              ? 'Finished seasons will show up here.'
              : 'Check back soon for new seasons.'
          }
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {visible.map((t, i) => {
            if (t.status === 'completed') return <CompletedTournamentCard key={t.id} t={t} i={i} />;
            const { label, variant } = tournamentStatusBadge(t.status);
            return (
              <motion.div
                key={t.id}
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28, delay: i * 0.05 }}
              >
                <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5 flex flex-col gap-4 hover:border-[var(--color-primary)]/50 transition-colors">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="font-semibold text-base">{t.name}</h3>
                      <p className="text-sm text-[var(--color-muted-foreground)] mt-0.5">
                        {t.game} · Tier {t.skillTier}
                      </p>
                    </div>
                    <div className="flex flex-col items-end gap-1.5">
                      <Badge variant={variant}>{label}</Badge>
                      {joinedIds.has(t.id) && <Badge variant="success">✓ Registered</Badge>}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-sm text-[var(--color-muted-foreground)]">
                    <span className="flex items-center gap-1.5">
                      <Calendar className="h-3.5 w-3.5" />
                      {formatDate(t.startDate)} – {formatDate(t.endDate)}
                    </span>
                    <span className="flex items-center gap-1.5">
                      <Users className="h-3.5 w-3.5" />
                      {t.registrationCount ?? 0}{t.maxPlayers ? ` / ${t.maxPlayers}` : ''} registered
                    </span>
                  </div>

                  <div className="flex gap-2">
                    <Link
                      to={`/tournaments/${t.id}`}
                      className={buttonVariants({ variant: 'outline', className: 'flex-1' })}
                    >
                      Details
                    </Link>
                    {t.status === 'open' &&
                      (() => {
                        const blocked = !!liveTournament && liveTournament.id !== t.id;
                        // The tournament they are already in still offers a way
                        // back in, but it must not say "Join". Reading the same
                        // word after joining is indistinguishable from the join
                        // having failed, and the next click walks back through a
                        // flow they have already completed.
                        const alreadyIn = joinedIds.has(t.id) || (!!liveTournament && liveTournament.id === t.id);
                        if (alreadyIn) {
                          return (
                            <Link
                              to="/my-tournaments"
                              title="You're already registered; see it on your dashboard"
                              className={buttonVariants({ variant: 'secondary', className: 'flex-1' })}
                            >
                              You're registered · View
                            </Link>
                          );
                        }
                        return (
                          <Button
                            className="flex-1"
                            variant={alreadyIn ? 'secondary' : 'default'}
                            disabled={blocked}
                            title={
                              blocked
                                ? `You're already playing in ${liveTournament!.name}`
                                : undefined
                            }
                            onClick={() => handleJoin(t)}
                          >
                            {!isLoggedIn
                              ? 'Register to join'
                              : blocked
                                ? 'Already playing'
                                : alreadyIn
                                  ? "You're in — continue"
                                  : 'Join'}
                          </Button>
                        );
                      })()}
                  </div>
                </div>
              </motion.div>
            );
          })}
        </div>
      )}

      {!isLoading && !error && totalPages > 1 && (
        <Pager page={page} totalPages={totalPages} onPage={goToPage} />
      )}
    </div>
  );
}

/** Numbered pages with Previous / Next; long runs collapse to an ellipsis. */
function Pager({ page, totalPages, onPage }: { page: number; totalPages: number; onPage: (p: number) => void }) {
  const nums = Array.from({ length: totalPages }, (_, i) => i + 1).filter(
    (n) => n === 1 || n === totalPages || Math.abs(n - page) <= 1
  );
  return (
    <nav aria-label="Tournament pages" className="mt-8 flex flex-wrap items-center justify-center gap-2">
      <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)} tooltip="Show the previous 10 tournaments">
        <ChevronLeft className="h-4 w-4" aria-hidden /> Previous
      </Button>
      {nums.map((n, i) => (
        <span key={n} className="flex items-center gap-2">
          {i > 0 && n - nums[i - 1] > 1 && <span className="px-1 text-[var(--color-muted-foreground)]">…</span>}
          <Button
            variant={n === page ? 'default' : 'outline'}
            size="sm"
            className="min-w-9"
            aria-current={n === page ? 'page' : undefined}
            onClick={() => onPage(n)}
            tooltip={`Go to page ${n}`}
          >
            {n}
          </Button>
        </span>
      ))}
      <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => onPage(page + 1)} tooltip="Show the next 10 tournaments">
        Next <ChevronRight className="h-4 w-4" aria-hidden />
      </Button>
      <p className="w-full text-center text-xs text-[var(--color-muted-foreground)]">
        Page {page} of {totalPages}
      </p>
    </nav>
  );
}

/** A finished tournament: who won, the format, the field size and when it ran. */
function CompletedTournamentCard({ t, i }: { t: Tournament; i: number }) {
  return (
    <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.28, delay: i * 0.05 }}>
      <article className="group flex h-full flex-col overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] transition-colors hover:border-amber-400/40">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--color-border)] bg-gradient-to-r from-amber-500/15 via-amber-500/5 to-transparent px-5 py-3">
          <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-300">
            <Trophy className="h-4 w-4" aria-hidden /> Finished
          </span>
          <span className="text-xs text-[var(--color-muted-foreground)]">{formatDate(t.endDate)}</span>
        </div>
        <div className="flex flex-1 flex-col gap-4 p-5">
          <h3 className="text-lg font-semibold leading-snug">{t.name}</h3>
          {t.championName ? (
            <Link
              to={`/players/${encodeURIComponent(t.championName)}`}
              title="See the champion's profile"
              className="flex items-center gap-3 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2.5 transition-colors hover:bg-amber-400/15"
            >
              <span className="flex h-9 w-9 items-center justify-center rounded-full bg-amber-400/20 text-amber-300"><Crown className="h-5 w-5" aria-hidden /></span>
              <span className="min-w-0">
                <span className="block text-[11px] font-semibold uppercase tracking-wider text-amber-300">Champion</span>
                <span className="block truncate font-semibold">{t.championName}</span>
              </span>
            </Link>
          ) : (
            <p className="rounded-lg border border-[var(--color-border)] px-3 py-2.5 text-sm text-[var(--color-muted-foreground)]">No champion: the final was not played.</p>
          )}
          <div className="flex flex-wrap gap-2 text-xs">
            <span className="rounded-full border border-[var(--color-border)] px-2.5 py-1">{oversLabel(t.overs)}</span>
            <span className="flex items-center gap-1 rounded-full border border-[var(--color-border)] px-2.5 py-1"><Users className="h-3 w-3" aria-hidden />{t.registrationCount ?? 0} {(t.registrationCount ?? 0) === 1 ? 'player' : 'players'}</span>
            <span className="flex items-center gap-1 rounded-full border border-[var(--color-border)] px-2.5 py-1"><Calendar className="h-3 w-3" aria-hidden />{formatDate(t.startDate)} – {formatDate(t.endDate)}</span>
          </div>
          <Link
            to={`/tournaments/${t.id}`}
            title="See every round, result and the tournament stats"
            className={buttonVariants({ variant: 'outline', className: 'mt-auto w-full' })}
          >
            View results
          </Link>
        </div>
      </article>
    </motion.div>
  );
}
