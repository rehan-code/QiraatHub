"use client";

/**
 * React hook wiring the speech session to the recitation tracker.
 *
 * The caller supplies the built RecitationIndex (or null while it is being
 * prepared). While the user wants to listen and the index is ready, a
 * speech session runs; each transcript update advances the tracker and the
 * snapshot exposes the current position for highlighting/navigation.
 *
 * When started with `record: true` (the reader agreed to share), the same
 * session is also recorded: audio plus a trace of every recognition event,
 * tracker decision and page shown, for improving follow-along later.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { RecitationTracker } from "./engine";
import { followPage, type RecitationIndex } from "./indexer";
import {
  SessionRecorder,
  type SessionContext,
  type TraceEvent,
} from "./sessionRecorder";
import {
  createSpeechSession,
  LANGUAGE_UNAVAILABLE_MESSAGE,
  prepareRecognition,
  queryMicrophonePermission,
  type RecognitionSetup,
  type SpeechSession,
} from "./speech";

export type FollowerStatus = "idle" | "preparing" | "listening" | "error";

export interface FollowerSnapshot {
  status: FollowerStatus;
  /** null until listening; searching until a location locks. */
  phase: "searching" | "locked" | null;
  surah: number | null;
  ayah: number | null;
  /** Page of the currently recited word. */
  page: number | null;
  /**
   * Page the reader should be looking at: `page`, or the next one once the
   * recitation is a few words from the end of it, so the turn lands before
   * they run out of line rather than after.
   */
  displayPage: number | null;
  /** Span id of the current word (word-level highlight + scroll target). */
  wordId: number | null;
  /** Span id range of the current ayah (ayah highlight). */
  ayahStartId: number | null;
  ayahEndId: number | null;
  /** Last few words heard, for the status pill. */
  tail: string;
  /** True once the recognizer is actually capturing audio (mic granted). */
  micActive: boolean;
  /** This session is being recorded and shared (the reader agreed). */
  recording: boolean;
  error: string | null;
}

export interface StartOptions {
  /** Record and share this session; only when the reader has agreed. */
  record: boolean;
}

const IDLE: FollowerSnapshot = {
  status: "idle",
  phase: null,
  surah: null,
  ayah: null,
  page: null,
  displayPage: null,
  wordId: null,
  ayahStartId: null,
  ayahEndId: null,
  tail: "",
  micActive: false,
  recording: false,
  error: null,
};

const MIC_BLOCKED_MESSAGE =
  "Microphone access is blocked. Allow the microphone for this site (padlock icon in the address bar) and try again.";

const UNSUPPORTED_MESSAGE =
  "Speech recognition is not supported in this browser. Try a recent Chrome, Edge, Safari or Firefox.";

const SETUP_FAILURE_MESSAGES: Record<
  Extract<RecognitionSetup, { ok: false }>["reason"],
  string
> = {
  unsupported: UNSUPPORTED_MESSAGE,
  "language-unavailable": LANGUAGE_UNAVAILABLE_MESSAGE,
  "install-declined":
    "Follow along needs the browser's speech recognition model. Press Follow along again and allow the download.",
  "needs-gesture":
    "Press Follow along again to finish setting up speech recognition.",
};

function tailOf(finalText: string, interimText: string, words = 5): string {
  const all = `${finalText} ${interimText}`.trim().split(/\s+/);
  return all.slice(-words).join(" ");
}

/**
 * @param recordingContext describes what is on screen when a recorded
 *   session starts (read at that moment, so it may change every render).
 */
