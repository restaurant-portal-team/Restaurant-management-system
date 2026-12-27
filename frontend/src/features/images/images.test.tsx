import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COOK, mockApi, OWNER, signedInAs } from '../../test/mock-api';
import { renderRoute } from '../../test/render-route';
import { Avatar } from './avatar';
import { imageFileProblem, parseImageUrl } from './image-url';
import { AVATAR_COLORS, avatarColor, initialsOf } from './initials';

type Fetch = ReturnType<typeof mockApi>;
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : input.toString());
const callsTo = (calls: Fetch, method: string, path: string) =>
  calls.mock.calls.filter(([url, init]) => (init?.method ?? 'GET') === method && urlOf(url).endsWith(path));

const AVATAR_URL = 'https://private.example.test/avatars/u-cook/a.webp?X-Amz-Expires=300&X-Amz-Signature=x';
const profile = (user: { id: string; fullName: string; email: string; role: string }, avatar: string | null, enabled = true) => ({
  'GET /me/profile': () => ({
    status: 200,
    body: {
      profile: { ...user, avatar: avatar ? { url: avatar, expiresAt: '2026-12-25T10:05:00.000Z' } : null },
      imageUploadsEnabled: enabled,
    },
  }),
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('initials and colours (Maintenance Phase 3)', () => {
  it.each([
    ['Zainab Mujahid', 'ZM'],
    ['Mahnoor Ali', 'MA'],
    ['Sara', 'S'],
    ['  ayesha   bibi  khan ', 'AK'],
    ['Élodie Ångström', 'ÉÅ'],
    ['زینب مجاہد', 'زم'],
    ['😀 Smile', '😀S'],
    ['', '?'],
  ])('%s -> %s', (name, expected) => {
    expect(initialsOf(name)).toBe(expected);
  });

  it('keeps a combining sequence whole (e + U+0301)', () => {
    expect(initialsOf('e\u0301mile Zola')).toBe('ÉZ');
  });

  it('colour is deterministic per seed and always from the AA-contrast palette', () => {
    expect(avatarColor('u-1')).toBe(avatarColor('u-1'));
    const seen = new Set(Array.from({ length: 50 }, (_, i) => avatarColor(`user-${String(i)}`)));
    expect(seen.size).toBeGreaterThan(3);
    for (const c of seen) expect(AVATAR_COLORS).toContain(c);
  });
});

describe('image URL and file checks', () => {
  it('accepts only absolute http(s) URLs without credentials', () => {
    expect(parseImageUrl('https://bucket.s3.eu-north-1.amazonaws.com/dishes/a/b.webp')).toContain('https://');
    expect(parseImageUrl('http://127.0.0.1:9000/b/k.webp')).not.toBeNull();
    for (const bad of ['javascript:alert(1)', 'data:image/svg+xml,<svg/>', '/relative.webp', 'https://u:p@x.test/a', '', 7, null, undefined]) {
      expect(parseImageUrl(bad)).toBeNull();
    }
  });

  it('rejects wrong types, empty and oversized files before uploading', () => {
    expect(imageFileProblem(new File(['x'], 'a.svg', { type: 'image/svg+xml' }))).toMatch(/JPG, PNG or WebP/);
    expect(imageFileProblem(new File(['x'], 'a.gif', { type: 'image/gif' }))).toMatch(/JPG, PNG or WebP/);
    expect(imageFileProblem(new File([], 'a.png', { type: 'image/png' }))).toMatch(/empty/);
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'a.jpg', { type: 'image/jpeg' });
    expect(imageFileProblem(big)).toMatch(/5 MB/);
    expect(imageFileProblem(new File(['x'], 'a.webp', { type: 'image/webp' }))).toBeNull();
  });
});

describe('Avatar component', () => {
  it('shows initials without a picture and falls back to initials when the image fails', () => {
    const { container, rerender } = render(<Avatar name="Zainab Mujahid" seed="u1" url={null} />);
    expect(container).toHaveTextContent('ZM');
    rerender(<Avatar name="Zainab Mujahid" seed="u1" url="https://x.test/a.webp" />);
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    if (img) fireEvent.error(img);
    expect(container.querySelector('img')).toBeNull();
    expect(container).toHaveTextContent('ZM');
    // A refreshed (new) URL is tried again.
    rerender(<Avatar name="Zainab Mujahid" seed="u1" url="https://x.test/b.webp" />);
    expect(container.querySelector('img')).not.toBeNull();
  });
});

describe('My Profile page', () => {
  it('Kitchen: picture section with initials, account details, no logo section', async () => {
    mockApi({ ...signedInAs(COOK), ...profile(COOK, null) });
    renderRoute('/kitchen/profile');
    await screen.findByRole('heading', { level: 2, name: 'Profile picture' });
    expect(await screen.findByRole('button', { name: 'Upload profile picture' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Restaurant logo' })).not.toBeInTheDocument();
    expect(screen.getByText(COOK.email)).toBeInTheDocument();
    expect(screen.getAllByText('BA').length).toBeGreaterThan(0);
  });

  it('header shows the signed-in user avatar once loaded; Replace and Remove appear when a picture exists', async () => {
    mockApi({ ...signedInAs(COOK), ...profile(COOK, AVATAR_URL) });
    const { container } = renderRoute('/kitchen/profile');
    expect(await screen.findByRole('button', { name: 'Replace profile picture' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
    await waitFor(() => {
      expect(container.querySelectorAll(`img[src="${AVATAR_URL}"]`).length).toBeGreaterThanOrEqual(2);
    });
    const header = screen.getByRole('link', { name: /Go to my workspace/ });
    expect(within(header).queryByText('BA') ?? header.querySelector('img')).not.toBeNull();
  });

  it('disabled mode: explains that uploads are off and offers no upload button', async () => {
    mockApi({ ...signedInAs(COOK), ...profile(COOK, null, false) });
    renderRoute('/kitchen/profile');
    expect(await screen.findByText('Image uploads are not enabled on this server yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Upload profile picture/ })).not.toBeInTheDocument();
  });

  it('rejects an SVG in the browser with an accessible message and sends nothing', async () => {
    const calls = mockApi({ ...signedInAs(COOK), ...profile(COOK, null) });
    const { container } = renderRoute('/kitchen/profile');
    await screen.findByRole('button', { name: 'Upload profile picture' });
    const input = container.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) throw new Error('no file input');
    expect(input.accept).toBe('image/jpeg,image/png,image/webp');
    fireEvent.change(input, { target: { files: [new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a JPG, PNG or WebP image.');
    expect(callsTo(calls, 'POST', '/me/avatar/uploads')).toHaveLength(0);
  });

  it('upload: preview, direct POST to storage (fields first, no cookies), confirm, then refresh', async () => {
    let avatar: string | null = null;
    const calls = mockApi({
      ...signedInAs(COOK),
      'GET /me/profile': () => profile(COOK, avatar)['GET /me/profile'](),
      'POST /me/avatar/uploads': () => ({
        status: 201,
        body: {
          uploadId: '0190a000-0000-7000-8000-0000000000aa',
          upload: { url: 'https://private.example.test/bucket', fields: { key: 'staging/avatar/x', Policy: 'p' } },
          maxBytes: 5242880,
          expiresAt: '2026-12-25T10:05:00.000Z',
        },
      }),
      'POST /me/avatar/uploads/0190a000-0000-7000-8000-0000000000aa/confirm': () => {
        avatar = AVATAR_URL;
        return { status: 200, body: { avatar: { url: AVATAR_URL, expiresAt: null } } };
      },
    });
    const sent: { url: string; body: FormData; credentials: boolean }[] = [];
    class FakeXhr {
      upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
      status = 0;
      timeout = 0;
      withCredentials = false;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      private url = '';
      open(_method: string, url: string) {
        this.url = url;
      }
      abort() {
        this.onabort?.();
      }
      send(body: FormData) {
        sent.push({ url: this.url, body, credentials: this.withCredentials });
        this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 } as ProgressEvent);
        this.status = 204;
        setTimeout(() => this.onload?.(), 0);
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:preview', revokeObjectURL: () => undefined }));

    const { container } = renderRoute('/kitchen/profile');
    await screen.findByRole('button', { name: 'Upload profile picture' });
    const input = container.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) throw new Error('no file input');
    fireEvent.change(input, { target: { files: [new File(['jpeg-bytes'], 'me.jpg', { type: 'image/jpeg' })] } });
    expect(container.querySelector('img[src="blob:preview"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save profile picture' }));
    expect(await screen.findByText('Your profile picture was updated.')).toBeInTheDocument();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('https://private.example.test/bucket');
    expect(sent[0]?.credentials).toBe(false);
    const keys = [...(sent[0]?.body.keys() ?? [])];
    // Send only the signed form fields, followed by the file.
    expect(keys).toEqual(['key', 'Policy', 'file']);
    expect(callsTo(calls, 'POST', '/confirm')).toHaveLength(1);
    await waitFor(() => {
      expect(container.querySelector(`img[src="${AVATAR_URL}"]`)).not.toBeNull();
    });
    expect(await screen.findByRole('button', { name: 'Replace profile picture' })).toBeInTheDocument();
  });

  it('Owner Settings: also manages the restaurant logo; remove asks for confirmation inline', async () => {
    const calls = mockApi({
      ...signedInAs(OWNER),
      ...profile(OWNER, null),
      'GET /branding': () => ({ status: 200, body: { logoUrl: 'https://public.example.test/branding/logo/l.webp' } }),
      'DELETE /settings/logo': () => ({ status: 204 }),
    });
    renderRoute('/owner/settings');
    await screen.findByRole('heading', { level: 2, name: 'Restaurant logo' });
    expect(await screen.findByRole('button', { name: 'Replace logo' })).toBeInTheDocument();
    const removes = screen.getAllByRole('button', { name: 'Remove' });
    const logoRemove = removes.at(-1);
    if (!logoRemove) throw new Error('no remove button');
    fireEvent.click(logoRemove);
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove' }));
    expect(await screen.findByText('The logo was removed.')).toBeInTheDocument();
    expect(callsTo(calls, 'DELETE', '/settings/logo')).toHaveLength(1);
  });
});
