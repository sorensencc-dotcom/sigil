import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createP2pHost } from './p2p-host.mjs';
import { createMemoryRepository } from '../../../cli/memory-repository.mjs';
import { wireControlProtocol, ping, signRevocationTombstone, sendRevokeKey } from './p2p-control-protocol.mjs';

function makeIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }), private_key_pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

test('ping over /sigil/control/1.0.0 gets a pong from the remote peer', async () => {
  const hostA = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  const hostB = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  try {
    wireControlProtocol(hostB);
    const [addrB] = hostB.getMultiaddrs();
    const response = await ping(hostA, addrB);
    assert.equal(response.pong, true);
    assert.equal(response.peer_id, hostB.peerId.toString());
  } finally {
    await hostA.stop();
    await hostB.stop();
  }
});

test('m2: a peer that dials and never sends a frame gets the stream closed by the remote (server-side read timeout), not left open indefinitely', async () => {
  const hostA = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  const hostB = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  try {
    wireControlProtocol(hostB, { readTimeoutMs: 100 });
    const [addrB] = hostB.getMultiaddrs();
    // Dial the protocol directly and never write anything -- unlike ping(),
    // which always sends a frame immediately. The server side's read
    // timeout, not this client, is what must close the stream.
    const rawStream = await hostA.dialProtocol(addrB, '/sigil/control/1.0.0');
    // 100ms read timeout vs. an 8s wait cap: generous margin for the full
    // repo suite's observed CPU contention under many concurrent libp2p
    // hosts (the sibling CLI p2p test has been seen to take ~7.6s for a
    // startup that's <2s in isolation).
    const remoteClosed = await new Promise((resolve) => {
      rawStream.addEventListener('close', () => resolve(true), { once: true });
      setTimeout(() => resolve(false), 8000);
    });
    assert.equal(remoteClosed, true);
  } finally {
    await hostA.stop();
    await hostB.stop();
  }
});

function spkiBase64Url(publicKeyPem) {
  return crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }).toString('base64url');
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test('revoke_key verifies signature (active or recovery key), persists tombstone, gossips to pinned peers, and ignores duplicates', async () => {
  const hostA = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  const hostB = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  const hostC = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  const hostStaged = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  try {
    const repoB = createMemoryRepository();
    const repoC = createMemoryRepository();
    const repoStaged = createMemoryRepository();

    const compromised = makeIdentity();
    const recovery = makeIdentity();
    const compPub = spkiBase64Url(compromised.public_key_pem);
    const recPub = spkiBase64Url(recovery.public_key_pem);
    const domain = 'victim.example.com';

    await repoB.upsertPeer({ domain, relayUrl: 'https://victim.example.com/v1', keys: [{ kid: 'k-comp', alg: 'Ed25519', publicKey: compPub }], trustMode: 'tofu' });
    await repoB.upsertPeer({ domain: 'peer-c.example.com', relayUrl: 'https://peer-c.example.com/v1', keys: [{ kid: 'kc', alg: 'Ed25519', publicKey: 'pub-c' }], trustMode: 'static' });
    await repoB.upsertPeer({ domain: 'staged.example.com', relayUrl: 'https://staged.example.com/v1', keys: [{ kid: 'ks', alg: 'Ed25519', publicKey: 'pub-s' }], trustMode: 'staged' });

    await repoC.upsertPeer({ domain, relayUrl: 'https://victim.example.com/v1', keys: [{ kid: 'k-comp', alg: 'Ed25519', publicKey: compPub }], trustMode: 'tofu' });
    await repoStaged.upsertPeer({ domain, relayUrl: 'https://victim.example.com/v1', keys: [{ kid: 'k-comp', alg: 'Ed25519', publicKey: compPub }], trustMode: 'tofu' });

    const recoveryMap = new Map([[domain, [{ kid: 'k-rec', alg: 'Ed25519', publicKey: recPub }]]]);
    const [addrC] = hostC.getMultiaddrs();
    const [addrStaged] = hostStaged.getMultiaddrs();

    wireControlProtocol(hostB, {
      repository: repoB,
      recoveryKeysByDomain: recoveryMap,
      gossipPeers: [
        { domain: 'peer-c.example.com', peerIdOrMultiaddr: addrC },
        { domain: 'staged.example.com', peerIdOrMultiaddr: addrStaged },
      ],
    });
    wireControlProtocol(hostC, { repository: repoC, recoveryKeysByDomain: recoveryMap });
    wireControlProtocol(hostStaged, { repository: repoStaged, recoveryKeysByDomain: recoveryMap });

    const [addrB] = hostB.getMultiaddrs();
    const frame = signRevocationTombstone({
      domain,
      revokedKid: 'k-comp',
      revokedPublicKey: compPub,
      revokedByKid: 'k-rec',
      privateKeyPem: recovery.private_key_pem,
    });

    await sendRevokeKey(hostA, addrB, frame);
    assert.equal(await waitFor(() => repoC.isPeerKeyRevoked({ kid: 'k-comp' })), true);
    assert.equal(await repoB.isPeerKeyRevoked({ kid: 'k-comp' }), true);
    assert.equal(await repoStaged.isPeerKeyRevoked({ kid: 'k-comp' }), false, 'never gossips to staged peers');

    // Duplicate tombstone is ignored idempotently without re-gossiping or extra audit events
    const auditBefore = repoB._debugGetAuditEvents().length;
    await sendRevokeKey(hostA, addrB, frame);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(repoB._debugGetAuditEvents().length, auditBefore);
  } finally {
    await hostA.stop();
    await hostB.stop();
    await hostC.stop();
    await hostStaged.stop();
  }
});

test('revoke_key rejects invalid signatures, oversized frames, and rate-limited peers', async () => {
  const hostA = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  const hostB = await createP2pHost({ identity: makeIdentity(), listenAddrs: ['/ip4/127.0.0.1/tcp/0'] });
  try {
    const repoB = createMemoryRepository();
    const key1 = makeIdentity();
    const attacker = makeIdentity();
    const pub1 = spkiBase64Url(key1.public_key_pem);
    await repoB.upsertPeer({ domain: 'victim.example.com', relayUrl: 'https://victim.example.com/v1', keys: [{ kid: 'k1', alg: 'Ed25519', publicKey: pub1 }], trustMode: 'tofu' });

    wireControlProtocol(hostB, { repository: repoB, maxRevocationsPerWindow: 1 });
    const [addrB] = hostB.getMultiaddrs();

    const forged = signRevocationTombstone({
      domain: 'victim.example.com',
      revokedKid: 'k1',
      revokedPublicKey: pub1,
      revokedByKid: 'k1',
      privateKeyPem: attacker.private_key_pem,
    });
    await sendRevokeKey(hostA, addrB, forged);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await repoB.isPeerKeyRevoked({ kid: 'k1' }), false);

    // Rate limit: 1st invalid attempt consumed the window, so a 2nd valid one in the same window is dropped
    const valid = signRevocationTombstone({
      domain: 'victim.example.com',
      revokedKid: 'k1',
      revokedPublicKey: pub1,
      revokedByKid: 'k1',
      privateKeyPem: key1.private_key_pem,
    });
    await sendRevokeKey(hostA, addrB, valid);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await repoB.isPeerKeyRevoked({ kid: 'k1' }), false);

    await assert.rejects(() => sendRevokeKey(hostA, addrB, { ...valid, domain: 'x'.repeat(5000) }), /MAX_FRAME_SIZE/);
  } finally {
    await hostA.stop();
    await hostB.stop();
  }
});
