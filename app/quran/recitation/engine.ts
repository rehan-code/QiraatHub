/**
 * Recitation tracker: aligns a growing speech transcript against the mushaf
 * word index. Works like a follow-along engine (Tarteel-style):
 *
 *  - searching: buffer spoken words, locate them globally via an inverted
 *    index + fuzzy sequence alignment. Locks only when one location clearly
 *    wins (guards against the Quran's many repeated phrases).
 *  - locked: follow word-by-word within a small window; tolerate recognition
 *    noise; re-align locally when the window loses the reciter; consume
 *    isti'adha/basmallah silently; only after a local re-align also fails
 *    fall back to a global search (the reciter jumped elsewhere).
 *
 * The tracker is fed the full final transcript plus the volatile interim
 * tail on every recognition event. Final words advance persistent state;
 * interim words are applied to a throwaway copy so their churn never
 * corrupts tracking, and they are not allowed to relocate an existing lock.
 */

import { isWordMatch, tokenizeArabic, wordSimilarity } from "./arabic";
import type { AyahInfo, IndexedWord, RecitationIndex } from "./indexer";
import { ayahKey } from "./indexer";

export type TrackerPhase = "searching" | "locked";

export interface TrackerResult {
  phase: TrackerPhase;
  word: IndexedWord | null;
  ayah: AyahInfo | null;
}

const LOOKAHEAD = 10; // follow-mode window size (words ahead of anchor)
// Words behind the anchor that still count as a match. Recognizers replay
// and re-finalize text (restart boundaries, re-segmentation) and a single
// false forward match over-advances us; both show up as words we have just
// passed, and both must not drag the anchor forward again.
const FOLLOW_BACK = 8;
const NEAR_FWD = 3; // a forward match this close is ordinary progress
// Words matching behind the anchor hold position once (the recognizer
// repeating itself); a run of them means we really are behind the reciter
// (a false forward match over-advanced us), so the anchor moves back.
const BEHIND_RUN_TO_MOVE = 2;
const LEAP_CONFIRM = 4; // forward jumps beyond this need a near-exact hit
const LEAP_MIN_SIM = 0.9;
const LOCAL_RESYNC_MISSES = 3; // misses before trying to re-align locally
const MAX_MISSES = 5; // consecutive misses before a global search
// Local re-align window: roughly the current page plus the next two, so a
// recovery can never throw the reader somewhere unrelated.
const LOCAL_BACK = 150;
const LOCAL_FWD = 400;
const LOCAL_MIN_RATIO = 0.45; // looser than a global lock: a miss stays nearby
const SEARCH_BUF_MAX = 10;
const MISS_BUF_MAX = 8;
const MIN_LOCK_MATCHES = 3;
const MIN_LOCK_RATIO = 0.6; // aligned fraction of buffered words
const MIN_LOCK_AVG_SIM = 0.72;
// Relocating far from a known position is the one move that yanks the reader
// off their page, so it has to clear a higher bar than a first lock.
const NEAR_RELOCK_SEQS = 600;
const MIN_FAR_MATCHES = 5;
const MIN_FAR_RATIO = 0.7;
const LOCK_MARGIN = 0.12; // required lead over 2nd-best location
const SEED_DF_CAP = 700; // words more frequent than this don't seed search
const CANDIDATE_CAP = 6000;
const ALIGN_SKIP = 2; // index words the aligner may hop over per spoken word
const SAME_REGION_SEQS = 8; // candidates this close are the same location
// Cold-start prior: people overwhelmingly start reciting at a surah opening,
// which disambiguates phrases like الحمد لله رب العالمين (Fatiha vs 5 other
// verbatim occurrences deep inside other suwar).
//
// NEAR exceeds LOCK_MARGIN, so it alone can settle a dead-even tie; it is
// therefore limited to candidates the reciter demonstrably started at (see
// openingBonus). MID stays below LOCK_MARGIN: it nudges near-ties without
// ever picking a side between two verbatim-identical passages — the reason
// 2:255 and 3:2 ("الله لا اله الا هو الحي القيوم") stay ambiguous until the
// words after القيوم separate them.
const SURAH_OPENING_BONUS_NEAR = 0.13;
const SURAH_OPENING_BONUS_MID = 0.06; // within ~20 words of a surah start
const SURAH_OPENING_MID_SEQS = 20;

