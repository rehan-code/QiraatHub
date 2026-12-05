/**
 * Upload endpoint for consented follow-along recordings.
 *
 *   GET  /api/follow-sessions               -> { enabled }
 *   POST /api/follow-sessions?session=<id>&kind=manifest|end
 *   POST /api/follow-sessions?session=<id>&kind=trace&seq=<n>   JSON { events }
 *   POST /api/follow-sessions?session=<id>&kind=audio&seq=<n>   raw audio bytes
 *
 * The client streams a session as many small parts (10 s of audio, the trace
 * events of the same window) so nothing approaches the platform's request
 * body limit and a closed tab loses seconds, not the session. Every part is
 * validated here before it touches storage: this endpoint is unauthenticated
 * by design (the site has no accounts), so the caps below bound what any one
 * request can write.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  SESSION_ID_RE,
  isRecordingStoreConfigured,
  putRecordingObject,
  recordingKey,
  type RecordingPart,
} from "@/app/lib/follow-recordings";

export const runtime = "nodejs";
// The enabled flag depends on deploy-time env vars; never serve it cached.
export const dynamic = "force-dynamic";

const MAX_SEQ = 99_999;
const MAX_AUDIO_BYTES = 1024 * 1024; // a 10 s Opus chunk is ~40 KB
const MAX_TRACE_BYTES = 256 * 1024;
const MAX_TRACE_EVENTS = 4000;
const MAX_JSON_BYTES = 16 * 1024; // manifest, end
const MAX_USER_AGENT = 512;

/** Recorder MIME types (codec params stripped) -> stored file extension. */
const AUDIO_TYPES: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
};

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

export async function GET() {
  return NextResponse.json({ enabled: isRecordingStoreConfigured() });
}

export async function POST(request: NextRequest) {
  if (!isRecordingStoreConfigured()) {
    return fail(503, "Recording is not enabled.");
  }

  // Not authentication (non-browser clients can omit it), but it stops other
  // sites from using visitors' browsers to write into the bucket.
  const origin = request.headers.get("origin");
  if (origin) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      // malformed Origin: treat as foreign
    }
    if (originHost !== request.headers.get("host")) {
      return fail(403, "Cross-origin uploads are not allowed.");
    }
  }

  const params = request.nextUrl.searchParams;
  const sessionId = params.get("session") ?? "";
  if (!SESSION_ID_RE.test(sessionId)) {
    return fail(400, "Invalid session id.");
  }

  const kind = params.get("kind");
  let seq: number | null = null;
  if (kind === "audio" || kind === "trace") {
    const raw = params.get("seq") ?? "";
    seq = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(seq) || seq < 0 || seq > MAX_SEQ) {
      return fail(400, "Invalid sequence number.");
    }
  } else if (kind !== "manifest" && kind !== "end") {
    return fail(400, "Invalid part kind.");
  }

  const cap =
    kind === "audio" ? MAX_AUDIO_BYTES : kind === "trace" ? MAX_TRACE_BYTES : MAX_JSON_BYTES;
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    return fail(413, "Part is too large.");
  }
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength === 0) return fail(400, "Empty part.");
  if (body.byteLength > cap) return fail(413, "Part is too large.");

  let part: RecordingPart;
  let payload: Uint8Array | string;
  let contentType: string;

  if (kind === "audio") {
    const mime = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = AUDIO_TYPES[mime];
    if (!ext) return fail(415, "Unsupported audio type.");
    part = { kind: "audio", seq: seq as number, ext };
    payload = body;
    contentType = mime;
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return fail(400, "Body is not valid JSON.");
    }
    if (!isPlainObject(parsed)) return fail(400, "Body must be a JSON object.");

    if (kind === "trace") {
      const events = parsed.events;
      if (!Array.isArray(events) || events.length === 0 || events.length > MAX_TRACE_EVENTS) {
        return fail(400, "Trace must carry 1 to 4000 events.");
      }
      if (!events.every(isTraceEvent)) {
        return fail(400, "Every trace event needs a numeric t and a string type.");
      }
      part = { kind: "trace", seq: seq as number };
      payload = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
      contentType = "application/x-ndjson";
    } else {
      // Stamp what only the server knows. No IP address is recorded.
      const stamped: Record<string, unknown> = {
        ...parsed,
        receivedAt: new Date().toISOString(),
      };
      if (kind === "manifest") {
        stamped.userAgent = (request.headers.get("user-agent") ?? "").slice(0, MAX_USER_AGENT);
        stamped.commit = process.env.VERCEL_GIT_COMMIT_SHA ?? null;
      }
      part = { kind };
      payload = JSON.stringify(stamped, null, 2);
      contentType = "application/json";
    }
  }

  try {
    await putRecordingObject(recordingKey(sessionId, part), payload, contentType);
  } catch (error) {
    console.error("Follow-along recording upload failed:", error);
    return fail(502, "Storage is unavailable.");
  }
  return NextResponse.json({ ok: true });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTraceEvent(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.t === "number" &&
    Number.isFinite(value.t) &&
    typeof value.type === "string" &&
    value.type.length > 0 &&
    value.type.length <= 32
  );
}
