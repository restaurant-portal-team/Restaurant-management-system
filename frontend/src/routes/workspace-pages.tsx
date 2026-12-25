import { useState } from 'react';
import { Card } from '../components/ui/card';
import { PageHeader } from '../components/ui/page-header';
import { roleLabel } from '../features/auth/auth-api';
import { useSession } from '../features/auth/use-auth';
import { Avatar } from '../features/images/avatar';
import { ImageUploadPanel } from '../features/images/image-upload-panel';
import { useBranding, useMyProfile } from '../features/images/use-images';
import { BrandMark } from '../layouts/brand';

/** Logo preview with the Restonex mark as fallback (no logo, or a URL that fails to load). */
function LogoPreview({ url }: { url: string | null }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <span className="grid size-20 place-items-center overflow-hidden rounded-xl border border-line bg-surface-sunken sm:size-24">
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
        <BrandMark className="size-10" />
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
    <div className="space-y-5">
      <PageHeader title={title} description="Your staff account. Contact the owner to change your role or email." />
      {user ? (
        <div className="grid max-w-5xl grid-cols-1 gap-4 lg:grid-cols-2">
          <Card className="animate-fade-up">
            <h2 className="text-[0.9375rem] font-semibold">Profile picture</h2>
            <p className="mt-0.5 text-xs text-ink-muted">Shown beside your name in the portal. Only staff can see it.</p>
            <ImageUploadPanel
              className="mt-4"
              target={{ kind: 'avatar' }}
              hasImage={avatarUrl !== null}
              enabled={enabled}
              label="profile picture"
            >
              {(preview) => <Avatar name={user.fullName} seed={user.id} url={preview ?? avatarUrl} size="lg" />}
            </ImageUploadPanel>
            {profile.isError ? (
              <p className="mt-3 text-xs text-ink-muted">Your picture could not be loaded right now. Initials are shown instead.</p>
            ) : null}
          </Card>

          <Card className="animate-fade-up">
            <h2 className="text-[0.9375rem] font-semibold">Account</h2>
            <dl className="mt-4 grid gap-x-4 gap-y-1 text-[0.8125rem] sm:grid-cols-[7rem_1fr] sm:gap-y-3">
              <dt className="text-ink-muted">Full name</dt>
              <dd className="mb-2 font-medium sm:mb-0">{user.fullName}</dd>
              <dt className="text-ink-muted">Email</dt>
              <dd className="mb-2 font-medium break-all sm:mb-0">{user.email}</dd>
              <dt className="text-ink-muted">Role</dt>
              <dd className="font-medium">{roleLabel(user.role)}</dd>
            </dl>
          </Card>

          {user.role === 'OWNER' ? (
            <Card className="animate-fade-up">
              <h2 className="text-[0.9375rem] font-semibold">Restaurant logo</h2>
              <p className="mt-0.5 text-xs text-ink-muted">
                Shown in the customer menu and staff headers. Without a logo the Restonex mark is used.
              </p>
              <ImageUploadPanel
                className="mt-4"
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
