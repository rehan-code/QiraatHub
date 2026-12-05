/**
 * Records a consented follow-along session for later analysis: the
 * reciter's audio plus a timestamped trace of what the recognizer heard,
 * what the tracker decided and what the reader was shown.
 *
 * Everything streams to /api/follow-sessions as small parts while the session
 * runs (10 s of audio and the trace events of the same window), so a closed
 * tab costs seconds rather than the session and no request nears the
 * platform's body limit. Stored layout, per session:
 *
 *   follow-sessions/<id>/manifest.json    context, client, server stamps
 *   follow-sessions/<id>/audio/NNNNNN.*   concatenate in order -> playable file
 *   follow-sessions/<id>/trace/NNNNNN.jsonl  TraceEvents, `t` = ms since start
 *   follow-sessions/<id>/end.json         why and when it ended, part counts
 *
 * Recording is strictly best-effort: no failure here (mic busy, codec
 * unsupported, storage down) may affect follow-along itself.
 */

const ENDPOINT = "/api/follow-sessions";
const TIMESLICE_MS = 10_000;
// Opus at 32 kbps keeps recitation intelligible (madd, ghunnah) at ~14 MB/h.
const AUDIO_BITS_PER_SECOND = 32_000;
const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"];
const TRACE_FLUSH_EVENTS = 400;
// Parts waiting on a slow or offline connection; past this, drop instead of
// growing memory for the rest of the session.
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const RETRY_DELAY_MS = 1500;
/** Version of the stored layout and TraceEvent shapes, for analysis tools. */
export const TRACE_SCHEMA_VERSION = 1;

export interface SessionContext {
  qiraat: string;
  font: string;
  /** Page on screen when the session started. */
  page: number;
}

/** One line of a session trace. `t` is added by the recorder. */
export type TraceEvent =
  | { type: "session"; event: "start" | "stop"; reason?: string }
  | { type: "speech"; event: "capture" | "start" | "end" | "error"; detail?: string }
  /**
   * One recognition event. The final transcript is append-mostly, so it is
   * logged as a diff: final = previousFinal.slice(0, keep) + add. Revisions
   * (keep < previous length) are preserved exactly.
   */
  | { type: "asr"; keep: number; add: string; interim: string }
  /** Tracker output after a recognition event, logged when it changes. */
  | {
      type: "track";
      phase: "searching" | "locked";
      surah: number | null;
      ayah: number | null;
      seq: number | null;
      page: number | null;
      displayPage: number | null;
      wordId: number | null;
    }
  /** The page on screen changed: turned by follow-along or by the reader. */
  | { type: "view"; page: number; by: "follow" | "user" }
  | {
      type: "audio";
      event: "start" | "error" | "unsupported" | "denied";
      mime?: string;
      detail?: string;
    };

type TimedEvent = TraceEvent & { t: number };

/** Whether the server has recording storage configured. */
export async function isRecordingAvailable(): Promise<boolean> {
  try {
    const res = await fetch(ENDPOINT, { cache: "no-store" });
    if (!res.ok) return false;
    const data: unknown = await res.json();
    return (
      typeof data === "object" &&
      data !== null &&
      (data as { enabled?: unknown }).enabled === true
    );
  } catch {
    return false;
  }
}

