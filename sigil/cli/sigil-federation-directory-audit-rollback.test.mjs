import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createMemoryRepository } from './memory-repository.mjs';
import { createIdentity, saveIdentity } from './identity.mjs';
import { addEndpointToRegistry } from './registry-store.mjs';
import {
  cmdFederationInviteCreate,
  cmdFederationInviteRevoke,
  cmdFederationInviteRedeem,
  cmdFederationLinkConfirm,
  cmdFederationLinkRevoke,
} from './sigil.mjs';

function makeTxAwareRepository() {
  const repo = createMemoryRepository();
  const outbox = new Map();
  const txOutboxRollbacks = new AsyncLocalStorage();
  const origWithTransaction = repo.withTransaction.bind(repo);
  const origRecordAuditEvent = repo.recordAuditEvent.bind(repo);

  let failingEventType = null;

  repo.withTransaction = (fn) => origWithTransaction(async (client) => {
    const undos = [];
    return txOutboxRollbacks.run(undos, async () => {
      try {
        return await fn(client);
      } catch (error) {
        for (const undo of undos.reverse()) undo();
        throw error;
      }
    });
  });

  // Simulates PostgresRepository.enqueueFederationForward while verifying the
  // CLI handler invokes it inside an active withTransaction scope.
  repo.enqueueFederationForward = async (row) => {
    const undos = txOutboxRollbacks.getStore();
    assert.ok(undos, 'enqueueFederationForward must execute inside repository.withTransaction');
    const key = `${row.messageId}:${row.idempotencyKey}`;
    const had = outbox.has(key);
    const prev = outbox.get(key);
    undos.push(() => {
      if (had) outbox.set(key, prev);
      else outbox.delete(key);
    });
    outbox.set(key, row);
    return { row, inserted: !had };
  };

  repo.recordAuditEvent = async (event) => {
    if (failingEventType && event.eventType === failingEventType) {
      throw new Error(`injected audit failure for ${event.eventType}`);
    }
    return origRecordAuditEvent(event);
  };

  return {
    repo,
    outbox,
    failAuditEventType(eventType) {
      failingEventType = eventType;
      return () => { failingEventType = null; };
    },
    auditCount(eventType, subjectId) {
      return repo._debugGetAuditEvents()
        .filter((e) => e.event_type === eventType && (subjectId == null || e.subject_id === subjectId))
        .length;
    },
    outboxCount(messageId, kind) {
      return [...outbox.values()]
        .filter((row) => row.messageId === messageId && row.kind === kind)
        .length;
    },
    runWithRepository: async (_args, _requireMsg, fn) => fn(repo),
  };
}

async function makeFixtures(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sigil-fed-dir-audit-unit-'));
  const prevExitCode = process.exitCode;
  t.after(async () => {
    process.exitCode = prevExitCode;
    await fs.rm(dir, { recursive: true, force: true });
  });

  const alice = createIdentity({ ownerId: 'usr_alice@local.example', endpointId: 'ep_alice@local.example', kind: 'human' });
  const bob = createIdentity({ ownerId: 'usr_bob@local.example', endpointId: 'ep_bob@local.example', kind: 'human' });
  const alicePath = path.join(dir, 'alice.identity.json');
  const bobPath = path.join(dir, 'bob.identity.json');
  const registryPath = path.join(dir, 'registry.json');
  saveIdentity(alicePath, alice);
  saveIdentity(bobPath, bob);
  addEndpointToRegistry(registryPath, alice);
  addEndpointToRegistry(registryPath, bob);
  return { dir, alice, bob, alicePath, bobPath, registryPath };
}

async function captureConsole(fn) {
  const stdout = [];
  const stderr = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args) => stdout.push(args.join(' '));
  console.error = (...args) => stderr.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origError;
  }
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