export function useRecitationFollower(
  index: RecitationIndex | null,
  recordingContext: () => SessionContext
) {
  const [wantListening, setWantListening] = useState(false);
  const [snapshot, setSnapshot] = useState<FollowerSnapshot>(IDLE);
  const sessionRef = useRef<SpeechSession | null>(null);
  // Written by the speech callback (outside React), read by effects.
  const snapshotRef = useRef<FollowerSnapshot>(IDLE);
  // Invalidates in-flight start() permission checks when stop() is called.
  const startTokenRef = useRef(0);
  const recordRequestedRef = useRef(false);
  const recorderRef = useRef<SessionRecorder | null>(null);
  // Why the running session ends, for the recording's end marker.
  const stopReasonRef = useRef("ended");
  const contextRef = useRef(recordingContext);
  contextRef.current = recordingContext;
  // Set by start() from prepareRecognition() before listening is enabled.
  const processLocallyRef = useRef(false);

  const update = useCallback((next: FollowerSnapshot) => {
    const prev = snapshotRef.current;
    if (
      prev.status === next.status &&
      prev.phase === next.phase &&
      prev.wordId === next.wordId &&
      prev.surah === next.surah &&
      prev.ayah === next.ayah &&
      prev.page === next.page &&
      prev.displayPage === next.displayPage &&
      prev.tail === next.tail &&
      prev.micActive === next.micActive &&
      prev.recording === next.recording &&
      prev.error === next.error
    ) {
      return;
    }
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);

  useEffect(() => {
    if (!wantListening) return;
    if (!index) {
      update({ ...IDLE, status: "preparing" });
      return;
    }

    const tracker = new RecitationTracker(index);
    // Assigned once the session exists; callbacks only fire after start().
    let recorder: SessionRecorder | null = null;
    let prevFinal = "";
    let prevTrackKey = "";

    const session = createSpeechSession(
      {
        onCaptureStart: () => {
          recorder?.log({ type: "speech", event: "capture" });
          const prev = snapshotRef.current;
          if (prev.status === "listening" && !prev.micActive) {
            update({ ...prev, micActive: true });
          }
        },
        onDiagnostic: (event, detail) => {
          recorder?.log({ type: "speech", event, detail });
        },
        onTranscript: (finalText, interimText) => {
          if (recorder) {
            let keep = 0;
            const shared = Math.min(prevFinal.length, finalText.length);
            while (keep < shared && prevFinal.charCodeAt(keep) === finalText.charCodeAt(keep)) {
              keep++;
            }
            recorder.log({ type: "asr", keep, add: finalText.slice(keep), interim: interimText });
            prevFinal = finalText;
          }

          const r = tracker.feed(finalText, interimText);
          const tail = tailOf(finalText, interimText);
          const locked = r.phase === "locked" && r.word && r.ayah ? r : null;
          const displayPage = locked?.word ? followPage(index, locked.word) : null;

          const trackKey = locked?.word ? String(locked.word.seq) : "searching";
          if (recorder && trackKey !== prevTrackKey) {
            prevTrackKey = trackKey;
            recorder.log({
              type: "track",
              phase: locked ? "locked" : "searching",
              surah: locked?.word?.surah ?? null,
              ayah: locked?.word?.ayah ?? null,
              seq: locked?.word?.seq ?? null,
              page: locked?.word?.page ?? null,
              displayPage,
              wordId: locked?.word?.id ?? null,
            });
          }

          const recording = recorderRef.current !== null;
          if (locked?.word && locked.ayah) {
            update({
              status: "listening",
              phase: "locked",
              surah: locked.word.surah,
              ayah: locked.word.ayah,
              page: locked.word.page,
              displayPage,
              wordId: locked.word.id,
              ayahStartId: locked.ayah.startId,
              ayahEndId: locked.ayah.endId,
              tail,
              micActive: true,
              recording,
              error: null,
            });
          } else {
            // keep the last locked position visible while re-searching
            const prev = snapshotRef.current;
            update({
              ...prev,
              status: "listening",
              phase: "searching",
              tail,
              micActive: true,
              recording,
              error: null,
            });
          }
        },
        onFatalError: (message) => {
          stopReasonRef.current = `speech-error: ${message}`;
          setWantListening(false);
          update({ ...IDLE, status: "error", error: message });
        },
      },
      { processLocally: processLocallyRef.current }
    );

    if (!session) {
      setWantListening(false);
      update({ ...IDLE, status: "error", error: UNSUPPORTED_MESSAGE });
      return;
    }

    if (recordRequestedRef.current) {
      recorder = new SessionRecorder(contextRef.current());
      recorder.start();
    }
    recorderRef.current = recorder;
    stopReasonRef.current = "ended";
    sessionRef.current = session;
    update({ ...IDLE, status: "listening", phase: "searching", recording: recorder !== null });
    session.start();

    return () => {
      sessionRef.current = null;
      session.stop();
      if (recorderRef.current === recorder) recorderRef.current = null;
      void recorder?.stop(stopReasonRef.current);
    };
  }, [wantListening, index, update]);

  const start = useCallback((options: StartOptions) => {
    recordRequestedRef.current = options.record;
    update({ ...IDLE, status: "preparing" });
    const token = ++startTokenRef.current;
    void (async () => {
      // Pre-check the mic permission so an already-denied state gets clear
      // guidance immediately instead of a dead-looking session. "prompt" and
      // "unknown" proceed: the recognizer itself asks the user. Checked before
      // setup so a blocked mic never triggers a model download prompt.
      const perm = await queryMicrophonePermission();
      if (token !== startTokenRef.current) return; // stopped meanwhile
      if (perm === "denied") {
        update({ ...IDLE, status: "error", error: MIC_BLOCKED_MESSAGE });
        return;
      }
      // Still inside the click's transient activation, which install() needs.
      const setup = await prepareRecognition();
      if (token !== startTokenRef.current) return;
      if (!setup.ok) {
        update({
          ...IDLE,
          status: "error",
          error: SETUP_FAILURE_MESSAGES[setup.reason],
        });
        return;
      }
      processLocallyRef.current = setup.processLocally;
      setWantListening(true);
    })();
  }, [update]);

  const stop = useCallback(() => {
    startTokenRef.current++;
    stopReasonRef.current = "user";
    setWantListening(false);
    update(IDLE);
  }, [update]);

  /** The reader withdrew consent: end the recording, keep following. */
  const stopSharing = useCallback(() => {
    recordRequestedRef.current = false;
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) void recorder.stop("sharing-stopped");
    update({ ...snapshotRef.current, recording: false });
  }, [update]);

  /** Add a page-level event (e.g. the page on screen) to the recording. */
  const logEvent = useCallback((event: TraceEvent) => {
    recorderRef.current?.log(event);
  }, []);

  return { snapshot, listening: wantListening, start, stop, stopSharing, logEvent };
}
