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

/** Eases elements across from where they are drawn now to `to` (pixels, one each), and tells when they are there. Returns how to stop them where they are. */
export function glide(moving: { el: HTMLElement; to: number }[], done: () => void): () => void {
  const put = (el: HTMLElement, x: number) => void (el.style.transform = `translateX(${x}px)`);
  const at = (el: HTMLElement) => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41;
  if (still()) return (moving.forEach((m) => put(m.el, m.to)), done(), () => undefined);
  const runs = moving.map((m) => m.el.animate([{ transform: `translateX(${at(m.el)}px)` }, { transform: `translateX(${m.to}px)` }], GLIDE));
  let over = false;
  const end = (stopped: boolean) => {
    if (over) return;
    over = true;
    moving.forEach((m, i) => (put(m.el, stopped ? at(m.el) : m.to), runs[i].cancel()));
    if (!stopped) done();
  };
  runs[0]?.finished.then(() => end(false), () => undefined);
  return () => end(true);
}
