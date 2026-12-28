import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { loadStripe } from '@stripe/stripe-js';
import { Elements, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
import type { BuybackCheckoutSession, BuybackProgress, Tournament } from '@vr-tournament/shared';
import { apiGet, apiPost } from '@/lib/api';
import { getUserErrorMessage } from '@/lib/user-messages';
import { LIVE_QUERY_KEYS } from '@/lib/query-keys';
import { Button } from '@/components/ui/button';
import { CheckCircle2, Heart } from 'lucide-react';
import { formatMoneyCents } from '@/lib/format';

const publishableKey = import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY || 'pk_test_sample_change_me';
const stripeConfigured =
  !!publishableKey && !publishableKey.includes('sample') && publishableKey.startsWith('pk_');
const stripePromise = stripeConfigured ? loadStripe(publishableKey) : null;

interface BuybackButtonProps {
  tournamentId: string;
  tournament: Tournament;
  matchId?: string;
  onSuccess?: () => void;
}

function BuybackPaymentForm({
  onSuccess,
  onCancel,
}: {
  onSuccess: () => void;
  onCancel: () => void;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [error, setError] = useState('');
  const [paying, setPaying] = useState(false);

  const handlePay = async () => {
    if (!stripe || !elements) return;
    setPaying(true);
    setError('');
    const { error: submitError } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: window.location.href },
      redirect: 'if_required',
    });
    setPaying(false);
    if (submitError) {
      setError(submitError.message ?? 'Payment failed');
      return;
    }
    onSuccess();
  };

  return (
    <div className="space-y-3 rounded-lg border border-[var(--color-border)] p-4">
      <PaymentElement />
      {error && <p className="text-xs text-[var(--color-destructive)]">{error}</p>}
      <div className="flex gap-2">
        <Button onClick={handlePay} disabled={!stripe || paying} className="flex-1 gap-2">
          <Heart className="h-4 w-4" />
          {paying ? 'Processing…' : 'Pay & buy back'}
        </Button>
        <Button variant="outline" onClick={onCancel} disabled={paying}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** After paying: waits for the server to put the player back in, and says what happened. */
function BuybackConfirmation({ tournamentId, buybackId, onConfirmed }: { tournamentId: string; buybackId: string; onConfirmed: () => void }) {
  const queryClient = useQueryClient();
  const [waited, setWaited] = useState(false);
  const progress = useQuery({
    queryKey: ['buyback-progress', buybackId],
    queryFn: () => apiGet<BuybackProgress>(`/tournaments/${tournamentId}/buyback/${buybackId}`),
    refetchInterval: (q) => (q.state.data?.status === 'completed' || q.state.data?.refunded ? false : waited ? 15_000 : 2_000),
  });
  const done = progress.data?.status === 'completed';
  const refunded = !!progress.data?.refunded;

  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 30_000);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!done || refunded) return;
    void queryClient.invalidateQueries({ queryKey: ['tournament-participant'] });
    void queryClient.invalidateQueries({ queryKey: LIVE_QUERY_KEYS.matchmakingStatus });
    void queryClient.invalidateQueries({ queryKey: LIVE_QUERY_KEYS.matches });
    onConfirmed();
    // onConfirmed is a new function each render; the confirmation happens once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done, refunded]);

  return (
    <p role="status" className="flex items-start gap-2 rounded-lg border border-[var(--color-primary)]/30 bg-[var(--color-primary)]/5 p-3 text-sm">
      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-primary)]" aria-hidden />
      {refunded
        ? 'The round closed before your payment arrived, so you were not put back in. Your money is being refunded.'
        : done
          ? 'You’re back in! Your next opponent is drawn when round 2 starts.'
          : waited
            ? 'Payment received. Confirming your place is taking longer than usual. You don’t need to pay again.'
            : 'Payment received, confirming your place…'}
    </p>
  );
}

export function BuybackButton({ tournamentId, tournament, matchId, onSuccess }: BuybackButtonProps) {
  const [session, setSession] = useState<BuybackCheckoutSession | null>(null);
  const [paid, setPaid] = useState(false);

  const checkout = useMutation({
    mutationFn: () =>
      apiPost<BuybackCheckoutSession>(`/tournaments/${tournamentId}/buyback/checkout`, matchId ? { matchId } : {}),
    onSuccess: setSession,
  });

  const price = formatMoneyCents(tournament.buybackPriceCents);

  if (!stripeConfigured || !stripePromise) {
    return (
      <p className="text-xs text-[var(--color-muted-foreground)]">
        Online buybacks aren&rsquo;t available right now. Please try again later or ask the tournament organiser.
      </p>
    );
  }

  if (paid && session) {
    return <BuybackConfirmation tournamentId={tournamentId} buybackId={session.buybackId} onConfirmed={() => onSuccess?.()} />;
  }

  if (session) {
    return (
      <Elements stripe={stripePromise} options={{ clientSecret: session.clientSecret }}>
        <BuybackPaymentForm
          onSuccess={() => setPaid(true)}
          onCancel={() => setSession(null)}
        />
      </Elements>
    );
  }

  return (
    <div className="space-y-2">
      <Button
        onClick={() => checkout.mutate()}
        disabled={checkout.isPending}
        className="gap-2"
        variant="outline"
      >
        <Heart className="h-4 w-4 text-[var(--color-primary)]" />
        {checkout.isPending ? 'Preparing payment…' : `Buy back a life — ${price}`}
      </Button>
      {checkout.isError && (
        <p className="text-xs text-[var(--color-destructive)]">{getUserErrorMessage(checkout.error)}</p>
      )}
    </div>
  );
}
