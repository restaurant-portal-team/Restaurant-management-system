/**
 * Maintenance Phase 3 image routes (e2e, no database, no network): authentication, RBAC, Origin/CSRF protection,
 * parameter validation, that /me routes always target the session user (no IDOR surface), no-store caching, and
 * disabled mode (image management off -> 503, null URLs, no storage client).
 */
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { SESSION_COOKIE } from '../src/auth/auth.constants.js';
import { hashPassword } from '../src/auth/password.js';
import { ImageUploadsService } from '../src/images/image-uploads.service.js';
import { OBJECT_STORAGE } from '../src/images/object-storage.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const COOK_ID = '0190a000-0000-7000-8000-000000000002';
const WAITER_ID = '0190a000-0000-7000-8000-000000000003';
const DISH_ID = '0190a000-0000-7000-8000-0000000000d1';
const UPLOAD_ID = '0190a000-0000-7000-8000-0000000000u1'.replace('u', 'a');
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
});

async function buildApp(stub?: Partial<ImageUploadsService>): Promise<INestApplication<App>> {
  const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
  const staff = createFakeStaffDb([
    fakeUser({ id: OWNER_ID, role: 'OWNER', email: 'owner@example.com', ...active }),
    fakeUser({ id: COOK_ID, role: 'KITCHEN_STAFF', email: 'cook@example.com', ...active }),
    fakeUser({ id: WAITER_ID, role: 'WAITER', email: 'waiter@example.com', ...active }),
  ]);
  const combined = Object.assign(staff, {
    restaurantSettings: { findUnique: () => Promise.resolve({ logoKey: null }) },
  });
  let builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(combined);
  if (stub) builder = builder.overrideProvider(ImageUploadsService).useValue(stub);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>();
  configureApp(app);
  await app.init();
  return app;
}

async function login(app: INestApplication<App>, email: string): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .set('Origin', ORIGIN)
    .send({ email, password: PASSWORD })
    .expect(200);
  const cookies = res.headers['set-cookie'] as unknown as string[];
  return cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.split(';')[0] ?? '';
}

