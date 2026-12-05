/**
 * Thin wrapper around the Web Speech API for continuous Arabic recitation
 * capture. Chrome/Edge/Safari expose it (mostly as webkitSpeechRecognition)
 * backed by a remote service. Firefox 160+ (and forks like Zen) expose it
 * with on-device models only; see prepareRecognition() for what that needs.
 *
 * Browsers silently end continuous sessions (silence timeouts, ~60s caps,
 * iOS quirks), so the wrapper auto-restarts while active and carries the
 * accumulated final transcript across restarts. The engine consumes the
 * final text append-only, so downstream nothing notices restarts.
 */

// Minimal Web Speech API typings (not part of TS dom lib).
interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
  length: number;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}
interface SpeechRecognitionErrorEventLike {
  error: string;
}
export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  /** Spec'd on newer engines; absent on Safari and older Chromium. */
  processLocally?: boolean;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  onstart?: (() => void) | null;
  onaudiostart?: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechAvailability =
  | "unavailable"
  | "downloadable"
  | "downloading"
  | "available";
interface SpeechRecognitionOptionsLike {
  langs: string[];
  processLocally?: boolean;
}
interface SpeechRecognitionCtor {
  new (): SpeechRecognitionLike;
  /** Static availability probe (Chromium 139+, Firefox 160+). */
  available?: (
    options: SpeechRecognitionOptionsLike
  ) => Promise<SpeechAvailability>;
  /** Installs on-device language packs; needs transient user activation. */
  install?: (options: SpeechRecognitionOptionsLike) => Promise<boolean>;
}

/** Recitations are recognized as Arabic. */
export const RECITATION_LANG = "ar-SA";

export const LANGUAGE_UNAVAILABLE_MESSAGE =
  "Arabic speech recognition isn't available in this browser. Check it isn't turned off in the browser's AI settings, or try Chrome, Edge or Safari.";

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
    /** Test seam: lets dev tooling substitute a scripted recognizer. */
    __qhFakeSpeechCtor?: SpeechRecognitionCtor;
  }
  interface Navigator {
    userAgentData?: { brands?: { brand: string; version: string }[] };
  }
}

/**
 * Chromium forks (Arc, Brave, Vivaldi…) expose `webkitSpeechRecognition` but
 * are built without Google's speech API keys, so every session captures audio
 * and then dies with `network` — nothing the user can fix. Chrome and Edge
 * name themselves in the UA-CH brand list; the forks only claim "Chromium".
 */
function isUnbrandedChromium(): boolean {
  if (typeof navigator === "undefined") return false;
  const brands = navigator.userAgentData?.brands;
  if (!brands?.length) return false; // Safari/Firefox don't expose UA-CH
  return (
    brands.some((b) => /Chromium/i.test(b.brand)) &&
    !brands.some((b) => /Google Chrome|Microsoft Edge/i.test(b.brand))
  );
}

/** Why recognition can't reach a speech service, in order of likelihood. */
function speechServiceMessage(): string {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return "You appear to be offline. Speech recognition needs a connection — reconnect and try again.";
  }
  if (isUnbrandedChromium()) {
    return "This browser has no speech recognition service. Arc, Brave and similar Chromium browsers ship without it — open the Quran page in Chrome, Edge, Safari or Firefox to follow along.";
  }
  return "The speech recognition service is unreachable. Check your connection, or try Chrome, Edge, Safari or Firefox.";
}

function getCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  return (
    window.__qhFakeSpeechCtor ??
    window.SpeechRecognition ??
    window.webkitSpeechRecognition ??
    null
  );
}

export type RecognitionSetup =
  | { ok: true; processLocally: boolean }
  | {
      ok: false;
      reason:
        | "unsupported"
        | "language-unavailable"
        | "install-declined"
        | "needs-gesture";
    };

/**
 * Works out how recognition can run for `lang` before a session starts.
 *
 * Firefox has no remote service: unless `processLocally` is set and the
 * on-device model is installed, start() neither captures audio nor fires any
 * event, so the microphone prompt never appears. When on-device recognition
 * is the only route this installs the model, which shows the browser's own
 * download prompt. install() needs transient user activation, so call this
 * straight from the click that starts follow-along.
 *
 * Engines without the availability API (Safari, older Chromium) and engines
 * with a remote service for `lang` keep the plain start() flow.
 */
export async function prepareRecognition(
  lang = RECITATION_LANG
): Promise<RecognitionSetup> {
  const Ctor = getCtor();
  if (!Ctor) return { ok: false, reason: "unsupported" };
  if (typeof Ctor.available !== "function") {
    return { ok: true, processLocally: false };
  }

  const langs = [lang];
  let local: SpeechAvailability;
  try {
    const remote = await Ctor.available({ langs, processLocally: false });
    if (remote === "available") return { ok: true, processLocally: false };
    local = await Ctor.available({ langs, processLocally: true });
  } catch {
    // A partial implementation of the probe: let start() report problems.
    return { ok: true, processLocally: false };
  }

  if (local === "available") return { ok: true, processLocally: true };
  if (local === "unavailable" || typeof Ctor.install !== "function") {
    return { ok: false, reason: "language-unavailable" };
  }
  try {
    const installed = await Ctor.install({ langs, processLocally: true });
    return installed
      ? { ok: true, processLocally: true }
      : { ok: false, reason: "install-declined" };
  } catch (err) {
    if (err instanceof DOMException && err.name === "NotAllowedError") {
      return { ok: false, reason: "needs-gesture" };
    }
    return { ok: false, reason: "install-declined" };
  }
}

export type MicPermissionState = "granted" | "denied" | "prompt" | "unknown";

