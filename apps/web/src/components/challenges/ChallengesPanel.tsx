import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_OVERS, OVERS_PRESETS, oversLabel, timeLeft, type Challenge } from '@vr-tournament/shared';
import { Swords } from 'lucide-react';
import { apiGet, apiPost, getUserErrorMessage } from '@/lib/api';
import { ApiClientError } from '@/lib/user-messages';
import { useSocketEvent } from '@/hooks/useSocket';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';

const CHALLENGES_KEY = ['challenges'];
const FINISHED_SHOWN = 3;
const FIELD = 'h-10 rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-3 text-sm';

function useSendChallenge(onSent?: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { username: string; overs: number }) => apiPost<Challenge>('/challenges', input),
    onSuccess: (c) => {
      void queryClient.invalidateQueries({ queryKey: CHALLENGES_KEY });
      toast.success(`Challenge sent to ${c.opponent}.`);
      onSent?.();
    },
    onError: (err) =>
      toast.error(err instanceof ApiClientError && err.code === 'NOT_FOUND' ? 'No player has that username.' : getUserErrorMessage(err)),
  });
}

function OversSelect({ value, onChange }: { value: number; onChange: (overs: number) => void }) {
  return (
    <select aria-label="Overs" className={FIELD} value={value} onChange={(e) => onChange(Number(e.target.value))}>
      {OVERS_PRESETS.map((o) => (
        <option key={o} value={o}>
          {oversLabel(o)}
        </option>
      ))}
    </select>
  );
}

/** "Challenge" on another player's profile. */
export function ChallengeButton({ username }: { username: string }) {
  const [open, setOpen] = useState(false);
  const [overs, setOvers] = useState<number>(DEFAULT_OVERS);
  const send = useSendChallenge(() => setOpen(false));
  if (!open) {
    return (
      <Button className="gap-1.5" onClick={() => setOpen(true)} tooltip="Play a friendly match that does not affect rankings">
        <Swords className="h-4 w-4" aria-hidden /> Challenge
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <OversSelect value={overs} onChange={setOvers} />
      <Button onClick={() => send.mutate({ username, overs })} disabled={send.isPending}>
        {send.isPending ? 'Sending…' : 'Send challenge'}
      </Button>
      <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
    </div>
  );
}

/** Friendly one-on-one matches: send one, answer one, and see how they ended. */
export function ChallengesPanel() {
  const queryClient = useQueryClient();
  const [username, setUsername] = useState('');
  const [overs, setOvers] = useState<number>(DEFAULT_OVERS);
  const challenges = useQuery({ queryKey: CHALLENGES_KEY, queryFn: () => apiGet<Challenge[]>('/challenges'), refetchInterval: 30_000 });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: CHALLENGES_KEY });
  useSocketEvent('match:updated', refresh);
  useSocketEvent('notification:new', refresh);

  const send = useSendChallenge(() => setUsername(''));
  const answer = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'accept' | 'decline' | 'cancel' }) => apiPost<Challenge>(`/challenges/${id}/${action}`, {}),
    onSettled: refresh,
    onError: (err) => toast.error(getUserErrorMessage(err)),
  });

  const onSend = (e: FormEvent) => {
    e.preventDefault();
    if (username.trim()) send.mutate({ username: username.trim(), overs });
  };

  const all = challenges.data ?? [];
  const open = all.filter((c) => c.status === 'pending' || c.status === 'ready');
  const finished = all.filter((c) => c.status === 'finished').slice(0, FINISHED_SHOWN);

  return (
    <section aria-label="Challenges" className="space-y-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <Swords className="h-5 w-5 text-[var(--color-primary)]" aria-hidden /> Challenges
        </h2>
        <p className="text-sm text-[var(--color-muted-foreground)]">Friendly matches against one player. They never change your ranking.</p>
      </div>

      <form onSubmit={onSend} className="flex flex-wrap gap-2">
        <input
          aria-label="Player's username"
          placeholder="Player's username"
          className={`${FIELD} w-full min-w-0 sm:w-auto sm:flex-1`}
          value={username}
          maxLength={50}
          autoComplete="off"
          onChange={(e) => setUsername(e.target.value)}
        />
        <OversSelect value={overs} onChange={setOvers} />
        <Button type="submit" disabled={send.isPending || !username.trim()}>
          {send.isPending ? 'Sending…' : 'Challenge'}
        </Button>
      </form>

      {challenges.isError && <p className="text-sm text-[var(--color-destructive)]">Couldn’t load your challenges. Reload to try again.</p>}
      {open.length + finished.length > 0 && (
        <ul className="divide-y divide-[var(--color-border)]">
          {[...open, ...finished].map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
              <div className="min-w-0">
                <p className="font-medium">
                  vs <Link to={`/players/${encodeURIComponent(c.opponent)}`} className="hover:underline">{c.opponent}</Link>
                </p>
                <p className="text-xs text-[var(--color-muted-foreground)]">{describe(c)}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {c.status === 'pending' && c.direction === 'received' && (
                  <>
                    <Button size="sm" disabled={answer.isPending} onClick={() => answer.mutate({ id: c.id, action: 'accept' })}>Accept</Button>
                    <Button size="sm" variant="outline" disabled={answer.isPending} onClick={() => answer.mutate({ id: c.id, action: 'decline' })}>Decline</Button>
                  </>
                )}
                {c.status === 'pending' && c.direction === 'sent' && (
                  <Button size="sm" variant="outline" disabled={answer.isPending} onClick={() => answer.mutate({ id: c.id, action: 'cancel' })}>Cancel</Button>
                )}
                {c.status === 'ready' && <Badge variant={c.myTurn ? 'success' : 'info'}>{c.myTurn ? 'Your turn' : 'Waiting for them'}</Badge>}
                {c.status === 'finished' && <Badge variant={c.result === 'won' ? 'success' : 'neutral'}>{c.result === 'won' ? 'Won' : 'Lost'}</Badge>}
                {c.matchId && (
                  <Link to={`/matches/${c.matchId}/live`} title="Open the ball-by-ball scorecard" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                    Scorecard
                  </Link>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function describe(c: Challenge): string {
  const format = oversLabel(c.overs);
  if (c.status === 'finished') return `${c.myScore ?? '–'} – ${c.opponentScore ?? '–'} · ${format}`;
  const left = timeLeft(c.expiresAt);
  if (c.status === 'pending') return `${format} · ${c.direction === 'sent' ? 'waiting for an answer' : 'wants to play you'} · ${left} left`;
  if (c.myTurn && c.opponentScore != null) return `Chase ${c.opponentScore + 1} to win · ${format} · ${left} left`;
  if (c.myTurn) return `Play it in the Quest app · ${format} · ${left} left`;
  return `You scored ${c.myScore} · ${format} · ${left} left`;
}
