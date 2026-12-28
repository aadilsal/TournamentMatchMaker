import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { PublicPlayerProfile } from '@vr-tournament/shared';
import { apiGet } from '@/lib/api';
import { ProfileSkeleton } from '@/components/ui/route-fallback';
import { ListSkeleton } from '@/components/ui/skeleton';
import { MapPin, Headset, BarChart3, CalendarDays } from 'lucide-react';
import { API_URL } from '@/lib/config';
import { formatDate } from '@/lib/format';
import { QueryError } from '@/components/ui/query-error';
import { PlayerStatsView } from '@/components/profile/PlayerStatsView';
import { BackButton } from '@/components/ui/back-button';
import type { PlayerAchievements } from '@vr-tournament/shared';
import { AchievementsView } from '@/components/achievements/AchievementsView';
import { ChallengeButton } from '@/components/challenges/ChallengesPanel';
import { useAuthUser } from '@/hooks/useAuthUser';
import { TitleByName } from '@/components/achievements/BadgeArt';

export function PublicProfilePage() {
  const { username } = useParams<{ username: string }>();
  const me = useAuthUser().user;

  const achievements = useQuery({
    queryKey: ['achievements', 'player', username],
    queryFn: () => apiGet<PlayerAchievements>(`/players/${encodeURIComponent(username ?? '')}/achievements`),
    enabled: !!username,
  });
  const { data: profile, isLoading, error, refetch } = useQuery({
    queryKey: ['public-profile', username],
    queryFn: () => apiGet<PublicPlayerProfile>(`/players/${username}`),
    enabled: !!username,
  });

  if (!isLoading && !profile) {
    return (
      <QueryError
        error={error}
        resource="player"
        onRetry={() => refetch()}
        backTo={{ href: '/tournaments', label: 'Back to tournaments' }}
        className="max-w-2xl mx-auto"
      />
    );
  }

  if (isLoading || !profile) {
    return (
      <div className="max-w-4xl mx-auto space-y-8">
        <ProfileSkeleton />
        <ListSkeleton count={4} />
      </div>
    );
  }

  const avatarUrl = profile.hasProfilePicture
    ? `${API_URL}/api/v1/players/${profile.username}/avatar?v=${encodeURIComponent(profile.updatedAt)}`
    : null;

  return (
    <div className="max-w-4xl mx-auto space-y-8">
      <BackButton to="/leaderboards" />
      <div className="flex flex-col sm:flex-row gap-6 items-start">
        <div className="shrink-0">
          {avatarUrl ? (
            <img src={avatarUrl} alt="" className="h-24 w-24 rounded-full object-cover border-2 border-[var(--color-primary)]/30" />
          ) : (
            <div className="h-24 w-24 rounded-full bg-[var(--color-primary)]/15 flex items-center justify-center text-3xl font-bold text-[var(--color-primary)]">
              {profile.username.charAt(0).toUpperCase()}
            </div>
          )}
        </div>
        <div className="flex-1 space-y-2">
          <h1 className="text-3xl font-bold">{profile.username}</h1>
          <TitleByName name={achievements.data?.displayTitle} size="md" />
          <div className="flex flex-wrap gap-3 text-sm text-[var(--color-muted-foreground)]">
            {profile.city && (
              <span className="flex items-center gap-1">
                <MapPin className="h-3.5 w-3.5" />
                {[profile.city, profile.province, profile.country].filter(Boolean).join(', ')}
              </span>
            )}
            <span className="flex items-center gap-1">
              <BarChart3 className="h-3.5 w-3.5" />
              Tier {profile.skillTier}
            </span>
            {profile.hasVrHeadset && (
              <span className="flex items-center gap-1">
                <Headset className="h-3.5 w-3.5" />
                {profile.vrDeviceType ?? 'VR'}
              </span>
            )}
            <span className="flex items-center gap-1">
              <CalendarDays className="h-3.5 w-3.5" />
              Playing since {formatDate(profile.createdAt)}
            </span>
          </div>
          {me?.role === 'player' && me.username !== profile.username && <ChallengeButton username={profile.username} />}
        </div>
      </div>

      <PlayerStatsView username={profile.username} />
      {achievements.data && (
        <section className="space-y-3">
          <h2 className="text-xl font-bold">Badges</h2>
          <AchievementsView data={achievements.data} initialFilter="earned" />
        </section>
      )}
    </div>
  );
}
