import {
  type LogicalBucket,
  type ObjectStorage,
  ObjectMissingError,
  ObjectTooLargeError,
  type PresignedUpload,
} from '../../src/images/object-storage.js';

/** In-memory ObjectStorage for tests (Maintenance Phase 3). Never contacts any network endpoint. */
export class FakeObjectStorage implements ObjectStorage {
  readonly buckets: Record<LogicalBucket, Map<string, { body: Buffer; contentType: string; cacheControl: string }>> = {
    PUBLIC: new Map(),
    PRIVATE: new Map(),
  };
  readonly calls: string[] = [];
  failWrites = 0;
  failRemoves = 0;
  /** Keys whose next delete fails once (targeted failure injection). */
  readonly failRemoveOnce = new Set<string>();
  failPresign = false;
  /** Pretend sizes for HEAD (e.g. an oversized staging object) without allocating the bytes. */
  readonly sizeOverride = new Map<string, number>();

  put(bucket: LogicalBucket, key: string, body: Buffer): void {
    this.buckets[bucket].set(key, { body, contentType: 'application/octet-stream', cacheControl: '' });
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory stand-in for an async interface
  async presignUpload(key: string, maxBytes: number, expiresSeconds: number): Promise<PresignedUpload> {
    this.calls.push(`presignUpload ${key} ${String(maxBytes)} ${String(expiresSeconds)}`);
    if (this.failPresign) throw Object.assign(new Error('signing failed'), { name: 'CredentialsProviderError' });
    return { url: 'http://fake-s3.invalid/private', fields: { key, Policy: 'p', 'X-Amz-Signature': 's' } };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory stand-in for an async interface
  async presignPrivateGet(key: string, expiresSeconds: number): Promise<string> {
    this.calls.push(`presignGet ${key}`);
    return `http://fake-s3.invalid/private/${key}?X-Amz-Expires=${String(expiresSeconds)}&X-Amz-Signature=test`;
  }

  publicUrl(key: string): string {
    return `http://fake-s3.invalid/public/${key}`;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory stand-in for an async interface
  async size(bucket: LogicalBucket, key: string): Promise<number | null> {
    this.calls.push(`size ${bucket} ${key}`);
    const override = this.sizeOverride.get(key);
    if (override !== undefined) return override;
    return this.buckets[bucket].get(key)?.body.length ?? null;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory stand-in for an async interface
  async read(bucket: LogicalBucket, key: string, maxBytes: number): Promise<Buffer> {
    this.calls.push(`read ${bucket} ${key}`);
    const object = this.buckets[bucket].get(key);
    if (!object) throw new ObjectMissingError('missing');
    if (object.body.length > maxBytes) throw new ObjectTooLargeError('too large');
    return Buffer.from(object.body);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory stand-in for an async interface
  async write(bucket: LogicalBucket, key: string, body: Buffer, contentType: string, cacheControl: string): Promise<void> {
    this.calls.push(`write ${bucket} ${key}`);
    if (this.failWrites > 0) {
      this.failWrites -= 1;
      throw Object.assign(new Error('write failed'), { name: 'ServiceUnavailable' });
    }
    this.buckets[bucket].set(key, { body, contentType, cacheControl });
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory stand-in for an async interface
  async remove(bucket: LogicalBucket, key: string): Promise<void> {
    this.calls.push(`remove ${bucket} ${key}`);
    if (this.failRemoveOnce.delete(key) || this.failRemoves > 0) {
      if (this.failRemoves > 0) this.failRemoves -= 1;
      throw Object.assign(new Error('remove failed'), { name: 'ServiceUnavailable' });
    }
    this.buckets[bucket].delete(key);
  }
}
