import { useSyncExternalStore } from 'react';

// Per-viewer display settings. Both live in localStorage and land on <html> as data attributes
// before the first render, so every screen (sign-in gate, rooms, /design) uses them.

export const DENSITY_KEY = 'sigil.density';
export const TEXT_SIZE_KEY = 'sigil.textSize';

export type Density = 'comfortable' | 'compact';
export type TextSize = 'default' | 'small';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch { /* storage blocked: the setting lasts for this page only */ }
}

export function loadDensity(): Density {
  return read(DENSITY_KEY) === 'compact' ? 'compact' : 'comfortable';
}

export function loadTextSize(): TextSize {
  return read(TEXT_SIZE_KEY) === 'small' ? 'small' : 'default';
}

export function applyDensity(density: Density) {
  document.documentElement.dataset.density = density;
}

export function applyTextSize(size: TextSize) {
  document.documentElement.dataset.textSize = size;
}

// The topbar toggle and the settings page both show density, so a change from one reaches the other.
const CHANGE_EVENT = 'sigil:prefs';

export function saveDensity(density: Density) {
  write(DENSITY_KEY, density);
  applyDensity(density);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function saveTextSize(size: TextSize) {
  write(TEXT_SIZE_KEY, size);
  applyTextSize(size);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => window.removeEventListener(CHANGE_EVENT, onChange);
}

export function useDensity(): Density {
  return useSyncExternalStore(subscribe, loadDensity);
}

export function useTextSize(): TextSize {
  return useSyncExternalStore(subscribe, loadTextSize);
}

// Room list width in CSS pixels, set by dragging the sidebar's edge or with the arrow keys on it.
export const SIDEBAR_WIDTH_KEY = 'sigil.sidebarWidth';
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 480;
export const SIDEBAR_DEFAULT = 288;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT;
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)));
}

export function loadSidebarWidth(): number {
  const stored = read(SIDEBAR_WIDTH_KEY);
  return stored === null ? SIDEBAR_DEFAULT : clampSidebarWidth(Number(stored));
}

export function applySidebarWidth(width: number) {
  document.documentElement.style.setProperty('--sidebar-width', `${clampSidebarWidth(width)}px`);
}

export function saveSidebarWidth(width: number) {
  write(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)));
  applySidebarWidth(width);
}

export function applyStoredPrefs() {
  applyDensity(loadDensity());
  applyTextSize(loadTextSize());
  applySidebarWidth(loadSidebarWidth());
}