// Recited before/between suwar but not part of the followed text. Spoken
// forms (standard orthography); matched fuzzily, consumed silently.
const SKIP_PHRASES: string[][] = [
  ["اعوذ", "بالله", "من", "الشيطان", "الرجيم"],
  ["بسم", "الله", "الرحمن", "الرحيم"],
];

interface SkipProgress {
  phrase: number;
  pos: number;
}

interface TrackerState {
  phase: TrackerPhase;
  /** seq of the last matched word (locked mode). */
  anchor: number;
  misses: number;
  /** Consecutive words that matched behind the anchor rather than ahead. */
  behindRun: number;
  missBuf: string[];
  searchBuf: string[];
  skip: SkipProgress | null;
  /** Last confidently known position, used to prefer nearby candidates. */
  lastKnownSeq: number | null;
}

interface CandidateScore {
  start: number;
  matched: number;
  ratio: number;
  avgSim: number;
  firstMatchedSeq: number;
  lastMatchedSeq: number;
  score: number;
}

function initialState(): TrackerState {
  return {
    phase: "searching",
    anchor: -1,
    misses: 0,
    behindRun: 0,
    missBuf: [],
    searchBuf: [],
    skip: null,
    lastKnownSeq: null,
  };
}

function cloneState(s: TrackerState): TrackerState {
  return {
    ...s,
    missBuf: [...s.missBuf],
    searchBuf: [...s.searchBuf],
    skip: s.skip ? { ...s.skip } : null,
  };
}

export class RecitationTracker {
  private index: RecitationIndex;
  private state: TrackerState = initialState();
  /**
   * The final transcript as last seen, tokenized. Each feed applies only the
   * tokens past the common prefix with this, so a recognizer that revises or
   * re-segments its own final text replays only the words that actually
   * changed. Counting consumed words instead re-applies identical text after
   * any shrink, which marches the anchor through repeated phrasing (every
   * refrain in Ar-Rahman, every "بسم الله") and derails tracking.
   */
  private finalTokens: string[] = [];
  /** surah number -> seq of its first word. */
  private surahStartSeq = new Map<number, number>();

  constructor(index: RecitationIndex) {
    this.index = index;
    for (const w of index.words) {
      if (!this.surahStartSeq.has(w.surah)) {
        this.surahStartSeq.set(w.surah, w.seq);
      }
    }
  }

  reset(): void {
    this.state = initialState();
    this.finalTokens = [];
  }

  /**
   * Feed the full final transcript (append-only across the session) and the
   * current interim tail. Returns the tracker's best position estimate.
   */
  feed(finalText: string, interimText: string): TrackerResult {
    const finalWords = tokenizeArabic(finalText);
    const prev = this.finalTokens;
    const shared = Math.min(prev.length, finalWords.length);
    let common = 0;
    while (common < shared && prev[common] === finalWords[common]) common++;
    for (let i = common; i < finalWords.length; i++) {
      this.step(this.state, finalWords[i], false);
    }
    this.finalTokens = finalWords;

    let effective = this.state;
    const interimWords = interimText ? tokenizeArabic(interimText) : [];
    if (interimWords.length > 0) {
      effective = cloneState(this.state);
      for (const w of interimWords) this.step(effective, w, true);
    }
    return this.result(effective);
  }

  private result(s: TrackerState): TrackerResult {
    if (s.phase === "locked" && s.anchor >= 0) {
      const word = this.index.words[s.anchor];
      const ayah =
        this.index.ayahByKey.get(ayahKey(word.surah, word.ayah)) ?? null;
      return { phase: "locked", word, ayah };
    }
    return { phase: "searching", word: null, ayah: null };
  }

  /**
   * Apply one spoken word. `interim` marks volatile text: it may follow and
   * re-align locally, but may never relocate an established lock, because
   * the next recognition event can replace it wholesale.
   */
  private step(s: TrackerState, w: string, interim: boolean): void {
    if (s.phase === "locked") {
      if (this.tryFollow(s, w)) return;
      if (this.trySkipPhrase(s, w, false)) return;
      s.misses++;
      s.missBuf.push(w);
      if (s.missBuf.length > MISS_BUF_MAX) s.missBuf.shift();
      if (s.misses >= LOCAL_RESYNC_MISSES && this.tryLocalResync(s)) return;
      if (s.misses >= MAX_MISSES && !interim) {
        s.phase = "searching";
        s.lastKnownSeq = s.anchor;
        s.searchBuf = [...s.missBuf];
        s.missBuf = [];
        s.misses = 0;
        this.attemptLock(s, interim);
      }
      return;
    }

    // searching
    if (this.trySkipPhrase(s, w, s.searchBuf.length === 0)) return;
    s.searchBuf.push(w);
    if (s.searchBuf.length > SEARCH_BUF_MAX) s.searchBuf.shift();
    this.attemptLock(s, interim);
  }