test('memory-repository withTransaction rolls back federation-directory invite/link mutations and audit events on throw', async () => {
  const repo = createMemoryRepository();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3_600_000);

  // Create invite + audit inside a failing tx -> both rolled back.
  const abortedInviteRef = crypto.randomUUID();
  await assert.rejects(() => repo.withTransaction(async () => {
    await repo.createFederationDirectoryInvite({
      linkRef: abortedInviteRef,
      issuerEndpointId: 'ep_alice@local.example',
      issuerOwnerId: 'usr_alice@local.example',
      peerDomain: 'b.example',
      codeHash: 'hash_1',
      expiresAt,
      now,
    });
    await repo.recordAuditEvent({ eventType: 'federation_directory.invite_created', subjectId: abortedInviteRef, now });
    throw new Error('abort invite create');
  }), /abort invite create/);
  assert.equal(await repo.getFederationDirectoryInviteByRef(abortedInviteRef), null);
  assert.equal(repo._debugGetAuditEvents().length, 0);

  // Seed a committed pending invite, then roll back revoke + redeem.
  const inviteRef = crypto.randomUUID();
  const { invite_id: inviteId } = await repo.createFederationDirectoryInvite({
    linkRef: inviteRef,
    issuerEndpointId: 'ep_alice@local.example',
    issuerOwnerId: 'usr_alice@local.example',
    peerDomain: 'b.example',
    codeHash: 'hash_2',
    expiresAt,
    now,
  });

  await assert.rejects(() => repo.withTransaction(async () => {
    assert.deepEqual(await repo.revokeFederationDirectoryInvite(inviteRef), { updated: 1 });
    await repo.recordAuditEvent({ eventType: 'federation_directory.invite_revoked', subjectId: inviteRef, now });
    throw new Error('abort invite revoke');
  }), /abort invite revoke/);
  assert.equal((await repo.getFederationDirectoryInviteByRef(inviteRef)).status, 'pending');
  assert.equal(repo._debugGetAuditEvents().length, 0);

  await assert.rejects(() => repo.withTransaction(async () => {
    assert.deepEqual(
      await repo.markFederationDirectoryInviteRedeemed(inviteId, { owner_id: 'usr_carol@b.example', endpoint_id: 'ep_carol@b.example' }, now),
      { updated: 1 },
    );
    throw new Error('abort invite redeem');
  }), /abort invite redeem/);
  const inviteAfter = await repo.getFederationDirectoryInviteByRef(inviteRef);
  assert.equal(inviteAfter.status, 'pending');
  assert.equal(inviteAfter.redeemed_by_owner_id, null);

  // Link create rollback.
  const abortedLinkRef = crypto.randomUUID();
  await assert.rejects(() => repo.withTransaction(async () => {
    await repo.createFederationDirectoryLink({
      linkRef: abortedLinkRef,
      localOwnerId: 'usr_alice@local.example',
      localEndpointId: 'ep_alice@local.example',
      remoteOwnerId: 'usr_carol@b.example',
      remoteEndpointId: 'ep_carol@b.example',
      remoteDomain: 'b.example',
      role: 'issuer',
      initiatedVia: 'invite',
      status: 'pending',
      localConfirmedAt: null,
      remoteConfirmedAt: now,
      sourceInviteId: null,
      peerDomain: 'b.example',
    });
    await repo.recordAuditEvent({ eventType: 'federation_directory.link_created', subjectId: abortedLinkRef, now });
    throw new Error('abort link create');
  }), /abort link create/);
  assert.equal(await repo.getFederationDirectoryLinkByRef(abortedLinkRef), null);
  assert.equal(repo._debugGetAuditEvents().length, 0);

  // Seed committed pending link, then roll back confirmation, revocation, and expiry.
  const linkRef = crypto.randomUUID();
  await repo.createFederationDirectoryLink({
    linkRef,
    localOwnerId: 'usr_alice@local.example',
    localEndpointId: 'ep_alice@local.example',
    remoteOwnerId: 'usr_carol@b.example',
    remoteEndpointId: 'ep_carol@b.example',
    remoteDomain: 'b.example',
    role: 'issuer',
    initiatedVia: 'invite',
    status: 'pending',
    localConfirmedAt: null,
    remoteConfirmedAt: now,
    sourceInviteId: null,
    peerDomain: 'b.example',
  });

  await assert.rejects(() => repo.withTransaction(async () => {
    assert.deepEqual(await repo.setFederationDirectoryLinkConfirmation(linkRef, 'local', now), { updated: 1, activated: true });
    await repo.recordAuditEvent({ eventType: 'federation_directory.link_confirmed', subjectId: linkRef, now });
    throw new Error('abort link confirm');
  }), /abort link confirm/);
  const linkAfterConfirmAbort = await repo.getFederationDirectoryLinkByRef(linkRef);
  assert.equal(linkAfterConfirmAbort.status, 'pending');
  assert.equal(linkAfterConfirmAbort.local_confirmed_at, null);
  assert.equal(repo._debugGetAuditEvents().length, 0);

  await assert.rejects(() => repo.withTransaction(async () => {
    assert.deepEqual(await repo.revokeFederationDirectoryLink(linkRef, 'local', now), { updated: 1 });
    throw new Error('abort link revoke');
  }), /abort link revoke/);
  const linkAfterRevokeAbort = await repo.getFederationDirectoryLinkByRef(linkRef);
  assert.equal(linkAfterRevokeAbort.status, 'pending');
  assert.equal(linkAfterRevokeAbort.revoked_at, null);

  await assert.rejects(() => repo.withTransaction(async () => {
    assert.deepEqual(await repo.markFederationDirectoryLinkExpired(linkRef, 'EXPIRED', now), { updated: 1 });
    throw new Error('abort link expire');
  }), /abort link expire/);
  const linkAfterExpireAbort = await repo.getFederationDirectoryLinkByRef(linkRef);
  assert.equal(linkAfterExpireAbort.status, 'pending');
  assert.equal(linkAfterExpireAbort.last_reason_code, null);
});

