import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RowTrustMark } from './RowTrustMark';
import { ROW_TRUST_LABEL, type RowTrustException } from './rowTrust';

// Trust marks by exception (#266, AGENTS.md "Rooms web"): every marked state gets an icon and a
// text label, and color is never the only signal. The states come from ROW_TRUST_LABEL, so a new
// state added there is checked here without editing this file.
const STATES = Object.keys(ROW_TRUST_LABEL) as RowTrustException[];

function renderMark(state: RowTrustException) {
  const { container } = render(<RowTrustMark state={state} />);
  const mark = container.querySelector('.row-trust');
  if (!mark) throw new Error(`no .row-trust mark rendered for ${state}`);
  return mark as HTMLElement;
}

describe('RowTrustMark', () => {
  it('covers every trust exception state', () => {
    expect([...STATES].sort()).toEqual(['checking', 'failed', 'held', 'pinned', 'unsigned', 'unverified']);
  });

  it.each(STATES)('shows the %s state as a text label, not only as color', (state) => {
    const mark = renderMark(state);
    expect(mark).toHaveAttribute('data-row-trust', state);
    expect(ROW_TRUST_LABEL[state].trim()).not.toBe('');
    // The label is the mark's whole readable text, so it is what a screen reader announces.
    expect(mark.textContent).toBe(ROW_TRUST_LABEL[state]);
  });

  it.each(STATES)('draws an icon for the %s state that assistive tech skips', (state) => {
    const mark = renderMark(state);
    expect(mark.querySelectorAll('svg')).toHaveLength(1);
    const icon = mark.querySelector('svg');
    if (!icon) throw new Error(`no icon rendered for ${state}`);
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    // The icon draws in the text color, so its shape, not a fill color, tells the states apart.
    const strokes = [...icon.querySelectorAll('path, circle')];
    expect(strokes.length).toBeGreaterThan(0);
    for (const stroke of strokes) expect(stroke).toHaveAttribute('stroke', 'currentColor');
  });

  it('gives every state its own label and its own icon shape', () => {
    const labels = new Set(STATES.map((state) => ROW_TRUST_LABEL[state]));
    const shapes = new Set(STATES.map((state) => renderMark(state).querySelector('svg')?.innerHTML));
    expect(labels.size).toBe(STATES.length);
    expect(shapes.size).toBe(STATES.length);
  });
});
