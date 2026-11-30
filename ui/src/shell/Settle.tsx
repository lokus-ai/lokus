/** @part-of ui.shell */
import { type HTMLAttributes, useRef } from "react";

// Where the pointer last was, anywhere in the window.
const pointer = { x: -1, y: -1 };
window.addEventListener("pointermove", (e) => void ((pointer.x = e.clientX), (pointer.y = e.clientY)), { capture: true, passive: true });

/**
 * A group of choices that send or delete something. A click that comes within a moment of the
 * group appearing, from a pointer that has not moved since, was aimed at what stood there before,
 * so it is ignored; so is a key pressed in that moment. A pointer that came over to the group
 * meant it. The moment is fixed: half a second from appearing, however often it is clicked meanwhile.
 */
export function Settle(p: HTMLAttributes<HTMLDivElement>) {
  const quiet = useRef(performance.now() + 500);
  const was = useRef({ ...pointer });
  return (
    <div
      {...p}
      // A key still held from before the choices appeared never chooses one.
      onKeyDownCapture={(e) => e.repeat && e.preventDefault()}
      onClickCapture={(e) => {
        if (performance.now() >= quiet.current) return;
        if (e.detail > 0 && Math.hypot(e.clientX - was.current.x, e.clientY - was.current.y) > 4) return;
        e.stopPropagation();
        e.preventDefault();
      }}
    />
  );
}