test('cmdFederationInviteCreate and cmdFederationInviteRevoke roll back on audit failure and commit atomically on success', async (t) => {
  const { alicePath, registryPath } = await makeFixtures(t);
  const { repo, failAuditEventType, auditCount, runWithRepository } = makeTxAwareRepository();
  const createArgs = [
    '--peer', 'b.example',
    '--endpoint', 'ep_alice@local.example',
    '--identity', alicePath,
    '--registry', registryPath,
  ];

  // create: audit failure rolls back invite row and prints no redemption code
  const clearCreate = failAuditEventType('federation_directory.invite_created');
  const failedCreateOut = await captureConsole(() => assert.rejects(
    () => cmdFederationInviteCreate(createArgs, { withRepository: runWithRepository }),
    /injected audit failure for federation_directory\.invite_created/,
  ));
  assert.doesNotMatch(failedCreateOut.stdout, /sigil-fed-invite:/);
  assert.deepEqual(await repo.listFederationDirectoryInvites({}), []);
  assert.equal(auditCount('federation_directory.invite_created'), 0);
  clearCreate();

  // create: success commits both invite and audit row
  const okCreateOut = await captureConsole(() => cmdFederationInviteCreate(createArgs, { withRepository: runWithRepository }));
  const lines = okCreateOut.stdout.trim().split('\n');
  assert.match(lines[0], /^sigil-fed-invite:local\.example:/);
  const linkRef = lines[1];
  assert.equal((await repo.getFederationDirectoryInviteByRef(linkRef)).status, 'pending');
  assert.equal(auditCount('federation_directory.invite_created', linkRef), 1);

  // revoke: audit failure rolls back status to pending
  const clearRevoke = failAuditEventType('federation_directory.invite_revoked');
  const failedRevokeOut = await captureConsole(() => assert.rejects(
    () => cmdFederationInviteRevoke([linkRef], { withRepository: runWithRepository }),
    /injected audit failure for federation_directory\.invite_revoked/,
  ));
  assert.doesNotMatch(failedRevokeOut.stdout, /Revoked invite/);
  assert.equal((await repo.getFederationDirectoryInviteByRef(linkRef)).status, 'pending');
  assert.equal(auditCount('federation_directory.invite_revoked', linkRef), 0);
  clearRevoke();

  // revoke: success updates invite and records audit row
  const okRevokeOut = await captureConsole(() => cmdFederationInviteRevoke([linkRef], { withRepository: runWithRepository }));
  assert.match(okRevokeOut.stdout, new RegExp(`Revoked invite ${linkRef}`));
  assert.equal((await repo.getFederationDirectoryInviteByRef(linkRef)).status, 'revoked');
  assert.equal(auditCount('federation_directory.invite_revoked', linkRef), 1);
});

