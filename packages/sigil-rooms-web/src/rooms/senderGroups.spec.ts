import { describe, expect, it } from 'vitest';
import { continuations, GROUP_WINDOW_MS, type GroupKey } from './senderGroups';

const base = Date.parse('2026-11-30T12:00:00Z');

function key(id: string, overrides: Partial<GroupKey> = {}): GroupKey {
  return { messageId: id, sender: 'ep_a', at: base, kind: 'human', keyId: 'k1', trust: null, ...overrides };
}

describe('continuations', () => {
  it('groups consecutive rows from one sender inside the window', () => {
    expect([...continuations([key('a'), key('b', { at: base + 60_000 }), key('c', { at: base + 120_000 })])]).toEqual(['b', 'c']);
  });

  it('breaks on another sender', () => {
    expect([...continuations([key('a'), key('b', { sender: 'ep_b' })])]).toEqual([]);
  });

  it('breaks when the gap is longer than the window', () => {
    expect([...continuations([key('a'), key('b', { at: base + GROUP_WINDOW_MS + 1 })])]).toEqual([]);
  });

  it('breaks when the trust state changes', () => {
    expect([...continuations([key('a'), key('b', { trust: 'unsigned' })])]).toEqual([]);
    expect([...continuations([key('a', { trust: 'failed' }), key('b')])]).toEqual([]);
  });

  it('breaks when the signing key changes', () => {
    expect([...continuations([key('a'), key('b', { keyId: 'k2' })])]).toEqual([]);
  });

  it('breaks when the actor type changes', () => {
    expect([...continuations([key('a'), key('b', { kind: 'agent' })])]).toEqual([]);
  });

  it('never groups a sender outside the roster', () => {
    expect([...continuations([key('a', { kind: 'unknown' }), key('b', { kind: 'unknown' })])]).toEqual([]);
  });

  it('breaks on a divider, event or fold', () => {
    expect([...continuations([key('a'), null, key('b')])]).toEqual([]);
  });

  it('breaks on an unreadable or backwards timestamp', () => {
    expect([...continuations([key('a'), key('b', { at: Number.NaN })])]).toEqual([]);
    expect([...continuations([key('a'), key('b', { at: base - 1 })])]).toEqual([]);
  });

  it('keeps grouping after a break once the same sender continues', () => {
    expect([...continuations([key('a'), null, key('b'), key('c')])]).toEqual(['c']);
  });
});
