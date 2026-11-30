/** @part-of ui.editor */
import { closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel, search, SearchQuery, searchPanelOpen, setSearchQuery } from "@codemirror/search";
import type { EditorState, Extension } from "@codemirror/state";
import { EditorView, type Panel, type ViewUpdate } from "@codemirror/view";

/** Counting stops here; a longer note says "1000+". */
const MOST = 1000;

/** Which match the cursor is on (0 when on none), and how many there are. */
function count(state: EditorState, query: SearchQuery): { at: number; total: number } {
  if (!query.valid) return { at: 0, total: 0 };
  const { from, to } = state.selection.main;
  const cursor = query.getCursor(state);
  let total = 0;
  let at = 0;
  for (let next = cursor.next(); !next.done && total < MOST; next = cursor.next()) {
    total++;
    if (next.value.from === from && next.value.to === to) at = total;
  }
  return { at, total };
}

/** The find bar: the editor's own search, with a box, a count, previous, next and close. */
function findBar(view: EditorView): Panel {
  const dom = document.createElement("div");
  dom.className = "find-bar";
  dom.setAttribute("role", "search");
  const input = document.createElement("input");
  input.placeholder = "Find in this note…";
  input.setAttribute("aria-label", "Find in this note");
  input.spellcheck = false;
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.setAttribute("autocorrect", "off");
  // Next and previous, not the app's Cmd+G, while the keyboard is in this box.
  input.dataset.keys = "Mod-g Mod-Shift-g";
  input.value = getSearchQuery(view.state).search;
  const tally = document.createElement("span");
  tally.className = "find-count";
  tally.setAttribute("role", "status");
  const button = (label: string, text: string, run: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.textContent = text;
    // The box keeps the keyboard, so the next key is still part of what is looked for.
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = run;
    return b;
  };
  const close = () => {
    closeSearchPanel(view);
    view.focus();
  };
  const show = (state: EditorState) => {
    const query = getSearchQuery(state);
    const { at, total } = count(state, query);
    tally.textContent = !query.search ? "" : total === 0 ? "No matches" : `${at || "–"} of ${total >= MOST ? `${MOST}+` : total}`;
    dom.classList.toggle("none", Boolean(query.search) && total === 0);
  };
  // The box is not marked as the search's main field: the search would select all of it after every
  // step to a match, and the next letter typed would replace the word.
  input.oninput = () => {
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: input.value, literal: true })) });
    // Go to the first match from where the cursor is, without leaving the box.
    if (input.value) findNext(view);
  };
  input.onkeydown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      (e.shiftKey ? findPrevious : findNext)(view);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "g") {
      e.preventDefault();
      e.stopPropagation();
      (e.shiftKey ? findPrevious : findNext)(view);
    }
  };
  dom.append(input, tally, button("Previous match (Shift+Enter)", "↑", () => findPrevious(view)), button("Next match (Enter)", "↓", () => findNext(view)), button("Close (Escape)", "×", close));
  show(view.state);
  // While the bar is open Cmd+G and Shift+Cmd+G are next and previous wherever the keyboard is: in the
  // note, the sidebar or nowhere. The app's own Cmd+G steps aside for a bar that says so.
  dom.dataset.keysOpen = "Mod-g Mod-Shift-g";
  const step = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "g" || e.target === input || !dom.offsetParent) return;
    e.preventDefault();
    e.stopPropagation();
    (e.shiftKey ? findPrevious : findNext)(view);
  };
  return {
    dom,
    top: true,
    mount: () => {
      input.focus();
      input.select();
      window.addEventListener("keydown", step, true);
    },
    destroy: () => window.removeEventListener("keydown", step, true),
    update(u: ViewUpdate) {
      const query = getSearchQuery(u.state);
      if (query.search !== input.value && document.activeElement !== input) input.value = query.search;
      if (u.docChanged || u.selectionSet || query !== getSearchQuery(u.startState)) show(u.state);
    },
  };
}

/** Find in the note. Moving between matches selects them; nothing is ever typed into the note. */
export const find: Extension = search({ top: true, createPanel: findBar, scrollToMatch: (range) => EditorView.scrollIntoView(range, { y: "center" }) });

/** Open the find bar, or put the keyboard back in it when it is already open. */
export function openFind(view: EditorView): void {
  if (!searchPanelOpen(view.state)) {
    openSearchPanel(view);
    return;
  }
  const input = view.dom.querySelector<HTMLInputElement>(".find-bar input");
  input?.focus();
  input?.select();
}