/** `<UTC start>-<48 random bits>`: sortable by start time, unguessable. */
function newSessionId(now: Date): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${stamp}-${rand}`;
}

function pickMime(): string {
  if (typeof MediaRecorder === "undefined") return "";
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SessionRecorder {
  readonly id: string;
  private readonly startedAt = new Date();
  private readonly t0 = performance.now();
  private readonly context: SessionContext;
  private events: TimedEvent[] = [];
  private traceSeq = 0;
  private audioSeq = 0;
  private stream: MediaStream | null = null;
  private media: MediaRecorder | null = null;
  private mime = "";
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pendingBytes = 0;
  private dropped = 0;
  /** The server refused a part (disabled, invalid): send nothing more. */
  private refused = false;
  private stopped = false;
  private unloading = false;
  private readonly onPageHide = () => this.flushOnUnload();

  constructor(context: SessionContext) {
    this.id = newSessionId(this.startedAt);
    this.context = context;
  }

  start(): void {
    window.addEventListener("pagehide", this.onPageHide);
    this.flushTimer = setInterval(() => this.flushTrace(), TIMESLICE_MS);
    this.sendJson("manifest", {
      schema: TRACE_SCHEMA_VERSION,
      id: this.id,
      startedAt: this.startedAt.toISOString(),
      context: this.context,
      recognizer: { lang: "ar-SA" },
      client: {
        language: navigator.language,
        brands: navigator.userAgentData?.brands ?? null,
      },
    });
    this.log({ type: "session", event: "start" });
    void this.startAudio();
  }

  log(event: TraceEvent): void {
    if (this.stopped) return;
    this.events.push({ ...event, t: Math.round(performance.now() - this.t0) });
    if (this.events.length >= TRACE_FLUSH_EVENTS) this.flushTrace();
  }

  /** End the session: final audio chunk, remaining trace, end marker. */
  async stop(reason: string): Promise<void> {
    if (this.stopped) return;
    this.log({ type: "session", event: "stop", reason });
    this.stopped = true;
    window.removeEventListener("pagehide", this.onPageHide);
    if (this.flushTimer) clearInterval(this.flushTimer);
    await this.stopAudio();
    this.flushTrace();
    this.sendJson("end", this.summary(reason));
    await this.queue;
  }

  private summary(reason: string) {
    return {
      id: this.id,
      endedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - this.t0),
      reason,
      audioParts: this.audioSeq,
      traceParts: this.traceSeq,
      droppedParts: this.dropped,
      mime: this.mime || null,
    };
  }

  private async startAudio(): Promise<void> {
    const mime = pickMime();
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      this.log({ type: "audio", event: "unsupported" });
      return;
    }
    let stream: MediaStream;
    try {
      // Echo cancellation and noise suppression are tuned for conversation
      // and smear long vowels and nasalization, the very things worth
      // studying in recitation.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false },
      });
    } catch (error) {
      this.log({ type: "audio", event: "denied", detail: String(error) });
      return;
    }
    if (this.stopped) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    let media: MediaRecorder;
    try {
      media = new MediaRecorder(stream, {
        mimeType: mime || undefined,
        audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
      });
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      this.log({ type: "audio", event: "error", detail: String(error) });
      return;
    }
    this.stream = stream;
    this.media = media;
    media.ondataavailable = (e) => {
      if (e.data.size > 0) this.sendAudio(e.data);
    };
    media.onstart = () => {
      this.mime = media.mimeType || mime;
      // Aligns the audio with the trace: audio time 0 is this event's `t`.
      this.log({ type: "audio", event: "start", mime: this.mime });
    };
    media.onerror = (e) => {
      this.log({ type: "audio", event: "error", detail: String((e as ErrorEvent).error ?? e.type) });
    };
    try {
      media.start(TIMESLICE_MS);
    } catch (error) {
      this.releaseAudio();
      this.log({ type: "audio", event: "error", detail: String(error) });
    }
  }

  /** Resolves once the recorder has delivered its final chunk. */
  private stopAudio(): Promise<void> {
    const media = this.media;
    if (!media || media.state === "inactive") {
      this.releaseAudio();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        this.releaseAudio();
        resolve();
      };
      media.addEventListener("stop", done, { once: true });
      try {
        media.stop();
      } catch {
        done();
      }
    });
  }

  /** Turn the microphone off (also clears the browser's recording dot). */
  private releaseAudio(): void {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.media = null;
  }

  private url(kind: string, seq?: number): string {
    const params = new URLSearchParams({ session: this.id, kind });
    if (seq !== undefined) params.set("seq", String(seq));
    return `${ENDPOINT}?${params}`;
  }

  private sendAudio(chunk: Blob): void {
    const type = chunk.type || this.mime;
    this.send(this.url("audio", this.audioSeq++), chunk, chunk.size, type);
  }

  private flushTrace(): void {
    if (this.events.length === 0) return;
    const body = JSON.stringify({ events: this.events });
    this.events = [];
    this.send(this.url("trace", this.traceSeq++), body, body.length, "application/json");
  }

  private sendJson(kind: "manifest" | "end", data: object): void {
    const body = JSON.stringify(data);
    this.send(this.url(kind), body, body.length, "application/json");
  }

  private send(url: string, body: Blob | string, size: number, contentType: string): void {
    if (this.refused) return;
    if (this.unloading) {
      // The page is going away: the queue will never drain, so hand the
      // part to the browser to deliver after unload (64 KB budget).
      fetch(url, {
        method: "POST",
        body,
        headers: { "content-type": contentType },
        keepalive: true,
      }).catch(() => {});
      return;
    }
    if (this.pendingBytes + size > MAX_PENDING_BYTES) {
      this.dropped++;
      return;
    }
    this.pendingBytes += size;
    this.queue = this.queue.then(async () => {
      try {
        await this.upload(url, body, contentType);
      } finally {
        this.pendingBytes -= size;
      }
    });
  }

  /** One retry for transient failures; a refusal stops the whole session. */
  private async upload(url: string, body: Blob | string, contentType: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.refused) return;
      try {
        const res = await fetch(url, {
          method: "POST",
          body,
          headers: { "content-type": contentType },
        });
        if (res.ok) return;
        // 4xx means the server will refuse every part the same way, and 503
        // means recording was switched off: stop rather than keep trying.
        if (res.status < 500 || res.status === 503) {
          this.refused = true;
          return;
        }
      } catch {
        // network failure: retry once
      }
      if (attempt === 0) await sleep(RETRY_DELAY_MS);
    }
    this.dropped++;
  }

  /**
   * Tab closing or navigating away. Whatever is buffered goes out with
   * keepalive; the audio since the last chunk may not make it, which costs
   * at most one timeslice.
   */
  private flushOnUnload(): void {
    if (this.stopped) return;
    this.log({ type: "session", event: "stop", reason: "pagehide" });
    this.unloading = true;
    this.stopped = true;
    if (this.flushTimer) clearInterval(this.flushTimer);
    try {
      this.media?.stop(); // final chunk, if the browser delivers it in time
    } catch {
      // already inactive
    }
    const body = JSON.stringify({ events: this.events });
    this.events = [];
    if (body !== '{"events":[]}') {
      this.send(this.url("trace", this.traceSeq++), body, body.length, "application/json");
    }
    this.sendJson("end", this.summary("pagehide"));
  }
}
