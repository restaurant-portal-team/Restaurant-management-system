import { useState } from 'react';
import type { PlannedFeature } from '../app/navigation';
import { Card } from '../components/ui/card';
import { PageHeader } from '../components/ui/page-header';
import { EmptyState } from '../components/ui/states';
import { roleLabel, type StaffRole } from '../features/auth/auth-api';
import { useSession } from '../features/auth/use-auth';
import { Avatar } from '../features/images/avatar';
import { ImageUploadPanel } from '../features/images/image-upload-panel';
import { useBranding, useMyProfile } from '../features/images/use-images';
import { BrandMark } from '../layouts/brand';

/** Role landing page. Shows a welcome and an honest empty state until the role's dashboard feature exists. */
export function OverviewPage({ role, feature }: { role: StaffRole; feature: PlannedFeature }) {
  const session = useSession();
  const firstName = session.data?.fullName.split(' ')[0] ?? '';

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow={`${roleLabel(role)} workspace`}
        title={firstName ? `Welcome, ${firstName}` : 'Welcome'}
        description="Use the navigation to move between sections. Live figures appear here once the dashboard is built."
      />
      <EmptyState
        icon="dashboard"
        title={`Dashboard arrives in ${feature.id}`}
        description={`${feature.name}. No figures are shown until they come from real data.`}
      />
    </div>
  );
}

/** Placeholder for a section whose feature is not built yet (decision U2: no fake data). */
export function ComingSoonPage({ title, feature }: { title: string; feature: PlannedFeature }) {
  return (
    <div className="space-y-8">
      <PageHeader title={title} />
      <EmptyState
        title={`Coming in ${feature.id}`}
        description={`This section is delivered by ${feature.id} - ${feature.name}. There is no data to show yet.`}
      />
    </div>
  );
}

/** Logo preview with the Restonex mark as fallback (no logo, or a URL that fails to load). */
function LogoPreview({ url }: { url: string | null }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <span className="grid size-24 place-items-center overflow-hidden rounded-2xl border border-line bg-surface-sunken sm:size-28">
      {url !== null && url !== failedUrl ? (
        <img
          src={url}
          alt=""
          className="size-full object-contain p-2"
          referrerPolicy="no-referrer"
          onError={() => {
            setFailedUrl(url);
          }}
        />
      ) : (
        <BrandMark className="size-12" />
      )}
    </span>
  );
}

/**
 * My Profile (Owner "Settings", Kitchen and Waiter "My Profile"). Account details come from GET /auth/me; the picture
 * (Maintenance Phase 3, decision D2) from GET /me/profile. The Owner also manages the restaurant logo here (D1).
 */
export function ProfilePage({ title }: { title: string }) {
  const session = useSession();
  const user = session.data;
  const profile = useMyProfile();
  const branding = useBranding();
  const enabled = profile.data?.imageUploadsEnabled ?? false;
  const avatarUrl = profile.data?.avatar?.url ?? null;
  const logoUrl = branding.data?.logoUrl ?? null;

  return (
    <div className="space-y-8">
      <PageHeader title={title} description="Your staff account. Contact the owner to change your role or email." />
      {user ? (
        <div className="grid max-w-3xl gap-6">
          <Card className="animate-fade-up">
            <h2 className="font-display text-lg font-semibold">Profile picture</h2>
            <p className="mt-1 text-sm text-ink-muted">Shown beside your name in the portal. Only staff can see it.</p>
            <ImageUploadPanel
              className="mt-5"
              target={{ kind: 'avatar' }}
              hasImage={avatarUrl !== null}
              enabled={enabled}
              label="profile picture"
            >
              {(preview) => <Avatar name={user.fullName} seed={user.id} url={preview ?? avatarUrl} size="lg" />}
            </ImageUploadPanel>
            {profile.isError ? (
              <p className="mt-3 text-sm text-ink-muted">Your picture could not be loaded right now. Initials are shown instead.</p>
            ) : null}
          </Card>

          <Card className="animate-fade-up">
            <h2 className="font-display text-lg font-semibold">Account</h2>
            <dl className="mt-5 grid gap-5 sm:grid-cols-[8rem_1fr]">
              <dt className="text-sm text-ink-muted">Full name</dt>
              <dd className="font-medium">{user.fullName}</dd>
              <dt className="text-sm text-ink-muted">Email</dt>
              <dd className="font-medium break-all">{user.email}</dd>
              <dt className="text-sm text-ink-muted">Role</dt>
              <dd className="font-medium">{roleLabel(user.role)}</dd>
            </dl>
          </Card>

          {user.role === 'OWNER' ? (
            <Card className="animate-fade-up">
              <h2 className="font-display text-lg font-semibold">Restaurant logo</h2>
              <p className="mt-1 text-sm text-ink-muted">
                Shown in the customer menu and staff headers. Without a logo the Restonex mark is used.
              </p>
              <ImageUploadPanel
                className="mt-5"
                target={{ kind: 'logo' }}
                hasImage={logoUrl !== null}
                enabled={enabled}
                label="logo"
                hint="JPG, PNG or WebP, up to 5 MB. A square or wide logo on a transparent background works best."
              >
                {(preview) => <LogoPreview url={preview ?? logoUrl} />}
              </ImageUploadPanel>
            </Card>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