describe('Maintenance Phase 3 images (e2e): disabled mode', () => {
  let app: INestApplication<App>;
  beforeAll(async () => {
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('has no storage client when S3_IMAGE_MANAGEMENT_ENABLED is not true', () => {
    expect(app.get(OBJECT_STORAGE)).toBeNull();
    expect(app.get(ImageUploadsService).enabled).toBe(false);
  });

  it('profile works and reports uploads disabled; upload/remove answer 503 without detail', async () => {
    const cookie = await login(app, 'cook@example.com');
    const http = () => request(app.getHttpServer());
    const profile = await http().get('/api/v1/me/profile').set('Cookie', cookie).expect(200);
    expect(profile.headers['cache-control']).toBe('no-store');
    expect(profile.body).toEqual({
      profile: { id: COOK_ID, fullName: expect.any(String) as unknown, email: 'cook@example.com', role: 'KITCHEN_STAFF', avatar: null },
      imageUploadsEnabled: false,
    });
    expect(JSON.stringify(profile.body)).not.toMatch(/password|hash|session/i);
    const intent = await http().post('/api/v1/me/avatar/uploads').set('Cookie', cookie).set('Origin', ORIGIN).expect(503);
    // 5xx details are never echoed (AllExceptionsFilter); the page learns the mode from imageUploadsEnabled instead.
    expect(intent.body.message).toBe('Service Unavailable');
    await http().delete('/api/v1/me/avatar').set('Cookie', cookie).set('Origin', ORIGIN).expect(503);
  });

  it('public branding works without a session and returns only a null logo URL', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/branding').expect(200);
    expect(res.body).toEqual({ logoUrl: null });
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('Maintenance Phase 3 images (e2e): access control', () => {
  let app: INestApplication<App>;
  const calls: { method: string; target: unknown; uploadId?: string; actor: string }[] = [];
  const view = { url: 'http://fake-s3.invalid/x.webp', expiresAt: null };
  const stub: Partial<ImageUploadsService> = {
    enabled: true,
    privateView: () => Promise.resolve(null),
    publicUrl: () => null,
    createIntent: (target, actor) => {
      calls.push({ method: 'intent', target, actor: actor.id });
      return Promise.resolve({ uploadId: UPLOAD_ID, upload: { url: 'u', fields: {} }, maxBytes: 1, expiresAt: 'x' });
    },
    confirm: (target, uploadId, actor) => {
      calls.push({ method: 'confirm', target, uploadId, actor: actor.id });
      return Promise.resolve({ image: view });
    },
    remove: (target, actor) => {
      calls.push({ method: 'remove', target, actor: actor.id });
      return Promise.resolve();
    },
  };
  let owner: string;
  let cook: string;
  let waiter: string;
  const http = () => request(app.getHttpServer());

  // A fresh application per test: the upload throttle (10 per minute) would otherwise interfere across tests.
  beforeEach(async () => {
    calls.length = 0;
    app = await buildApp(stub);
    owner = await login(app, 'owner@example.com');
    cook = await login(app, 'cook@example.com');
    waiter = await login(app, 'waiter@example.com');
  });
  afterEach(async () => {
    await app.close();
  });

  const routes: [string, string][] = [
    ['get', '/api/v1/me/profile'],
    ['post', '/api/v1/me/avatar/uploads'],
    ['post', `/api/v1/me/avatar/uploads/${UPLOAD_ID}/confirm`],
    ['delete', '/api/v1/me/avatar'],
    ['post', `/api/v1/menu-items/${DISH_ID}/image/uploads`],
    ['post', `/api/v1/menu-items/${DISH_ID}/image/uploads/${UPLOAD_ID}/confirm`],
    ['delete', `/api/v1/menu-items/${DISH_ID}/image`],
    ['post', '/api/v1/settings/logo/uploads'],
    ['post', `/api/v1/settings/logo/uploads/${UPLOAD_ID}/confirm`],
    ['delete', '/api/v1/settings/logo'],
  ];
  const send = (method: string, path: string, cookie?: string, origin: string | null = ORIGIN) => {
    const agent = http() as unknown as Record<string, ((p: string) => request.Test) | undefined>;
    const open = agent[method];
    if (!open) throw new Error(`unknown method ${method}`);
    let r = open.call(agent, path);
    if (cookie) r = r.set('Cookie', cookie);
    if (origin !== null && method !== 'get') r = r.set('Origin', origin);
    return r;
  };

  it.each(routes)('%s %s requires a session (401)', async (method, path) => {
    await send(method, path).expect(401);
    expect(calls).toEqual([]);
  });

  it.each(routes.filter(([, p]) => !p.includes('/me/')))('%s %s is Owner-only (Kitchen and Waiter get 403)', async (m, p) => {
    await send(m, p, cook).expect(403);
    await send(m, p, waiter).expect(403);
    expect(calls).toEqual([]);
    expect([200, 201, 204]).toContain((await send(m, p, owner)).status);
  });

  it('every role manages ONLY its own picture: /me routes always target the session user', async () => {
    for (const cookie of [owner, cook, waiter]) {
      await send('post', '/api/v1/me/avatar/uploads', cookie).expect(201);
      // An attempt to smuggle another target in the body is ignored.
      await send('post', `/api/v1/me/avatar/uploads/${UPLOAD_ID}/confirm`, cookie)
        .send({ targetId: OWNER_ID, userId: OWNER_ID, kind: 'LOGO' })
        .expect(200);
      await send('delete', '/api/v1/me/avatar', cookie).expect(204);
    }
    expect(calls.every((c) => (c.target as { targetId: string }).targetId === c.actor)).toBe(true);
    expect(calls.every((c) => (c.target as { kind: string }).kind === 'AVATAR')).toBe(true);
    expect(calls.map((c) => c.actor)).toEqual([OWNER_ID, OWNER_ID, OWNER_ID, COOK_ID, COOK_ID, COOK_ID, WAITER_ID, WAITER_ID, WAITER_ID]);
  });

  it('mutations need the allowed Origin (CSRF): missing or foreign Origin -> 403', async () => {
    for (const [method, path] of routes.filter(([m]) => m !== 'get')) {
      await send(method, path, owner, null).expect(403);
      await send(method, path, owner, 'https://evil.example').expect(403);
    }
    expect(calls).toEqual([]);
  });

  it('rejects malformed ids (400) before the service is called', async () => {
    await send('post', '/api/v1/me/avatar/uploads/not-a-uuid/confirm', owner).expect(400);
    await send('post', '/api/v1/menu-items/1%20OR%201=1/image/uploads', owner).expect(400);
    await send('delete', "/api/v1/menu-items/'%3B--/image", owner).expect(400);
    expect(calls).toEqual([]);
  });

  it('responses are no-store and the confirm answer contains only the image view', async () => {
    const res = await send('post', `/api/v1/menu-items/${DISH_ID}/image/uploads/${UPLOAD_ID}/confirm`, owner).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ image: view });
    expect(calls[0]).toEqual({ method: 'confirm', target: { kind: 'DISH', targetId: DISH_ID }, uploadId: UPLOAD_ID, actor: OWNER_ID });
  });
});