test('cmdFederationInviteRedeem rolls back created link on audit failure and preserves FEDERATION_LINK_EXISTS audit fallback', async (t) => {
  const { bobPath } = await makeFixtures(t);
  const { repo, failAuditEventType, auditCount, runWithRepository } = makeTxAwareRepository();
  await repo.upsertPeer({
    domain: 'b.example',
    relayUrl: 'https://relay.b.example',
    keys: [{ kid: 'key_directory_test', alg: 'Ed25519', publicKey: 'AAAAC3NzaC1lZDI1NTE5AAAAITESTKEY' }],
    trustMode: 'static',
  });
  const stubPostDirectory = async () => ({
    ok: true,
    status: 202,
    body: { request_id: null, issuer: { owner_id: 'usr_carol@b.example', endpoint_id: 'ep_carol@b.example' } },
  });
  const codeFor = (linkRef) => `sigil-fed-invite:b.example:${linkRef}:${crypto.randomBytes(24).toString('base64url')}`;

  // audit failure rolls back link row
  const failedRef = crypto.randomUUID();
  const clear = failAuditEventType('federation_directory.invite_redeemed');
  const failedOut = await captureConsole(() => assert.rejects(
    () => cmdFederationInviteRedeem([codeFor(failedRef), '--identity', bobPath], {
      withRepository: runWithRepository,
      postDirectory: stubPostDirectory,
    }),
    /injected audit failure for federation_directory\.invite_redeemed/,
  ));
  assert.doesNotMatch(failedOut.stdout, /waiting for issuer confirmation/);
  assert.equal(await repo.getFederationDirectoryLinkByRef(failedRef), null);
  assert.equal(auditCount('federation_directory.invite_redeemed', failedRef), 0);
  clear();

  // success commits link + audit row
  const okRef = crypto.randomUUID();
  const okOut = await captureConsole(() => cmdFederationInviteRedeem([codeFor(okRef), '--identity', bobPath], {
    withRepository: runWithRepository,
    postDirectory: stubPostDirectory,
  }));
  assert.match(okOut.stdout, /waiting for issuer confirmation/);
  assert.equal((await repo.getFederationDirectoryLinkByRef(okRef)).role, 'redeemer');
  assert.equal(auditCount('federation_directory.invite_redeemed', okRef), 1);

  // retry for same owner pair hits FEDERATION_LINK_EXISTS -> no new link, standalone audit recorded
  const dupRef = crypto.randomUUID();
  await captureConsole(() => cmdFederationInviteRedeem([codeFor(dupRef), '--identity', bobPath], {
    withRepository: runWithRepository,
    postDirectory: stubPostDirectory,
  }));
  assert.equal(await repo.getFederationDirectoryLinkByRef(dupRef), null);
  assert.equal(auditCount('federation_directory.invite_redeemed', dupRef), 1);
});