  /**
   * Follow mode: match the spoken word against the words around the anchor.
   *
   * A match just ahead is ordinary progress and always wins. A match *behind*
   * the anchor means the word is one we have already passed, which happens
   * when the recognizer replays or re-finalizes its own text — so it holds
   * position instead of being chased to the next occurrence of the phrase
   * ahead, which is what used to fling the reader forward in passages like
   * Ar-Rahman's refrain. Behind-matches are exact-only: a fuzzy one is far
   * more likely a mangled word that belongs ahead, and letting it count
   * would also reset the miss counter and suppress re-sync.
   */
  private tryFollow(s: TrackerState, w: string): boolean {
    const words = this.index.words;
    const last = words.length - 1;

    let fwd = -1;
    const fwdTo = Math.min(s.anchor + LOOKAHEAD, last);
    for (let j = s.anchor + 1; j <= fwdTo; j++) {
      if (this.leapMatch(w, words[j].norm, j - s.anchor)) {
        fwd = j;
        break;
      }
    }

    // Includes the anchor itself, so an elongation reported as a repeated
    // word holds position rather than advancing.
    let back = -1;
    const backTo = Math.max(0, s.anchor - FOLLOW_BACK);
    for (let j = Math.min(s.anchor, last); j >= backTo; j--) {
      if (words[j].norm === w) {
        back = j;
        break;
      }
    }

    const nearFwd = fwd >= 0 && fwd - s.anchor <= NEAR_FWD;
    let target: number;
    if (nearFwd || (fwd >= 0 && back < 0)) {
      target = fwd;
      s.behindRun = 0;
    } else if (back >= 0) {
      // Hold for the first one; a run of them means a false forward match
      // really did over-advance us, so drop back to where the reciter is.
      s.behindRun++;
      target = s.behindRun >= BEHIND_RUN_TO_MOVE ? back : s.anchor;
    } else {
      return false;
    }

    s.anchor = target;
    s.misses = 0;
    s.missBuf = [];
    s.skip = null;
    return true;
  }

  /** A forward match; distant leaps need a near-exact hit, not a fuzzy one. */
  private leapMatch(spoken: string, expected: string, leap: number): boolean {
    if (!isWordMatch(spoken, expected)) return false;
    if (leap <= LEAP_CONFIRM) return true;
    return spoken === expected || wordSimilarity(spoken, expected) >= LEAP_MIN_SIM;
  }

  /**
   * Advance through isti'adha/basmallah. New phrases may only begin when
   * `allowStart` (idle search) or while one is already in progress — never
   * mid-content, so ayah words like اعوذ (Al-Falaq) aren't swallowed.
   */
  private trySkipPhrase(
    s: TrackerState,
    w: string,
    allowStart: boolean
  ): boolean {
    if (s.skip) {
      const phrase = SKIP_PHRASES[s.skip.phrase];
      if (isWordMatch(w, phrase[s.skip.pos])) {
        s.skip.pos++;
        if (s.skip.pos >= phrase.length) s.skip = null;
        return true;
      }
      s.skip = null;
      // fall through: maybe this word starts the other phrase
    } else if (!allowStart) {
      return false;
    }
    for (let p = 0; p < SKIP_PHRASES.length; p++) {
      if (isWordMatch(w, SKIP_PHRASES[p][0])) {
        s.skip = { phrase: p, pos: 1 };
        return true;
      }
    }
    return false;
  }

  /**
   * The follow window lost the reciter: re-align the missed words within a
   * couple of pages of the anchor. This covers the common cases (a skipped
   * or repeated ayah, a run of mangled words, a false forward match) without
   * the global search's freeze-then-jump, and a wrong guess here is still on
   * the reader's page rather than in another surah.
   */
  private tryLocalResync(s: TrackerState): boolean {
    const best = this.localAlign(s.missBuf, s.anchor);
    if (!best) return false;
    s.anchor = best.lastMatchedSeq;
    s.lastKnownSeq = best.lastMatchedSeq;
    s.misses = 0;
    s.behindRun = 0;
    s.missBuf = [];
    s.skip = null;
    return true;
  }

