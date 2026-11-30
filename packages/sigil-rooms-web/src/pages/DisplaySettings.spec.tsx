import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { applyStoredPrefs } from '../prefs';
import { DensityToggle } from '../rooms/DensityToggle';
import { DisplaySettings } from './DisplaySettings';

describe('DisplaySettings', () => {
  afterEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.density;
    delete document.documentElement.dataset.textSize;
  });

  it('persists text size and applies it to the page', async () => {
    applyStoredPrefs();
    render(<DisplaySettings />);
    expect(document.documentElement.dataset.textSize).toBe('default');
    await userEvent.click(screen.getByRole('radio', { name: 'Small' }));
    expect(screen.getByRole('radio', { name: 'Small' })).toBeChecked();
    expect(document.documentElement.dataset.textSize).toBe('small');
    expect(localStorage.getItem('sigil.textSize')).toBe('small');
  });

  it('restores a stored text size at boot and ignores unknown values', () => {
    localStorage.setItem('sigil.textSize', 'small');
    applyStoredPrefs();
    expect(document.documentElement.dataset.textSize).toBe('small');
    localStorage.setItem('sigil.textSize', 'huge');
    applyStoredPrefs();
    expect(document.documentElement.dataset.textSize).toBe('default');
  });

  it('keeps the topbar density toggle in step with the settings choice', async () => {
    applyStoredPrefs();
    render(<><DensityToggle /><DisplaySettings /></>);
    await userEvent.click(screen.getByRole('radio', { name: 'Compact' }));
    expect(screen.getByRole('button', { name: 'Compact' })).toHaveAttribute('aria-pressed', 'true');
    expect(localStorage.getItem('sigil.density')).toBe('compact');
  });
});
