/** @part-of ui.search */
import { type ReactNode, useEffect, useRef, useState } from "react";

import { runCore, type SearchHit } from "../../bridge/core";

interface Props {
  onOpen(path: string): void;
  onClose(): void;
}

const LIMIT = 40;
/** A note is called what the sidebar calls it: its file name. Its folder says which one. */
const name = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
const folder = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** `[[[hit]]]` markers from the index become highlighted text. */
function highlight(snippet: string): ReactNode[] {
  return snippet.split(/\[\[\[|\]\]\]/).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}

/** Search inside every note. Results come from the Rust index as you type. */
export function SearchPalette({ onOpen, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      void runCore<SearchHit[]>("search.query", { q: query, limit: LIMIT })
        .then((found) => {
          if (!current) return;
          setHits(found);
          setIndex(0);
        })
        .catch(() => current && setHits([]));
    }, 90);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [query]);

  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const choose = (hit: SearchHit | undefined) => {
    if (!hit) return;
    onClose();
    onOpen(hit.path);
  };

  return (
    <div className="overlay top" onMouseDown={onClose}>
      <div className="palette wide" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
          value={query}
          placeholder="Search in all notes…"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "Enter") {
              // Used up here, so it does not go on into the note that opens.
              e.preventDefault();
              if (!e.nativeEvent.isComposing) choose(hits[index]);
            }
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex((i) => Math.min(i + 1, hits.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((i) => Math.max(i - 1, 0));
            }
          }}
        />
        {query.trim() && hits.length > 0 && (
          <p className="palette-count" role="status">
            {hits.length === LIMIT ? `First ${LIMIT} notes` : hits.length === 1 ? "1 note" : `${hits.length} notes`}
          </p>
        )}
        <div className="palette-list" ref={list}>
          {hits.map((hit, i) => (
            <button
              key={hit.path}
              className={`search-row${i === index ? " active" : ""}`}
              onMouseEnter={() => setIndex(i)}
              onClick={() => choose(hit)}
            >
              <span className="search-title">
                {name(hit.path)}
                {folder(hit.path) && <span className="palette-hint">{folder(hit.path)}</span>}
              </span>
              <span className="search-snippet">{highlight(hit.snippet.replace(/\s+/g, " "))}</span>
            </button>
          ))}
          {hits.length === 0 && <p className="palette-empty">{query.trim() ? "No notes match." : "Type to search."}</p>}
        </div>
      </div>
    </div>
  );
}