  /**
   * Best alignment of `buf` within a couple of pages either side of `center`.
   *
   * The match bar is looser than the global search's: inside this window the
   * worst case is landing a few ayahs from the reciter on a page they can
   * see, whereas holding out for a confident global answer is what leaves
   * the highlight stranded while they carry on reciting.
   */
  private localAlign(buf: string[], center: number): CandidateScore | null {
    if (buf.length < MIN_LOCK_MATCHES || center < 0) return null;
    const words = this.index.words;
    const from = Math.max(0, center - LOCAL_BACK);
    const to = Math.min(words.length - 1, center + LOCAL_FWD);
    if (to <= from) return null;

    let best: CandidateScore | null = null;
    let bestAdj = -Infinity;
    for (let start = from; start <= to; start++) {
      const cand = this.alignAt(buf, start, to);
      if (!cand) continue;
      if (
        cand.matched < MIN_LOCK_MATCHES ||
        cand.ratio < LOCAL_MIN_RATIO ||
        cand.avgSim < MIN_LOCK_AVG_SIM
      ) {
        continue;
      }
      // Break near-ties towards where the reciter last was.
      const adj =
        cand.score -
        0.05 * (Math.abs(cand.firstMatchedSeq - center) / LOCAL_FWD);
      if (adj > bestAdj) {
        bestAdj = adj;
        best = cand;
      }
    }
    return best;
  }

  /** Global search: try to locate the buffered words in the mushaf. */
  private attemptLock(s: TrackerState, interim: boolean): void {
    const buf = s.searchBuf;
    if (buf.length < MIN_LOCK_MATCHES) return;
    // Volatile text may find a first position, but must not move a reader
    // who already has one: the next event can retract every word of it.
    if (interim && s.lastKnownSeq !== null) return;

    // Re-locating after losing the reciter: look where they were first. The
    // global search has to disambiguate against the whole mushaf and stays
    // silent while it cannot, which reads as the reader being abandoned.
    if (s.lastKnownSeq !== null) {
      const local = this.localAlign(buf, s.lastKnownSeq);
      if (local) {
        s.phase = "locked";
        s.anchor = local.lastMatchedSeq;
        s.lastKnownSeq = local.lastMatchedSeq;
        s.misses = 0;
        s.behindRun = 0;
        s.missBuf = [];
        s.searchBuf = [];
        s.skip = null;
        return;
      }
    }

    const candidates = this.collectCandidates(buf);
    if (candidates.size === 0) return;

    const scored: CandidateScore[] = [];
    for (const start of candidates) {
      const cand = this.alignAt(buf, start);
      if (cand) scored.push(cand);
    }
    if (scored.length === 0) return;

    // Different candidate starts can align onto the same words (junk offsets
    // shift the start), so location identity is the first matched seq.
    let best = scored[0];
    for (const cand of scored) {
      if (this.adjustedScore(s, cand) > this.adjustedScore(s, best)) {
        best = cand;
      }
    }
    const far =
      s.lastKnownSeq !== null &&
      Math.abs(best.firstMatchedSeq - s.lastKnownSeq) > NEAR_RELOCK_SEQS;
    if (
      best.matched < (far ? MIN_FAR_MATCHES : MIN_LOCK_MATCHES) ||
      best.ratio < (far ? MIN_FAR_RATIO : MIN_LOCK_RATIO) ||
      best.avgSim < MIN_LOCK_AVG_SIM
    ) {
      return;
    }
    let second: CandidateScore | null = null;
    for (const cand of scored) {
      if (
        Math.abs(cand.firstMatchedSeq - best.firstMatchedSeq) >
          SAME_REGION_SEQS &&
        (!second || this.adjustedScore(s, cand) > this.adjustedScore(s, second))
      ) {
        second = cand;
      }
    }
    if (
      second &&
      this.adjustedScore(s, best) - this.adjustedScore(s, second) < LOCK_MARGIN
    ) {
      return; // ambiguous (repeated phrase) — wait for more words
    }

    s.phase = "locked";
    s.anchor = best.lastMatchedSeq;
    s.lastKnownSeq = best.lastMatchedSeq;
    s.misses = 0;
    s.behindRun = 0;
    s.missBuf = [];
    s.searchBuf = [];
    s.skip = null;
  }

