/** @part-of ui.calendar */

/** Shows what an element's `title` says in the app's own look, instead of the system's grey box. Returns how to stop. */
export function ownTips(root: HTMLElement): () => void {
  const tip = document.body.appendChild(document.createElement("div"));
  tip.className = "cal-hint";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  let wait = 0;
  let pressed: HTMLElement | null = null;
  let shown: HTMLElement | null = null;
  const hide = () => (window.clearTimeout(wait), (tip.hidden = true), (shown = null));
  const over = (e: Event) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[title], [data-tip]");
    // Not for what was just pressed: the answer to a click is the click's own.
    if (!el || !root.contains(el) || el === pressed) return hide();
    // The words move off `title` so the system shows nothing of its own; a control named only by them keeps its name.
    const said = el.getAttribute("title");
    if (said !== null) {
      el.dataset.tip = said;
      el.removeAttribute("title");
      if (!el.getAttribute("aria-label") && !el.textContent?.trim()) el.setAttribute("aria-label", said);
    }
    const text = el.dataset.tip;
    hide();
    // Words marked `data-cut` are said again only when the element does not show them whole.
    if (!text || ("cut" in el.dataset && el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)) return;
    wait = window.setTimeout(() => {
      if (!el.isConnected) return;
      tip.textContent = el.dataset.tip ?? text;
      tip.hidden = false;
      shown = el;
      // Measured from the corner, so the edge of the window does not narrow it first.
      const box = el.getBoundingClientRect();
      // A guest's line (`data-side="in"`) stays inside the panel: no wider than its row, over the row above it.
      const inside = el.dataset.side === "in";
      Object.assign(tip.style, { left: "0px", top: "0px", maxWidth: inside ? `${box.width}px` : "" });
      const mine = tip.getBoundingClientRect();
      // Above a cut title when there is room, so what is under it (an event's own time) stays in view.
      const below = !("cut" in el.dataset && box.top - 6 - mine.height >= 8) && box.bottom + 6 + mine.height <= window.innerHeight;
      // Beside a row of a list (`data-side` on it, or on the panel row it is the field of) when there is room, so the rows above and below it stay in view.
      const beside = !inside && ("side" in el.dataset || !!el.closest(".cal-row[data-side]")) && box.left - 8 - mine.width >= 8;
      if (inside) return void Object.assign(tip.style, { left: `${box.left}px`, top: `${box.top - 4 - mine.height >= 8 ? box.top - 4 - mine.height : box.bottom + 4}px` });
      tip.style.left = `${beside ? box.left - 8 - mine.width : Math.max(8, Math.min(window.innerWidth - mine.width - 8, box.left + box.width / 2 - mine.width / 2))}px`;
      tip.style.top = `${Math.max(8, beside ? box.top + box.height / 2 - mine.height / 2 : below ? box.bottom + 6 : box.top - 6 - mine.height)}px`;
    }, 500);
  };
  const stop = new AbortController();
  // What it says changed while it is showing (a guest answered): the words follow, with the pointer where it was.
  const changed = new MutationObserver((all) => {
    for (const { target } of all) {
      const said = target === shown ? shown.getAttribute("title") : null;
      if (said === null || !shown) continue;
      shown.dataset.tip = said;
      shown.removeAttribute("title");
      tip.textContent = said;
    }
  });
  changed.observe(root, { attributes: true, attributeFilter: ["title"], subtree: true });
  for (const name of ["pointerover", "focusin"]) root.addEventListener(name, over, { signal: stop.signal });
  root.addEventListener("pointerdown", (e) => ((pressed = (e.target as HTMLElement).closest<HTMLElement>("[title], [data-tip]")), hide()), { signal: stop.signal });
  root.addEventListener("pointerout", (e) => (e.target as HTMLElement).closest("[data-tip]") === pressed && !pressed?.contains(e.relatedTarget as Node) && (pressed = null), { signal: stop.signal });
  for (const name of ["pointerleave", "focusout", "keydown"]) root.addEventListener(name, hide, { signal: stop.signal });
  window.addEventListener("scroll", hide, { signal: stop.signal, capture: true });
  return () => (stop.abort(), changed.disconnect(), hide(), tip.remove());
}
