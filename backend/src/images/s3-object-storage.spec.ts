import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ImageStorageConfig } from '../config/env.validation.js';
import { ObjectTooLargeError } from './object-storage.js';
import { S3ObjectStorage, s3ClientConfig } from './s3-object-storage.js';

const KEY = 'avatars/0190a000-0000-7000-8000-000000000001/0190a000-0000-4000-8000-0000000000aa.webp';

/** Tiny loopback stand-in for S3 (path style). Records requests; never forwards anything. */
function fakeS3(objects: Map<string, Buffer>, seen: { method: string; url: string; headers: IncomingMessage['headers'] }[]) {
  return createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      const path = decodeURIComponent((req.url ?? '').split('?')[0] ?? '');
      const body = objects.get(path);
      if (req.method === 'PUT') {
        objects.set(path, Buffer.concat(chunks));
        res.writeHead(200).end();
      } else if (req.method === 'DELETE') {
        objects.delete(path);
        res.writeHead(204).end();
      } else if (!body) {
        res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
      } else if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Length': String(body.length) }).end();
      } else {
        const range = /bytes=0-(\d+)/.exec(req.headers.range ?? '');
        const end = range ? Math.min(Number(range[1]), body.length - 1) : body.length - 1;
        res
          .writeHead(range ? 206 : 200, {
            'Content-Length': String(end + 1),
            ...(range ? { 'Content-Range': `bytes 0-${String(end)}/${String(body.length)}` } : {}),
          })
          .end(body.subarray(0, end + 1));
      }
    });
  });
}

describe('S3ObjectStorage (loopback fake, never real AWS)', () => {
  let server: Server;
  let config: ImageStorageConfig;
  const objects = new Map<string, Buffer>();
  const seen: { method: string; url: string; headers: IncomingMessage['headers'] }[] = [];

  beforeAll(async () => {
    server = fakeS3(objects, seen);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    config = {
      enabled: true,
      region: 'eu-north-1',
      publicBucket: 'zz-public-bucket',
      privateBucket: 'zz-private-bucket',
      testEndpoint: `http://127.0.0.1:${String(port)}`,
    };
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => {
        resolve();
      }));
  });

  it('client config: default credential chain in real mode; fixed dummy credentials + path style only in harness mode', () => {
    const real = s3ClientConfig({ ...config, testEndpoint: null });
    expect(real.credentials).toBeUndefined();
    expect(real.endpoint).toBeUndefined();
    expect(real.forcePathStyle).toBeUndefined();
    expect(real.maxAttempts).toBe(3);
    const harness = s3ClientConfig(config);
    expect(harness.endpoint).toBe(config.testEndpoint);
    expect(harness.forcePathStyle).toBe(true);
    expect(harness.credentials).toEqual({ accessKeyId: 'fake-s3-test-harness', secretAccessKey: 'fake-s3-test-harness' });
  });

  it('presigned POST targets the PRIVATE bucket, the exact key and an S3-enforced 1..maxBytes size range', async () => {
    const storage = new S3ObjectStorage(config);
    const { url, fields } = await storage.presignUpload('staging/avatar/x', 5 * 1024 * 1024, 300);
    expect(url).toBe(`${config.testEndpoint ?? ''}/zz-private-bucket`);
    expect(fields.key).toBe('staging/avatar/x');
    const policy = JSON.parse(Buffer.from(fields.Policy ?? '', 'base64').toString('utf8')) as {
      expiration: string;
      conditions: unknown[];
    };
    expect(policy.conditions).toContainEqual(['content-length-range', 1, 5 * 1024 * 1024]);
    expect(policy.conditions).toContainEqual({ bucket: 'zz-private-bucket' });
    expect(policy.conditions).toContainEqual({ key: 'staging/avatar/x' });
    const ttl = new Date(policy.expiration).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(290_000);
    expect(ttl).toBeLessThanOrEqual(300_000);
  });

  it('presigned GET is for the private bucket and expires in five minutes; public URLs are plain', async () => {
    const storage = new S3ObjectStorage(config);
    const signed = new URL(await storage.presignPrivateGet(KEY, 300));
    expect(signed.pathname).toBe(`/zz-private-bucket/${KEY}`);
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(storage.publicUrl('dishes/a/b.webp')).toBe(`${config.testEndpoint ?? ''}/zz-public-bucket/dishes/a/b.webp`);
    expect(new S3ObjectStorage({ ...config, testEndpoint: null }).publicUrl('branding/logo/x.webp')).toBe(
      'https://zz-public-bucket.s3.eu-north-1.amazonaws.com/branding/logo/x.webp',
    );
  });

  it('size / read / write / remove round-trip; reads are range-capped and oversize objects are refused', async () => {
    const storage = new S3ObjectStorage(config);
    expect(await storage.size('PRIVATE', KEY)).toBeNull();
    await storage.write('PRIVATE', KEY, Buffer.from('hello'), 'image/webp', 'private, no-store');
    const put = seen.find((r) => r.method === 'PUT');
    expect(put?.headers['content-type']).toBe('image/webp');
    expect(put?.headers['cache-control']).toBe('private, no-store');
    expect(await storage.size('PRIVATE', KEY)).toBe(5);
    expect((await storage.read('PRIVATE', KEY, 10)).toString()).toBe('hello');
    expect(seen.at(-1)?.headers.range).toBe('bytes=0-10');
    await expect(storage.read('PRIVATE', KEY, 3)).rejects.toBeInstanceOf(ObjectTooLargeError);
    await storage.remove('PRIVATE', KEY);
    expect(await storage.size('PRIVATE', KEY)).toBeNull();
    // Every request went to the loopback fake, path style, with the dummy harness credentials.
    expect(seen.every((r) => r.url.startsWith('/zz-private-bucket/'))).toBe(true);
    expect(seen.every((r) => String(r.headers.authorization).includes('Credential=fake-s3-test-harness/'))).toBe(true);
  });
});