/**
 * Best-effort microphone permission probe via the Permissions API. Safari
 * and some browsers don't expose the "microphone" permission name — they
 * report "unknown" and the recognizer's own prompt/error flow takes over.
 */
export async function queryMicrophonePermission(): Promise<MicPermissionState> {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) {
    return "unknown";
  }
  try {
    const status = await navigator.permissions.query({
      name: "microphone" as PermissionName,
    });
    if (status.state === "granted" || status.state === "denied") {
      return status.state;
    }
    return "prompt";
  } catch {
    return "unknown";
  }
}

export interface SpeechSessionCallbacks {
  /** Full final transcript so far + the current volatile interim tail. */
  onTranscript: (finalText: string, interimText: string) => void;
  /** Unrecoverable failure; the session is stopped when this fires. */
  onFatalError: (message: string) => void;
  /**
   * Recognition actually began (permission granted, audio flowing). Fires
   * once per underlying instance; treat as idempotent.
   */
  onCaptureStart?: () => void;
  /**
   * Lifecycle of the underlying recognizer instances, for session traces:
   * "start" per (re)started instance, "end" when one finishes (detail says
   * whether it heard anything), "error" with the browser's error code.
   * Restart boundaries matter because recognizers replay text across them.
   */
  onDiagnostic?: (event: "start" | "end" | "error", detail?: string) => void;
}

export interface SpeechSession {
  start(): void;
  stop(): void;
}

const RESTART_DELAY_MS = 250;
const MAX_SILENT_RESTARTS = 6; // consecutive restarts with no results
const MAX_NETWORK_ERRORS = 3; // consecutive speech-service failures

export interface SpeechSessionOptions {
  lang?: string;
  /** From prepareRecognition(): run on the installed on-device model. */
  processLocally?: boolean;
}

export function createSpeechSession(
  cb: SpeechSessionCallbacks,
  { lang = RECITATION_LANG, processLocally = false }: SpeechSessionOptions = {}
): SpeechSession | null {
  const Ctor = getCtor();
  if (!Ctor) return null;

  let active = false;
  let recognition: SpeechRecognitionLike | null = null;
  /** Finals accumulated in completed recognition instances. */
  let committedFinal = "";
  /** Finals within the current recognition instance. */
  let instanceFinal = "";
  let gotResultsThisInstance = false;
  let silentRestarts = 0;
  /** Consecutive speech-service failures; any successful result clears them. */
  let networkErrors = 0;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  const fail = (message: string) => {
    active = false;
    if (restartTimer) clearTimeout(restartTimer);
    try {
      recognition?.abort();
    } catch {
      // already stopped
    }
    recognition = null;
    cb.onFatalError(message);
  };

  const spin = () => {
    if (!active) return;
    // A fresh instance per (re)start: reusing one after `onend` misbehaves
    // on iOS Safari.
    const rec = new Ctor();
    recognition = rec;
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    if (processLocally) rec.processLocally = true;
    instanceFinal = "";
    gotResultsThisInstance = false;
    cb.onDiagnostic?.("start");

    const captureStarted = () => {
      if (!active || recognition !== rec) return;
      cb.onCaptureStart?.();
    };
    rec.onstart = captureStarted;
    rec.onaudiostart = captureStarted;

    rec.onresult = (e) => {
      if (!active || recognition !== rec) return;
      gotResultsThisInstance = true;
      silentRestarts = 0;
      networkErrors = 0;
      let finals = "";
      let interim = "";
      for (let i = 0; i < e.results.length; i++) {
        const res = e.results[i];
        const text = res[0]?.transcript ?? "";
        if (res.isFinal) finals += ` ${text}`;
        else interim += ` ${text}`;
      }
      instanceFinal = finals;
      cb.onTranscript(committedFinal + instanceFinal, interim);
    };

    rec.onerror = (e) => {
      if (!active || recognition !== rec) return;
      cb.onDiagnostic?.("error", e.error);
      switch (e.error) {
        case "not-allowed":
        case "service-not-allowed":
          fail(
            "Microphone access is blocked. Allow the microphone for this site (padlock icon in the address bar) and try again."
          );
          break;
        case "audio-capture":
          fail("No microphone was found. Check your audio input and try again.");
          break;
        case "network":
          // A browser without a working speech service fails this way on
          // every attempt, so a short run of them is diagnostic, not a blip.
          if (++networkErrors >= MAX_NETWORK_ERRORS) fail(speechServiceMessage());
          break;
        case "language-not-supported":
          fail(LANGUAGE_UNAVAILABLE_MESSAGE);
          break;
        default:
          // no-speech / aborted: onend fires next and the session restarts.
          break;
      }
    };

    rec.onend = () => {
      if (!active || recognition !== rec) return;
      cb.onDiagnostic?.("end", gotResultsThisInstance ? "results" : "silent");
      committedFinal += instanceFinal;
      instanceFinal = "";
      if (!gotResultsThisInstance) {
        silentRestarts++;
        if (silentRestarts >= MAX_SILENT_RESTARTS) {
          fail(
            "Speech recognition keeps stopping. Check your connection and microphone, then try again."
          );
          return;
        }
      }
      restartTimer = setTimeout(spin, RESTART_DELAY_MS);
    };

    try {
      rec.start();
    } catch {
      // start() throws if called while another instance is winding down;
      // retry shortly.
      restartTimer = setTimeout(spin, RESTART_DELAY_MS * 2);
    }
  };

  return {
    start() {
      if (active) return;
      active = true;
      committedFinal = "";
      instanceFinal = "";
      silentRestarts = 0;
      networkErrors = 0;
      spin();
    },
    stop() {
      active = false;
      if (restartTimer) clearTimeout(restartTimer);
      const rec = recognition;
      recognition = null;
      try {
        rec?.abort();
      } catch {
        // already stopped
      }
    },
  };
}
