import { describe, expect, it } from 'vitest';
import { shortTime } from './shortTime';

const now = new Date(2026, 11, 20, 15, 0, 0);
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

describe('shortTime', () => {
  it('says now under a minute, then minutes, then hours within today', () => {
    expect(shortTime(ago(30_000), now)).toBe('now');
    expect(shortTime(ago(5 * 60_000), now)).toBe('5m');
    expect(shortTime(ago(59 * 60_000), now)).toBe('59m');
    expect(shortTime(ago(3 * 3_600_000), now)).toBe('3h');
  });

  it('says Yesterday for the previous calendar day, even under 24 hours ago', () => {
    expect(shortTime(new Date(2026, 11, 19, 23, 0).toISOString(), new Date(2026, 11, 20, 0, 30))).toBe('Yesterday');
    expect(shortTime(new Date(2026, 11, 19, 9, 0).toISOString(), now)).toBe('Yesterday');
  });

  it('uses a weekday within the week, then a date, with the year only when it differs', () => {
    const weekday = new Date(2026, 11, 16, 12, 0);
    expect(shortTime(weekday.toISOString(), now)).toBe(weekday.toLocaleDateString([], { weekday: 'short' }));
    const older = new Date(2026, 10, 3, 12, 0);
    expect(shortTime(older.toISOString(), now)).toBe(older.toLocaleDateString([], { month: 'short', day: 'numeric' }));
    const lastYear = new Date(2025, 10, 3, 12, 0);
    expect(shortTime(lastYear.toISOString(), now)).toContain('2025');
  });

  it('returns an empty string for a date it cannot read', () => {
    expect(shortTime('not a date', now)).toBe('');
  });
});
