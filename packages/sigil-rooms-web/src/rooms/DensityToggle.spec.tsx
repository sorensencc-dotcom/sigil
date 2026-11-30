import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { applyStoredPrefs } from '../prefs';
import { DensityToggle } from './DensityToggle';

describe('DensityToggle', () => {
  afterEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.density;
    delete document.documentElement.dataset.textSize;
  });

  it('starts comfortable and switches the page to compact', async () => {
    applyStoredPrefs();
    render(<DensityToggle />);
    const button = screen.getByRole('button', { name: 'Comfortable' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    expect(document.documentElement.dataset.density).toBe('comfortable');
    await userEvent.click(button);
    expect(screen.getByRole('button', { name: 'Compact' })).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.dataset.density).toBe('compact');
    expect(localStorage.getItem('sigil.density')).toBe('compact');
  });

  it('restores a stored density before any component mounts', () => {
    localStorage.setItem('sigil.density', 'compact');
    applyStoredPrefs();
    expect(document.documentElement.dataset.density).toBe('compact');
    render(<DensityToggle />);
    expect(screen.getByRole('button', { name: 'Compact' })).toHaveAttribute('aria-pressed', 'true');
  });
});
