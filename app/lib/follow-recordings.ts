/**
 * Private storage for consented follow-along recordings (server only).
 *
 * Recordings hold users' voices, so they live in their own R2 bucket with
 * public access off and are written with their own API token, scoped to that
 * bucket alone. The site's main bucket is publicly readable (it serves the
 * audio library) and its token never needs write access, so neither is
 * reused here. Until all three variables below are set, recording is off:
 * the client is told so and never asks users to share anything.
 *
 *   R2_ENDPOINT                       (shared: account-level endpoint)
 *   R2_RECORDINGS_BUCKET_NAME
 *   R2_RECORDINGS_ACCESS_KEY_ID
 *   R2_RECORDINGS_SECRET_ACCESS_KEY
 */

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

/** Object key prefix inside the recordings bucket. */
const ROOT = "follow-sessions";

interface StoreConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

function readConfig(): StoreConfig | null {
  const endpoint = process.env.R2_ENDPOINT;
  const bucket = process.env.R2_RECORDINGS_BUCKET_NAME;
  const accessKeyId = process.env.R2_RECORDINGS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_RECORDINGS_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, bucket, accessKeyId, secretAccessKey };
}

export function isRecordingStoreConfigured(): boolean {
  return readConfig() !== null;
}

let cached: { client: S3Client; bucket: string } | null = null;

function store(): { client: S3Client; bucket: string } {
  if (cached) return cached;
  const config = readConfig();
  if (!config) throw new Error("Follow-along recording storage is not configured.");
  cached = {
    bucket: config.bucket,
    client: new S3Client({
      region: "auto",
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    }),
  };
  return cached;
}

/**
 * Session ids are minted by the client as `<UTC start>-<48 random bits>`,
 * e.g. `20261204T153012Z-a1b2c3d4e5f6`, so keys sort by start time. The
 * pattern is the only thing standing between a request and an object key, so
 * it admits nothing that could address another path.
 */
export const SESSION_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/;

export type RecordingPart =
  | { kind: "manifest" }
  | { kind: "end" }
  | { kind: "trace"; seq: number }
  | { kind: "audio"; seq: number; ext: string };

export function recordingKey(sessionId: string, part: RecordingPart): string {
  const base = `${ROOT}/${sessionId}`;
  switch (part.kind) {
    case "manifest":
      return `${base}/manifest.json`;
    case "end":
      return `${base}/end.json`;
    case "trace":
      return `${base}/trace/${String(part.seq).padStart(6, "0")}.jsonl`;
    case "audio":
      return `${base}/audio/${String(part.seq).padStart(6, "0")}.${part.ext}`;
  }
}

export async function putRecordingObject(
  key: string,
  body: Uint8Array | string,
  contentType: string
): Promise<void> {
  const { client, bucket } = store();
  await client.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType })
  );
}
