/**
 * Maintenance Phase 3: object storage port. Callers name a LOGICAL bucket (PUBLIC or PRIVATE) and a server-generated
 * key; real bucket names exist only inside the adapter, from configuration. Nothing here accepts client input.
 */
export type LogicalBucket = 'PUBLIC' | 'PRIVATE';

export interface PresignedUpload {
  /** POST target (the private bucket endpoint). */
  url: string;
  /** Form fields the browser must send before the file (policy, signature, key, ...). */
  fields: Record<string, string>;
}

export interface ObjectStorage {
  /** Presigned POST into the PRIVATE bucket for exactly `key`, with an S3-enforced content-length-range. */
  presignUpload(key: string, maxBytes: number, expiresSeconds: number): Promise<PresignedUpload>;
  /** Short-lived GET for a PRIVATE object. Usable until expiry unless the object or authorization disappears. */
  presignPrivateGet(key: string, expiresSeconds: number): Promise<string>;
  /** Permanent URL of a PUBLIC object (published images only; no custom domain). */
  publicUrl(key: string): string;
  /** Size of an object, or null if it does not exist. */
  size(bucket: LogicalBucket, key: string): Promise<number | null>;
  /** Downloads at most maxBytes + 1 bytes; throws ObjectTooLargeError beyond maxBytes, ObjectMissingError if absent. */
  read(bucket: LogicalBucket, key: string, maxBytes: number): Promise<Buffer>;
  write(bucket: LogicalBucket, key: string, body: Buffer, contentType: string, cacheControl: string): Promise<void>;
  /** Idempotent: deleting a missing object succeeds. */
  remove(bucket: LogicalBucket, key: string): Promise<void>;
}

export class ObjectTooLargeError extends Error {
  override readonly name = 'ObjectTooLargeError';
}

export class ObjectMissingError extends Error {
  override readonly name = 'ObjectMissingError';
}

export const OBJECT_STORAGE = Symbol('OBJECT_STORAGE');
