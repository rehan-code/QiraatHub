/**
 * The reader's choice about sharing follow-along recordings, kept in
 * localStorage so they are asked once per browser.
 *
 * Bump CONSENT_VERSION whenever what is collected or how it is used changes
 * materially: earlier answers then stop counting and the reader is asked
 * again, because they agreed to something else.
 */

const STORAGE_KEY = "qh.followRecordingConsent";
const CONSENT_VERSION = 1;

export type RecordingConsent = "granted" | "declined";

interface StoredConsent {
  choice: RecordingConsent;
  version: number;
  at: string;
}

export function readRecordingConsent(): RecordingConsent | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as Partial<StoredConsent>;
    if (stored.version !== CONSENT_VERSION) return null;
    return stored.choice === "granted" || stored.choice === "declined" ? stored.choice : null;
  } catch {
    // storage blocked (private mode) or corrupted: treat as not asked
    return null;
  }
}

export function writeRecordingConsent(choice: RecordingConsent): void {
  const stored: StoredConsent = {
    choice,
    version: CONSENT_VERSION,
    at: new Date().toISOString(),
  };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // storage blocked: the choice still applies to this visit
  }
}
