import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, applySidebarWidth, clampSidebarWidth, loadSidebarWidth, saveSidebarWidth } from './prefs';

const STEP = 16;

// The draggable edge between the room list and the room. Drag it, or focus it and use the arrow
// keys (Home and End for the limits); double-click puts it back. The width is remembered.
export function SidebarResizer({ controls }: { controls: string }) {
  const [width, setWidth] = useState(loadSidebarWidth);
  const [dragging, setDragging] = useState(false);
  const left = useRef(0);

  function commit(next: number) {
    const clamped = clampSidebarWidth(next);
    setWidth(clamped);
    saveSidebarWidth(clamped);
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const sidebar = document.getElementById(controls);
    left.current = sidebar ? sidebar.getBoundingClientRect().left : 0;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
    event.preventDefault();
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!dragging) return;
    const next = clampSidebarWidth(event.clientX - left.current);
    setWidth(next);
    applySidebarWidth(next);
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    if (!dragging) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    setDragging(false);
    commit(width);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = event.key === 'ArrowLeft' ? width - STEP
      : event.key === 'ArrowRight' ? width + STEP
      : event.key === 'Home' ? SIDEBAR_MIN
      : event.key === 'End' ? SIDEBAR_MAX
      : null;
    if (next === null) return;
    event.preventDefault();
    commit(next);
  }

  return (
    <div
      className="sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize room list"
      aria-controls={controls}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      aria-valuenow={width}
      tabIndex={0}
      data-dragging={dragging || undefined}
      title="Drag to resize. Double-click to reset."
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onKeyDown}
      onDoubleClick={() => commit(SIDEBAR_DEFAULT)}
    />
  );
}
