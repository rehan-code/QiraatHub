/**
 * Window scrolling for recitation follow-along.
 *
 * The scroll target moves with every recited word, often while a scroll is
 * still under way. Native smooth scrolling restarts from rest each time it is
 * re-aimed and stalls in background tabs, so FollowScroller runs a single
 * critically damped spring instead: re-aiming moves its target and keeps its
 * velocity, so the motion never jerks. It jumps when nobody would see the
 * animation or the reader asked for reduced motion.
 */

/** Keep the followed word at least this far below the viewport top... */
const BAND_TOP = 100;
/** ...and this far above its bottom, clear of the listening pill. */
const BAND_BOTTOM = 140;
/**
 * Spring rate (1/s). Critically damped, the remaining distance drops below
 * 1% after about 6.6 / OMEGA seconds: half a second.
 */
const OMEGA = 13;
/** Snap onto the target once this close (px) and this slow (px/s). */
const SETTLE_DISTANCE = 0.5;
const SETTLE_SPEED = 5;
/** scrollY moved this far from our last write: someone else scrolled. */
const TAKEOVER_DISTANCE = 2;

function viewportHeight(): number {
  return Math.max(window.innerHeight || 0, document.documentElement.clientHeight || 0);
}

/**
 * The scrollY that brings `word` into the reading band, or null when it is
 * already there or no scroll would move it. The word is centered, but never
 * so far that the top of `page` drops below the viewport top, so the first
 * lines of a page sit at the top of the screen rather than mid-screen.
 */
export function followScrollTarget(word: Element, page: Element): number | null {
  const viewportH = viewportHeight();
  if (viewportH === 0) return null;
  const rect = word.getBoundingClientRect();
  if (rect.top >= BAND_TOP && rect.bottom <= viewportH - BAND_BOTTOM) return null;

  const y = window.scrollY;
  const centered = y + rect.top + rect.height / 2 - viewportH / 2;
  const pageTop = y + page.getBoundingClientRect().top;
  const root = document.documentElement;
  const maxY = Math.max(0, root.scrollHeight - root.clientHeight);
  const target = Math.min(Math.max(centered, pageTop, 0), maxY);
  return Math.abs(target - y) < 1 ? null : target;
}

export class FollowScroller {
  private target = 0;
  private velocity = 0;
  /** The animation's position, unrounded: the browser may round scrollY. */
  private position = 0;
  /** scrollY right after our last write. */
  private written = 0;
  private lastTime = 0;
  private frame: number | null = null;

  /** Ease to `y`, re-aiming a scroll that is already under way. */
  glideTo(y: number): void {
    if (document.hidden || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.jumpTo(y);
      return;
    }
    this.target = y;
    if (this.frame !== null) return;
    this.position = this.written = window.scrollY;
    this.velocity = 0;
    this.lastTime = performance.now();
    this.frame = requestAnimationFrame(this.step);
  }

  /** Go straight to `y`, abandoning any glide. */
  jumpTo(y: number): void {
    this.cancel();
    window.scrollTo({ top: y, behavior: "instant" });
  }

  cancel(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  private step = (now: number): void => {
    this.frame = null;
    // The reader scrolled during the glide: leave the page where they put it.
    if (Math.abs(window.scrollY - this.written) > TAKEOVER_DISTANCE) return;

    // Exact critically damped step, so a long frame cannot overshoot.
    const dt = Math.max(0, now - this.lastTime) / 1000;
    this.lastTime = now;
    const offset = this.position - this.target;
    const b = this.velocity + OMEGA * offset;
    const decay = Math.exp(-OMEGA * dt);
    const nextOffset = (offset + b * dt) * decay;
    this.velocity = (this.velocity - OMEGA * b * dt) * decay;

    const settled =
      Math.abs(nextOffset) < SETTLE_DISTANCE && Math.abs(this.velocity) < SETTLE_SPEED;
    this.position = settled ? this.target : this.target + nextOffset;
    window.scrollTo({ top: this.position, behavior: "instant" });
    this.written = window.scrollY;
    if (!settled) this.frame = requestAnimationFrame(this.step);
  };
}
