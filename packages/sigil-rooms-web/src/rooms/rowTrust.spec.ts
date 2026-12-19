import { describe, expect, it } from 'vitest';
import type { EnvelopeSignature, HistoryItem } from '../api/types';
import { rowTrust } from './rowTrust';

const SIGNED: EnvelopeSignature = { algorithm: 'Ed25519', key_id: 'k1', value: 'sig' };

function item(signature?: EnvelopeSignature): HistoryItem {
  return {
    room_seq: '1', message_id: 'm1', canonical_bytes: 'b',
    envelope: { message_id: 'm1', message_type: 'room.message', sender: { endpoint_id: 'ep_a', owner_id: 'u' }, body: { text: 'hi' }, created_at: 't', signature },
  };
}

describe('rowTrust', () => {
  it('leaves an ordinary relay-accepted signed row unmarked', () => {
    expect(rowTrust(item(SIGNED))).toBeNull();
    expect(rowTrust(item({ ...SIGNED, algorithm: 'ed25519' }))).toBeNull();
    expect(rowTrust(item(SIGNED), { verify: { state: 'relay', keyId: 'k1' } })).toBeNull();
  });

  it('marks a row with no signature as unsigned', () => {
    expect(rowTrust(item())).toBe('unsigned');
    expect(rowTrust(item({ algorithm: null, key_id: null, value: null }))).toBe('unsigned');
  });

  it('fails closed on a partial or unsupported signature', () => {
    expect(rowTrust(item({ algorithm: 'Ed25519', key_id: null, value: 'sig' }))).toBe('unverified');
    expect(rowTrust(item({ algorithm: 'Ed25519', key_id: 'k1', value: null }))).toBe('unverified');
    expect(rowTrust(item({ algorithm: 'RSA', key_id: 'k1', value: 'sig' }))).toBe('unverified');
  });

  it('marks a complete signature without signed bytes as not verifiable before any check runs', () => {
    expect(rowTrust({ ...item(SIGNED), canonical_bytes: null })).toBe('unverified');
    expect(rowTrust({ ...item(), canonical_bytes: null })).toBe('unsigned');
  });

  it('marks a row whose browser check could not run as not verifiable', () => {
    expect(rowTrust(item(SIGNED), { verify: { state: 'unsupported' } })).toBe('unverified');
    expect(rowTrust(item(SIGNED), { verify: { state: 'unverifiable', reason: 'no key' } })).toBe('unverified');
  });

  it('marks a failed check, and failure outranks every other state', () => {
    expect(rowTrust(item(SIGNED), { verify: { state: 'failed', reason: 'bad' } })).toBe('failed');
    expect(rowTrust(item(), { verify: { state: 'failed', reason: 'bad' }, held: true, checking: true })).toBe('failed');
  });

  it('marks a held message ahead of pinned, checking and unsigned', () => {
    expect(rowTrust(item(SIGNED), { held: true, verify: { state: 'pinned', keyId: 'k1' } })).toBe('held');
    expect(rowTrust(item(), { held: true })).toBe('held');
  });

  it('marks a row verified against a pinned key', () => {
    expect(rowTrust(item(SIGNED), { verify: { state: 'pinned', keyId: 'k1' } })).toBe('pinned');
  });

  it('marks a check in flight, even on a row that looks signed', () => {
    expect(rowTrust(item(SIGNED), { checking: true })).toBe('checking');
  });
});
