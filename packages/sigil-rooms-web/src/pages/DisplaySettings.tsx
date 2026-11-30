import { saveDensity, saveTextSize, useDensity, useTextSize, type Density, type TextSize } from '../prefs';

const DENSITIES: { value: Density; label: string }[] = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
];

const TEXT_SIZES: { value: TextSize; label: string }[] = [
  { value: 'default', label: 'Default' },
  { value: 'small', label: 'Small' },
];

// Both settings are per viewer and stay in this browser (sigil.density, sigil.textSize).
export function DisplaySettings() {
  const density = useDensity();
  const textSize = useTextSize();
  return (
    <section aria-labelledby="display-settings-title" className="display-settings">
      <h2 id="display-settings-title">Display</h2>
      <fieldset>
        <legend>Density</legend>
        {DENSITIES.map((option) => (
          <label key={option.value}>
            <input type="radio" name="density" value={option.value} checked={density === option.value} onChange={() => saveDensity(option.value)} />
            {option.label}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>Text size</legend>
        {TEXT_SIZES.map((option) => (
          <label key={option.value}>
            <input type="radio" name="text-size" value={option.value} checked={textSize === option.value} onChange={() => saveTextSize(option.value)} />
            {option.label}
          </label>
        ))}
      </fieldset>
      <p className="settings-note">Saved in this browser only.</p>
    </section>
  );
}
