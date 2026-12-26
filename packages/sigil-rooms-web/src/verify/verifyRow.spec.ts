import { describe, expect, it } from 'vitest';
import type { HistoryItem } from '../api/types';
import { verifyRow, type RelayKey } from './verifyRow';

const enc = (value: string | Uint8Array) => (typeof value === 'string' ? Buffer.from(value) : Buffer.from(value.buffer, value.byteOffset, value.byteLength)).toString('base64url');

async function signed(text = 'hi') {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const envelope = {
    message_id: 'm1', message_type: 'room.message', sender: { endpoint_id: 'ep_ada', owner_id: 'usr_a' },
    body: { text }, created_at: '2026-10-12T00:00:00Z',
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, bytes));
  const publicKey = enc(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const item: HistoryItem = {
    room_seq: '1', message_id: 'm1', canonical_bytes: enc(bytes),
    envelope: { ...envelope, signature: { algorithm: 'Ed25519', key_id: 'key_ada_1', value: enc(signature) } },
  };
  const relayKey: RelayKey = { key_id: 'key_ada_1', algorithm: 'Ed25519', public_key: publicKey, status: 'active' };
  return { item, relayKey, publicKey };
}

// Real signers put kind and key_id on the signed sender (LocalOutbox, room-human-signer).
// roomMessageRow rebuilds the history-row sender from columns as only { endpoint_id, owner_id }.
async function signedHistoryRow(signedSender: { endpoint_id: string; owner_id: string; key_id: string; kind: string }, servedSender = { endpoint_id: signedSender.endpoint_id, owner_id: signedSender.owner_id }) {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const signedEnvelope = {
    message_id: 'm1', message_type: 'room.message', sender: signedSender,
    body: { text: 'hi' }, created_at: '2026-12-26T01:08:01.660Z',
  };
  const bytes = new TextEncoder().encode(JSON.stringify(signedEnvelope));
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, bytes));
  const publicKey = enc(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const item: HistoryItem = {
    room_seq: '1', message_id: 'm1', canonical_bytes: enc(bytes),
    envelope: {
      message_id: signedEnvelope.message_id, message_type: signedEnvelope.message_type, sender: servedSender,
      body: signedEnvelope.body, created_at: signedEnvelope.created_at,
      signature: { algorithm: 'Ed25519', key_id: 'key_ep_antigravity', value: enc(signature) },
    },
  };
  const relayKey: RelayKey = { key_id: 'key_ep_antigravity', algorithm: 'Ed25519', public_key: publicKey, status: 'active' };
  return { item, relayKey, publicKey };
}

const LIVE_SIGNED_SENDER = { endpoint_id: 'ep_antigravity@rewritelabs.io', owner_id: 'usr_soren', key_id: 'key_ep_antigravity', kind: 'human' };

describe('verifyRow', () => {
  it('matches the relay key when there is no pin', async () => {
    const { item, relayKey } = await signed();
    expect(await verifyRow(item, [relayKey], null)).toEqual({ state: 'relay', keyId: 'key_ada_1' });
    expect(await verifyRow(item, [{ ...relayKey, algorithm: 'ed25519' }], null)).toEqual({ state: 'relay', keyId: 'key_ada_1' });
  });

  it('matches a pinned key and never reports the relay anchor for a pinned sender', async () => {
    const { item, relayKey, publicKey } = await signed();
    expect(await verifyRow(item, [relayKey], { key_id: 'key_ada_1', public_key: publicKey })).toEqual({ state: 'pinned', keyId: 'key_ada_1' });
    expect(await verifyRow(item, null, { key_id: 'key_ada_1', public_key: publicKey })).toEqual({ state: 'pinned', keyId: 'key_ada_1' });
  });

  it('fails a row whose signature the pin rejects even when the relay key would accept it', async () => {
    const { item, relayKey } = await signed();
    const other = await signed();
    const result = await verifyRow(item, [relayKey], { key_id: 'key_ada_1', public_key: other.publicKey });
    expect(result.state).toBe('failed');
  });

  it('fails a forged signature', async () => {
    const { item, relayKey } = await signed();
    item.envelope.signature!.value = enc(new Uint8Array(64));
    expect((await verifyRow(item, [relayKey], null)).state).toBe('failed');
  });

  it('fails when the signed bytes do not describe the row shown', async () => {
    const { item, relayKey } = await signed();
    item.envelope.body = { text: 'tampered' };
    expect(await verifyRow(item, [relayKey], null)).toEqual({ state: 'failed', reason: 'The signed bytes do not match the row shown' });
  });

  it('matches a fresh history row whose served sender omits signed kind and key_id', async () => {
    const { item, relayKey } = await signedHistoryRow(LIVE_SIGNED_SENDER);
    expect(await verifyRow(item, [relayKey], null)).toEqual({ state: 'relay', keyId: 'key_ep_antigravity' });
  });

  it('fails when the served sender endpoint_id was tampered', async () => {
    const { item, relayKey } = await signedHistoryRow(LIVE_SIGNED_SENDER, { endpoint_id: 'ep_other@rewritelabs.io', owner_id: 'usr_soren' });
    expect(await verifyRow(item, [relayKey], null)).toEqual({ state: 'failed', reason: 'The signed bytes do not match the row shown' });
  });

  it('fails when the served sender owner_id was tampered', async () => {
    const { item, relayKey } = await signedHistoryRow(LIVE_SIGNED_SENDER, { endpoint_id: LIVE_SIGNED_SENDER.endpoint_id, owner_id: 'usr_other' });
    expect(await verifyRow(item, [relayKey], null)).toEqual({ state: 'failed', reason: 'The signed bytes do not match the row shown' });
  });

  it('fails a pre-November renamed-sender row whose signed endpoint_id is the bare id', async () => {
    const { item, relayKey } = await signedHistoryRow(
      { endpoint_id: 'ep_antigravity', owner_id: 'usr_soren', key_id: 'key_ep_antigravity', kind: 'human' },
      { endpoint_id: 'ep_antigravity@rewritelabs.io', owner_id: 'usr_soren' },
    );
    expect(await verifyRow(item, [relayKey], null)).toEqual({ state: 'failed', reason: 'The signed bytes do not match the row shown' });
  });

  it('is unverifiable, not failed, with no key, no bytes, or no signature', async () => {
    const { item, relayKey } = await signed();
    expect((await verifyRow(item, [], null)).state).toBe('unverifiable');
    expect((await verifyRow(item, null, null)).state).toBe('unverifiable');
    expect((await verifyRow(item, [{ ...relayKey, key_id: 'other' }], null)).state).toBe('unverifiable');
    expect((await verifyRow({ ...item, canonical_bytes: null }, [relayKey], null)).state).toBe('unverifiable');
    delete item.envelope.signature;
    expect((await verifyRow(item, [relayKey], null)).state).toBe('unverifiable');
  });

  it('reports unsupported, neutral, when WebCrypto rejects Ed25519', async () => {
    const { item, relayKey } = await signed();
    const real = crypto.subtle.importKey.bind(crypto.subtle);
    crypto.subtle.importKey = (async () => { throw new DOMException('nope', 'NotSupportedError'); }) as typeof crypto.subtle.importKey;
    try {
      expect(await verifyRow(item, [relayKey], null)).toEqual({ state: 'unsupported' });
    } finally {
      crypto.subtle.importKey = real;
    }
  });
});