  /**
   * Candidate score plus context priors: proximity to the last known
   * position while re-locating, or the surah-opening prior on a cold start.
   */
  private adjustedScore(s: TrackerState, cand: CandidateScore): number {
    if (s.lastKnownSeq !== null) {
      const d = Math.abs(cand.firstMatchedSeq - s.lastKnownSeq);
      return cand.score + 0.1 * Math.exp(-d / 1500);
    }
    return cand.score + this.openingBonus(cand.firstMatchedSeq);
  }

  /**
   * How much a candidate looks like "the reciter began at a surah opening".
   *
   * The full bonus needs the words between the surah's first word and the
   * match to be accounted for: nothing, or the basmallah, which the tracker
   * consumes as a skip phrase. Anything else in that gap (the muqatta'at of
   * Al-Baqara or Aal-Imran, say) means the reciter did not start there, so
   * such a candidate only gets the tie-preserving nudge.
   */
  private openingBonus(firstMatchedSeq: number): number {
    const word = this.index.words[firstMatchedSeq];
    const surahStart = this.surahStartSeq.get(word.surah);
    if (surahStart === undefined) return 0;
    const gap = firstMatchedSeq - surahStart;
    if (gap === 0) return SURAH_OPENING_BONUS_NEAR;
    if (this.isBasmallah(surahStart, firstMatchedSeq)) {
      return SURAH_OPENING_BONUS_NEAR;
    }
    return gap <= SURAH_OPENING_MID_SEQS ? SURAH_OPENING_BONUS_MID : 0;
  }

  /** Whether index words [from, to) are exactly the opening basmallah. */
  private isBasmallah(from: number, to: number): boolean {
    const phrase = SKIP_PHRASES[1];
    if (to - from !== phrase.length) return false;
    for (let i = 0; i < phrase.length; i++) {
      if (!isWordMatch(this.index.words[from + i].norm, phrase[i])) return false;
    }
    return true;
  }

  private collectCandidates(buf: string[]): Set<number> {
    const { positionsByNorm } = this.index;
    const candidates = new Set<number>();
    // Seed from the rarest words first so the cap keeps the best seeds.
    const seeds = buf
      .map((w, i) => ({ w, i, df: positionsByNorm.get(w)?.length ?? 0 }))
      .filter((x) => x.df > 0 && x.df <= SEED_DF_CAP)
      .sort((a, b) => a.df - b.df);
    for (const { w, i } of seeds) {
      const seqs = positionsByNorm.get(w)!;
      for (const seq of seqs) {
        const start = seq - i;
        candidates.add(start < 0 ? 0 : start);
        if (candidates.size >= CANDIDATE_CAP) return candidates;
      }
    }
    return candidates;
  }

  /** Greedy alignment of the buffer against index words from `start`. */
  private alignAt(
    buf: string[],
    start: number,
    maxSeq = this.index.words.length - 1
  ): CandidateScore | null {
    const words = this.index.words;
    if (start >= words.length || start > maxSeq) return null;
    let cursor = start;
    let matched = 0;
    let simSum = 0;
    let firstMatchedSeq = -1;
    let lastMatchedSeq = -1;
    for (const w of buf) {
      // Leading junk (muqatta'at read letter-by-letter, noise) shifts the
      // reconstructed start, so the first match scans a wide window; after
      // that the alignment is tight.
      const span = matched === 0 ? buf.length + 3 : ALIGN_SKIP;
      const limit = Math.min(cursor + span, maxSeq);
      for (let j = cursor; j <= limit; j++) {
        if (isWordMatch(w, words[j].norm)) {
          matched++;
          simSum += wordSimilarity(w, words[j].norm);
          if (firstMatchedSeq < 0) firstMatchedSeq = j;
          lastMatchedSeq = j;
          cursor = j + 1;
          break;
        }
      }
      // unmatched spoken word: treat as noise, cursor stays
    }
    if (matched === 0) return null;
    const ratio = matched / buf.length;
    const avgSim = simSum / matched;
    return {
      start,
      matched,
      ratio,
      avgSim,
      firstMatchedSeq,
      lastMatchedSeq,
      score: ratio * avgSim,
    };
  }
}
