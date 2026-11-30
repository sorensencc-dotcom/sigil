import { saveDensity, useDensity } from '../prefs';

export function DensityToggle() {
  const compact = useDensity() === 'compact';
  return (
    <button type="button" className="ghost" aria-pressed={compact} onClick={() => saveDensity(compact ? 'comfortable' : 'compact')}>
      {compact ? 'Compact' : 'Comfortable'}
    </button>
  );
}
