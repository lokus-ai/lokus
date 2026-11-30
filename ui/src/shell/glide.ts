/** @part-of ui.shell */

/** How anything let go of comes to rest: one length of time and one easing, wherever it is. */
export const GLIDE = { duration: 240, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" } as const;

/** Whether the person asked for less motion: then what is let go of is put where it rests, with nothing moving. */
export const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Where something dragged or scrolled comes to rest once it is let go: how many whole steps on from where it began.
 * It is how far it was moved and how fast it was still going that decide, together: a short quick flick goes on a
 * step (speed alone never adds a whole one), a slow small move goes back. `moved` and `step` are in pixels, `speed` in pixels a millisecond.
 */
export const restAt = (moved: number, speed: number, step: number) => Math.round((moved + Math.max(-0.75 * step, Math.min(0.75 * step, speed * 160))) / step);

/** How far along the easing is at `t` (0 to 1 of the time). */
function eased(t: number): number {
  const [x1, y1, x2, y2] = GLIDE.easing.match(/[\d.]+/g)!.map(Number);
  const along = (u: number, a: number, b: number) => 3 * (1 - u) * (1 - u) * u * a + 3 * (1 - u) * u * u * b + u * u * u;
  let [low, high] = [0, 1];
  for (let i = 0; i < 20; i++) along((low + high) / 2, x1, x2) < t ? (low = (low + high) / 2) : (high = (low + high) / 2);
  return along((low + high) / 2, y1, y2);
}

/**
 * Eases elements across from where they are drawn now to `to` (pixels, one each), and tells when they are there. Returns how to stop them where they are.
 * Each is put a little further at every frame, the same way a hand moves it, so coming to rest draws nothing that moving it did not.
 */
export function glide(moving: { el: HTMLElement; to: number }[], done: () => void): () => void {
  const put = (el: HTMLElement, x: number) => void (el.style.transform = `translateX(${x}px)`);
  if (still()) return (moving.forEach((m) => put(m.el, m.to)), done(), () => undefined);
  const from = moving.map((m) => new DOMMatrixReadOnly(getComputedStyle(m.el).transform).m41);
  let [began, frame] = [0, 0];
  const step = (now: number) => {
    const t = Math.min(1, (now - (began ||= now)) / GLIDE.duration);
    moving.forEach((m, i) => put(m.el, from[i] + (m.to - from[i]) * eased(t)));
    if (t < 1) frame = requestAnimationFrame(step);
    else done();
  };
  frame = requestAnimationFrame(step);
  return () => cancelAnimationFrame(frame);
}
