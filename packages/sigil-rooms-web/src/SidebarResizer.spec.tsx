import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, SIDEBAR_WIDTH_KEY, applyStoredPrefs, clampSidebarWidth, loadSidebarWidth } from './prefs';
import { SidebarResizer } from './SidebarResizer';

const cssWidth = () => document.documentElement.style.getPropertyValue('--sidebar-width');

function renderResizer() {
  render(
    <div>
      <aside id="rooms-drawer" />
      <SidebarResizer controls="rooms-drawer" />
    </div>,
  );
  return screen.getByRole('separator', { name: 'Resize room list' });
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.style.removeProperty('--sidebar-width');
});

describe('sidebar width prefs', () => {
  it('clamps to the allowed range and falls back to the default', () => {
    expect(clampSidebarWidth(50)).toBe(SIDEBAR_MIN);
    expect(clampSidebarWidth(9999)).toBe(SIDEBAR_MAX);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT);
    expect(loadSidebarWidth()).toBe(SIDEBAR_DEFAULT);
    localStorage.setItem(SIDEBAR_WIDTH_KEY, 'garbage');
    expect(loadSidebarWidth()).toBe(SIDEBAR_DEFAULT);
    localStorage.setItem(SIDEBAR_WIDTH_KEY, '320');
    expect(loadSidebarWidth()).toBe(320);
  });

  it('applies the stored width before the first render', () => {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, '340');
    applyStoredPrefs();
    expect(cssWidth()).toBe('340px');
  });
});

describe('SidebarResizer', () => {
  it('is a focusable vertical separator that reports its width', () => {
    const handle = renderResizer();
    expect(handle).toHaveAttribute('aria-orientation', 'vertical');
    expect(handle).toHaveAttribute('aria-controls', 'rooms-drawer');
    expect(handle).toHaveAttribute('tabindex', '0');
    expect(handle).toHaveAttribute('aria-valuenow', String(SIDEBAR_DEFAULT));
    expect(handle).toHaveAttribute('aria-valuemin', String(SIDEBAR_MIN));
    expect(handle).toHaveAttribute('aria-valuemax', String(SIDEBAR_MAX));
  });

  it('changes width with the arrow keys, Home and End, and remembers it', () => {
    const handle = renderResizer();
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(handle).toHaveAttribute('aria-valuenow', String(SIDEBAR_DEFAULT + 16));
    expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe(String(SIDEBAR_DEFAULT + 16));
    expect(cssWidth()).toBe(`${SIDEBAR_DEFAULT + 16}px`);
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(handle).toHaveAttribute('aria-valuenow', String(SIDEBAR_DEFAULT - 16));
    fireEvent.keyDown(handle, { key: 'End' });
    expect(handle).toHaveAttribute('aria-valuenow', String(SIDEBAR_MAX));
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(handle).toHaveAttribute('aria-valuenow', String(SIDEBAR_MIN));
  });

  it('follows a drag, saves on release, and resets on double-click', () => {
    const handle = renderResizer();
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 288 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 360 });
    expect(handle).toHaveAttribute('aria-valuenow', '360');
    expect(cssWidth()).toBe('360px');
    expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBeNull();
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 360 });
    expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe('360');
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 100 });
    expect(handle).toHaveAttribute('aria-valuenow', '360');
    fireEvent.doubleClick(handle);
    expect(handle).toHaveAttribute('aria-valuenow', String(SIDEBAR_DEFAULT));
    expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe(String(SIDEBAR_DEFAULT));
  });

  it('never drags past the limits', () => {
    const handle = renderResizer();
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 288 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 20 });
    expect(handle).toHaveAttribute('aria-valuenow', String(SIDEBAR_MIN));
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 5000 });
    expect(handle).toHaveAttribute('aria-valuenow', String(SIDEBAR_MAX));
  });
});
