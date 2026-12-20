import { describe, expect, it } from 'vitest';
import { FALLBACK_PROVIDERS, parseProviders, startUrl } from './startUrl';

describe('startUrl', () => {
  it('builds the start route for a provider', () => {
    expect(startUrl('google')).toBe('/v1/auth/oauth/google/start');
    expect(startUrl('github')).toBe('/v1/auth/oauth/github/start');
  });
});

describe('parseProviders', () => {
  it('keeps well-formed entries in order', () => {
    expect(parseProviders({ providers: [{ name: 'google', label: 'Google' }, { name: 'github', label: 'GitHub' }] })).toEqual([
      { name: 'google', label: 'Google' },
      { name: 'github', label: 'GitHub' },
    ]);
  });

  it('drops malformed entries, and falls back to GitHub when nothing usable is left', () => {
    expect(parseProviders({ providers: [{ name: '../evil', label: 'x' }, { name: 'google', label: 'Google' }] })).toEqual([{ name: 'google', label: 'Google' }]);
    expect(parseProviders({ providers: [{ name: 'Google', label: 'x' }, { name: 'x', label: '' }] })).toBe(FALLBACK_PROVIDERS);
    expect(parseProviders({})).toBe(FALLBACK_PROVIDERS);
    expect(parseProviders(null)).toBe(FALLBACK_PROVIDERS);
    expect(parseProviders({ providers: 'google' })).toBe(FALLBACK_PROVIDERS);
  });
});
