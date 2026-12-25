import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ImageStorageConfig } from '../config/env.validation.js';
import {
  type LogicalBucket,
  type ObjectStorage,
  ObjectMissingError,
  ObjectTooLargeError,
  type PresignedUpload,
} from './object-storage.js';

/** Fixed dummy credentials for the loopback fake S3 only: the real provider chain is never consulted in that mode. */
const TEST_HARNESS_CREDENTIALS = { accessKeyId: 'fake-s3-test-harness', secretAccessKey: 'fake-s3-test-harness' };

export function s3ClientConfig(config: ImageStorageConfig): S3ClientConfig {
  const base: S3ClientConfig = {
    region: config.region,
    maxAttempts: 3,
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 10_000 },
  };
  if (config.testEndpoint === null) return base; // default credential provider chain (Pod Identity, IRSA, ...)
  return { ...base, endpoint: config.testEndpoint, forcePathStyle: true, credentials: TEST_HARNESS_CREDENTIALS };
}

function isNotFound(error: unknown): boolean {
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
}

/** AWS SDK v3 adapter. Created only when image management is enabled (no AWS call at disabled-mode startup). */
export class S3ObjectStorage implements ObjectStorage {
  private readonly client: S3Client;

  constructor(private readonly config: ImageStorageConfig) {
    this.client = new S3Client(s3ClientConfig(config));
  }

  private bucket(bucket: LogicalBucket): string {
    return bucket === 'PUBLIC' ? this.config.publicBucket : this.config.privateBucket;
  }

  async presignUpload(key: string, maxBytes: number, expiresSeconds: number): Promise<PresignedUpload> {
    const { url, fields } = await createPresignedPost(this.client, {
      Bucket: this.config.privateBucket,
      Key: key,
      Conditions: [['content-length-range', 1, maxBytes]],
      Expires: expiresSeconds,
    });
    return { url, fields };
  }

  async presignPrivateGet(key: string, expiresSeconds: number): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.config.privateBucket, Key: key }), {
      expiresIn: expiresSeconds,
    });
  }

  publicUrl(key: string): string {
    const path = key.split('/').map(encodeURIComponent).join('/');
    if (this.config.testEndpoint !== null) return `${this.config.testEndpoint}/${this.config.publicBucket}/${path}`;
    return `https://${this.config.publicBucket}.s3.${this.config.region}.amazonaws.com/${path}`;
  }

  async size(bucket: LogicalBucket, key: string): Promise<number | null> {
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket(bucket), Key: key }));
      return head.ContentLength ?? 0;
    } catch (error: unknown) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async read(bucket: LogicalBucket, key: string, maxBytes: number): Promise<Buffer> {
    let response;
    try {
      // The range caps the transfer at maxBytes + 1 bytes even if the object was replaced by a larger one.
      response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket(bucket), Key: key, Range: `bytes=0-${String(maxBytes)}` }),
      );
    } catch (error: unknown) {
      if (isNotFound(error)) throw new ObjectMissingError('object missing');
      throw error;
    }
    const total = /\/(\d+)$/.exec(response.ContentRange ?? '')?.[1];
    if (total !== undefined && Number(total) > maxBytes) throw new ObjectTooLargeError('object too large');
    const chunks: Buffer[] = [];
    let length = 0;
    const body = response.Body as AsyncIterable<Uint8Array> | undefined;
    if (body === undefined) throw new ObjectMissingError('object body missing');
    for await (const chunk of body) {
      length += chunk.byteLength;
      if (length > maxBytes) throw new ObjectTooLargeError('object too large');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, length);
  }

  async write(bucket: LogicalBucket, key: string, body: Buffer, contentType: string, cacheControl: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket(bucket),
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl,
        ContentLength: body.byteLength,
      }),
    );
  }

  async remove(bucket: LogicalBucket, key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket(bucket), Key: key }));
  }
}
