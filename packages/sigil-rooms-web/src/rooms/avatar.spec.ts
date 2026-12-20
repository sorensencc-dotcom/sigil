import { describe, expect, it } from 'vitest';
import { AVATAR_COLORS, GLYPH_SIZE, agentGlyph, idMonogram, initialsFor, senderAvatarColor } from './avatar';

const ids = Array.from({ length: 500 }, (_, i) => `ep_agent_${i}`);
const key = (glyph: boolean[][]) => glyph.map((row) => row.map((on) => (on ? '#' : '.')).join('')).join('/');

describe('senderAvatarColor', () => {
  it('is stable, in range, and uses every color', () => {
    expect(senderAvatarColor('ep_dana_bot')).toBe(senderAvatarColor('ep_dana_bot'));
    for (const id of ids) {
      expect(senderAvatarColor(id)).toBeGreaterThanOrEqual(0);
      expect(senderAvatarColor(id)).toBeLessThan(AVATAR_COLORS);
    }
    expect(new Set(ids.map(senderAvatarColor)).size).toBe(AVATAR_COLORS);
  });
});

describe('initialsFor', () => {
  it('takes the first letter of a one-word name and the first and last of a longer one', () => {
    expect(initialsFor('Dana', 'ep_dana')).toBe('D');
    expect(initialsFor('dana ruiz', 'ep_dana')).toBe('DR');
    expect(initialsFor('Mary Jo van Dyke', 'ep_m')).toBe('MD');
    expect(initialsFor('release_bot', 'ep_r')).toBe('RB');
  });

  it('handles letters outside ASCII and skips leading punctuation', () => {
    expect(initialsFor('Émile Zola', 'ep_e')).toBe('ÉZ');
    expect(initialsFor('(Ops) Team', 'ep_o')).toBe('OT');
  });

  it('falls back to the id monogram for an empty name or a name that is the id', () => {
    expect(initialsFor('', 'ep_stranger')).toBe('ST');
    expect(initialsFor(undefined, 'ep_stranger')).toBe('ST');
    expect(initialsFor('ep_stranger', 'ep_stranger')).toBe('ST');
    expect(initialsFor('  — ', 'ep_x')).toBe('XX');
    expect(idMonogram('ep_')).toBe('??');
  });
});

describe('agentGlyph', () => {
  it('is a stable 5x5 grid, mirrored left to right', () => {
    for (const id of ids) {
      const glyph = agentGlyph(id);
      expect(glyph).toHaveLength(GLYPH_SIZE);
      for (const row of glyph) {
        expect(row).toHaveLength(GLYPH_SIZE);
        expect(row).toEqual([...row].reverse());
      }
      expect(key(agentGlyph(id))).toBe(key(glyph));
    }
  });

  it('is never close to empty or solid', () => {
    for (const id of ids) {
      const count = agentGlyph(id).flat().filter(Boolean).length;
      expect(count).toBeGreaterThanOrEqual(6);
      expect(count).toBeLessThanOrEqual(17);
    }
  });

  it('gives near-identical ids different glyphs', () => {
    expect(key(agentGlyph('ep_claude'))).not.toBe(key(agentGlyph('ep_claude2')));
    // 500 ids over 2^15 patterns: a handful of shared glyphs at most.
    expect(new Set(ids.map((id) => key(agentGlyph(id)))).size).toBeGreaterThan(490);
  });
});