test('cmdFederationLinkConfirm and cmdFederationLinkRevoke roll back link state, enqueueFederationForward, and earlier audit events on failure', async (t) => {
  const { alicePath } = await makeFixtures(t);
  const { repo, failAuditEventType, auditCount, outboxCount, runWithRepository } = makeTxAwareRepository();

  const linkRef = crypto.randomUUID();
  await repo.createFederationDirectoryLink({
    linkRef,
    localOwnerId: 'usr_alice@local.example',
    localEndpointId: 'ep_alice@local.example',
    remoteOwnerId: 'usr_carol@b.example',
    remoteEndpointId: 'ep_carol@b.example',
    remoteDomain: 'b.example',
    role: 'issuer',
    initiatedVia: 'invite',
    status: 'pending',
    localConfirmedAt: null,
    remoteConfirmedAt: new Date('2026-12-10T11:00:00.000Z'),
    sourceInviteId: null,
    peerDomain: 'b.example',
  });

  // confirm: second audit write (link_activated) fails -> link confirmation, outbox row, and first audit row (link_confirmed) all roll back
  const clearConfirm = failAuditEventType('federation_directory.link_activated');
  const failedConfirmOut = await captureConsole(() => assert.rejects(
    () => cmdFederationLinkConfirm([linkRef, '--identity', alicePath], { withRepository: runWithRepository }),
    /injected audit failure for federation_directory\.link_activated/,
  ));
  assert.doesNotMatch(failedConfirmOut.stdout, /Confirmed; peer notification enqueued/);
  const unconfirmed = await repo.getFederationDirectoryLinkByRef(linkRef);
  assert.equal(unconfirmed.status, 'pending');
  assert.equal(unconfirmed.local_confirmed_at, null);
  assert.equal(outboxCount(linkRef, 'directory_confirmation'), 0);
  assert.equal(auditCount('federation_directory.link_confirmed', linkRef), 0);
  assert.equal(auditCount('federation_directory.link_activated', linkRef), 0);
  clearConfirm();

  // confirm: success commits status='active', outbox row, and both audit events
  const okConfirmOut = await captureConsole(() => cmdFederationLinkConfirm([linkRef, '--identity', alicePath], { withRepository: runWithRepository }));
  assert.match(okConfirmOut.stdout, /Confirmed; peer notification enqueued/);
  assert.equal((await repo.getFederationDirectoryLinkByRef(linkRef)).status, 'active');
  assert.equal(outboxCount(linkRef, 'directory_confirmation'), 1);
  assert.equal(auditCount('federation_directory.link_confirmed', linkRef), 1);
  assert.equal(auditCount('federation_directory.link_activated', linkRef), 1);

  // revoke: audit failure rolls back link status and queued revocation outbox row
  const clearRevoke = failAuditEventType('federation_directory.link_revoked');
  const failedRevokeOut = await captureConsole(() => assert.rejects(
    () => cmdFederationLinkRevoke([linkRef, '--identity', alicePath], { withRepository: runWithRepository }),
    /injected audit failure for federation_directory\.link_revoked/,
  ));
  assert.doesNotMatch(failedRevokeOut.stdout, /Revoked; peer notification enqueued/);
  const stillActive = await repo.getFederationDirectoryLinkByRef(linkRef);
  assert.equal(stillActive.status, 'active');
  assert.equal(stillActive.revoked_at, null);
  assert.equal(outboxCount(linkRef, 'directory_revocation'), 0);
  assert.equal(auditCount('federation_directory.link_revoked', linkRef), 0);
  clearRevoke();

  // revoke: success commits status='revoked', outbox row, and audit event
  const okRevokeOut = await captureConsole(() => cmdFederationLinkRevoke([linkRef, '--identity', alicePath], { withRepository: runWithRepository }));
  assert.match(okRevokeOut.stdout, /Revoked; peer notification enqueued/);
  assert.equal((await repo.getFederationDirectoryLinkByRef(linkRef)).status, 'revoked');
  assert.equal(outboxCount(linkRef, 'directory_revocation'), 1);
  assert.equal(auditCount('federation_directory.link_revoked', linkRef), 1);
});
