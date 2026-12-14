import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createMemoryRepository } from './memory-repository.mjs';
import { createRelayServer } from '../relay/v1/http-server.mjs';

const NOW = new Date('2026-08-22T00:00:00Z');
const HOME = 'relay.local';
const PEER_KEYS = [{ kid: 'k1', alg: 'Ed25519', publicKey: 'pub-1' }];
const METHODS = [
  'createDirectoryInviteWithAudit',
  'redeemDirectoryInviteWithAudit',
  'createDirectoryMatchRequestWithAudit',
  'nominateDirectoryLinkEndpointWithAudit',
  'confirmDirectoryLinkWithAudit',
  'revokeDirectoryLinkWithAudit',
  'createCapabilityGrantWithAudit',
  'revokeCapabilityGrantWithAudit',
  'upsertPeerWithAudit',
  'removePeerWithAudit',
];

function eventsOf(repo, eventType) {
  const types = Array.isArray(eventType) ? eventType : [eventType];
  return repo._debugGetAuditEvents().filter((event) => types.includes(event.event_type));
}

function failAudit(repo, eventType) {
  const types = Array.isArray(eventType) ? eventType : [eventType];
  const original = repo.recordAuditEvent.bind(repo);
  repo.recordAuditEvent = async (event) => {
    if (types.includes(event.eventType)) throw new Error('audit write failed');
    return original(event);
  };
}

function captureCreateDirectoryInvite(repo) {
  const original = repo.createDirectoryInvite.bind(repo);
  const captured = [];
  repo.createDirectoryInvite = async (args) => {
    const invite = await original(args);
    captured.push(invite);
    return invite;
  };
  return captured;
}

async function issueInvite(repo, { endpointId = 'ep_issuer', humanId = 'hum_issuer' } = {}) {
  return repo.createDirectoryInvite({ issuerEndpointId: endpointId, issuerHumanId: humanId, homeRelay: HOME, now: NOW });
}

async function pendingInviteLink(repo, ids = {}) {
  const issuerEndpointId = ids.issuerEndpointId ?? 'ep_issuer';
  const issuerHumanId = ids.issuerHumanId ?? 'hum_issuer';
  const redeemerEndpointId = ids.redeemerEndpointId ?? 'ep_redeemer';
  const redeemerHumanId = ids.redeemerHumanId ?? 'hum_redeemer';
  const invite = await issueInvite(repo, { endpointId: issuerEndpointId, humanId: issuerHumanId });
  const link = await repo.redeemDirectoryInvite({ code: invite.code, redeemerEndpointId, redeemerHumanId, homeRelay: HOME, now: NOW });
  return { invite, link, issuerHumanId, redeemerHumanId };
}

async function matchedRequest(repo, { issuer = 'https://accounts.example.com', matchTarget = 'target@example.com', nominatedHumanId = 'hum_nominee' } = {}) {
  const request = await repo.createDirectoryMatchRequest({
    issuerEndpointId: 'ep_match_issuer',
    issuerHumanId: 'hum_match_issuer',
    issuer,
    matchTarget,
    homeRelay: HOME,
    now: NOW,
  });
  const claimed = await repo.claimDirectoryMatch({ issuer, matchTarget, matchedHumanId: nominatedHumanId, now: NOW });
  assert.equal(claimed?.request_id, request.request_id);
  return request;
}

function grantArgs(grantId = 'grant_1') {
  return {
    grantId,
    capability: 'sigil.task/submit',
    scope: 'sigil.task/submit',
    grantedTo: 'ep_agent',
    expiresAt: new Date('2027-01-01T00:00:00Z'),
    now: NOW,
  };
}

for (const method of METHODS) {
  test(`${method} is implemented on the memory repository`, () => {
    const repo = createMemoryRepository();
    assert.equal(
      typeof repo[method],
      'function',
      `memory repository must implement ${method} so the change and its audit event commit together`,
    );
  });
}

test('createDirectoryInviteWithAudit rolls the invite back when directory_invite.created fails', async () => {
  const repo = createMemoryRepository();
  const captured = captureCreateDirectoryInvite(repo);
  failAudit(repo, 'directory_invite.created');
  await assert.rejects(
    () => repo.createDirectoryInviteWithAudit({ issuerEndpointId: 'ep_issuer', issuerHumanId: 'hum_issuer', homeRelay: HOME, now: NOW }),
    { message: 'audit write failed' },
  );
  assert.equal(eventsOf(repo, 'directory_invite.created').length, 0);
  assert.equal(captured.length, 1);
  await assert.rejects(
    () => repo.redeemDirectoryInvite({ code: captured[0].code, redeemerEndpointId: 'ep_redeemer', redeemerHumanId: 'hum_redeemer', homeRelay: HOME, now: NOW }),
    { code: 'INVITE_UNAVAILABLE' },
  );
});

test('createDirectoryInviteWithAudit records directory_invite.created', async () => {
  const repo = createMemoryRepository();
  const before = eventsOf(repo, 'directory_invite.created').length;
  const invite = await repo.createDirectoryInviteWithAudit({ issuerEndpointId: 'ep_issuer', issuerHumanId: 'hum_issuer', homeRelay: HOME, now: NOW });
  assert.equal(typeof invite.code, 'string');
  const events = eventsOf(repo, 'directory_invite.created');
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'directory_invite.created');
});

test('redeemDirectoryInviteWithAudit rolls the redemption back when directory_link.created fails', async () => {
  const repo = createMemoryRepository();
  const invite = await issueInvite(repo);
  failAudit(repo, 'directory_link.created');
  await assert.rejects(
    () => repo.redeemDirectoryInviteWithAudit({ code: invite.code, redeemerEndpointId: 'ep_redeemer', redeemerHumanId: 'hum_redeemer', homeRelay: HOME, now: NOW }),
    { message: 'audit write failed' },
  );
  assert.equal(eventsOf(repo, 'directory_link.created').length, 0);
  const link = await repo.redeemDirectoryInvite({ code: invite.code, redeemerEndpointId: 'ep_redeemer', redeemerHumanId: 'hum_redeemer', homeRelay: HOME, now: NOW });
  assert.equal(link.status, 'pending');
});

test('redeemDirectoryInviteWithAudit records directory_link.created', async () => {
  const repo = createMemoryRepository();
  const invite = await issueInvite(repo);
  const before = eventsOf(repo, 'directory_link.created').length;
  const link = await repo.redeemDirectoryInviteWithAudit({ code: invite.code, redeemerEndpointId: 'ep_redeemer', redeemerHumanId: 'hum_redeemer', homeRelay: HOME, now: NOW });
  assert.equal(link.status, 'pending');
  const events = eventsOf(repo, 'directory_link.created');
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'directory_link.created');
});

test('createDirectoryMatchRequestWithAudit rolls the request back when directory_match_request.created fails', async () => {
  const repo = createMemoryRepository();
  const issuer = 'https://accounts.example.com';
  const matchTarget = 'rollback@example.com';
  failAudit(repo, 'directory_match_request.created');
  await assert.rejects(
    () => repo.createDirectoryMatchRequestWithAudit({
      issuerEndpointId: 'ep_match_issuer',
      issuerHumanId: 'hum_match_issuer',
      issuer,
      matchTarget,
      homeRelay: HOME,
      now: NOW,
    }),
    { message: 'audit write failed' },
  );
  assert.equal(eventsOf(repo, 'directory_match_request.created').length, 0);
  assert.equal(await repo.claimDirectoryMatch({ issuer, matchTarget, matchedHumanId: 'hum_nominee', now: NOW }), null);
});

test('createDirectoryMatchRequestWithAudit records directory_match_request.created', async () => {
  const repo = createMemoryRepository();
  const before = eventsOf(repo, 'directory_match_request.created').length;
  const request = await repo.createDirectoryMatchRequestWithAudit({
    issuerEndpointId: 'ep_match_issuer',
    issuerHumanId: 'hum_match_issuer',
    issuer: 'https://accounts.example.com',
    matchTarget: 'success@example.com',
    homeRelay: HOME,
    now: NOW,
  });
  assert.equal(typeof request.request_id, 'string');
  const events = eventsOf(repo, 'directory_match_request.created');
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'directory_match_request.created');
});

test('nominateDirectoryLinkEndpointWithAudit rolls the link back when directory_link.created fails', async () => {
  const repo = createMemoryRepository();
  const request = await matchedRequest(repo);
  failAudit(repo, 'directory_link.created');
  await assert.rejects(
    () => repo.nominateDirectoryLinkEndpointWithAudit({
      requestId: request.request_id,
      nominatedEndpointId: 'ep_nominee',
      nominatedHumanId: 'hum_nominee',
      homeRelay: HOME,
      now: NOW,
    }),
    { message: 'audit write failed' },
  );
  assert.equal(eventsOf(repo, 'directory_link.created').length, 0);
  const link = await repo.nominateDirectoryLinkEndpoint({
    requestId: request.request_id,
    nominatedEndpointId: 'ep_nominee',
    nominatedHumanId: 'hum_nominee',
    homeRelay: HOME,
    now: NOW,
  });
  assert.equal(link.status, 'pending');
});

test('nominateDirectoryLinkEndpointWithAudit records directory_link.created', async () => {
  const repo = createMemoryRepository();
  const request = await matchedRequest(repo, { matchTarget: 'nominate-success@example.com' });
  const before = eventsOf(repo, 'directory_link.created').length;
  const link = await repo.nominateDirectoryLinkEndpointWithAudit({
    requestId: request.request_id,
    nominatedEndpointId: 'ep_nominee',
    nominatedHumanId: 'hum_nominee',
    homeRelay: HOME,
    now: NOW,
  });
  assert.equal(link.status, 'pending');
  const events = eventsOf(repo, 'directory_link.created');
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'directory_link.created');
});

test('confirmDirectoryLinkWithAudit leaves the link pending when the audit write fails', async () => {
  const repo = createMemoryRepository();
  const { link, issuerHumanId } = await pendingInviteLink(repo);
  failAudit(repo, ['directory_link.confirmed', 'directory_link.activated']);
  await assert.rejects(
    () => repo.confirmDirectoryLinkWithAudit({ linkId: link.link_id, confirmingHumanId: issuerHumanId, now: NOW }),
    { message: 'audit write failed' },
  );
  assert.equal(eventsOf(repo, ['directory_link.confirmed', 'directory_link.activated']).length, 0);
  assert.equal(repo._debugGetDirectoryLink(link.link_id).status, 'pending');
});

test('confirmDirectoryLinkWithAudit records directory_link.activated when the other human confirms', async () => {
  const repo = createMemoryRepository();
  const { link, issuerHumanId } = await pendingInviteLink(repo);
  const eventTypes = ['directory_link.confirmed', 'directory_link.activated'];
  const before = eventsOf(repo, eventTypes).length;
  const confirmed = await repo.confirmDirectoryLinkWithAudit({ linkId: link.link_id, confirmingHumanId: issuerHumanId, now: NOW });
  assert.equal(confirmed.status, 'active');
  const events = eventsOf(repo, eventTypes);
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'directory_link.activated');
});

test('revokeDirectoryLinkWithAudit leaves the link unrevoked when directory_link.revoked fails', async () => {
  const repo = createMemoryRepository();
  const { link, issuerHumanId } = await pendingInviteLink(repo);
  failAudit(repo, 'directory_link.revoked');
  await assert.rejects(
    () => repo.revokeDirectoryLinkWithAudit({ linkId: link.link_id, revokingHumanId: issuerHumanId, now: NOW }),
    { message: 'audit write failed' },
  );
  assert.equal(eventsOf(repo, 'directory_link.revoked').length, 0);
  const stored = repo._debugGetDirectoryLink(link.link_id);
  assert.notEqual(stored.status, 'revoked');
  assert.equal(stored.revoked_at, null);
});

test('revokeDirectoryLinkWithAudit records directory_link.revoked', async () => {
  const repo = createMemoryRepository();
  const { link, issuerHumanId } = await pendingInviteLink(repo);
  const before = eventsOf(repo, 'directory_link.revoked').length;
  const revoked = await repo.revokeDirectoryLinkWithAudit({ linkId: link.link_id, revokingHumanId: issuerHumanId, now: NOW });
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.duplicate, false);
  const events = eventsOf(repo, 'directory_link.revoked');
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'directory_link.revoked');
});

test('createCapabilityGrantWithAudit rolls the grant back when capability_grant.created fails', async () => {
  const repo = createMemoryRepository();
  const args = grantArgs('grant_rollback');
  failAudit(repo, 'capability_grant.created');
  await assert.rejects(() => repo.createCapabilityGrantWithAudit(args), { message: 'audit write failed' });
  assert.equal(eventsOf(repo, 'capability_grant.created').length, 0);
  await assert.rejects(() => repo.revokeCapabilityGrant(args.grantId), { code: 'GRANT_UNAVAILABLE' });
});

test('createCapabilityGrantWithAudit records capability_grant.created', async () => {
  const repo = createMemoryRepository();
  const before = eventsOf(repo, 'capability_grant.created').length;
  const grant = await repo.createCapabilityGrantWithAudit(grantArgs('grant_ok'));
  assert.equal(grant.grant_id, 'grant_ok');
  const events = eventsOf(repo, 'capability_grant.created');
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'capability_grant.created');
});

test('revokeCapabilityGrantWithAudit leaves the grant active when capability_grant.revoked fails', async () => {
  const repo = createMemoryRepository();
  const args = grantArgs('grant_revoke_rollback');
  await repo.createCapabilityGrant(args);
  failAudit(repo, 'capability_grant.revoked');
  await assert.rejects(
    () => repo.revokeCapabilityGrantWithAudit(args.grantId, { reason: 'nope', now: NOW }),
    { message: 'audit write failed' },
  );
  assert.equal(eventsOf(repo, 'capability_grant.revoked').length, 0);
  const revoked = await repo.revokeCapabilityGrant(args.grantId, { now: NOW });
  assert.equal(revoked.duplicate, false);
});

test('revokeCapabilityGrantWithAudit records capability_grant.revoked', async () => {
  const repo = createMemoryRepository();
  const args = grantArgs('grant_revoke_ok');
  await repo.createCapabilityGrant(args);
  const before = eventsOf(repo, 'capability_grant.revoked').length;
  const revoked = await repo.revokeCapabilityGrantWithAudit(args.grantId, { reason: 'done', now: NOW });
  assert.equal(revoked.duplicate, false);
  assert.ok(revoked.revoked_at);
  const events = eventsOf(repo, 'capability_grant.revoked');
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'capability_grant.revoked');
});

test('upsertPeerWithAudit restores the previous peer when its audit event fails', async () => {
  const repo = createMemoryRepository();
  const domain = 'relay.example';
  await repo.upsertPeer({ domain, relayUrl: 'https://old.example/v1', keys: PEER_KEYS, trustMode: 'tofu', now: NOW });
  const previous = await repo.getPeerByDomain(domain);
  failAudit(repo, 'peer.rotated');
  await assert.rejects(
    () => repo.upsertPeerWithAudit({
      domain,
      relayUrl: 'https://new.example/v1',
      keys: PEER_KEYS,
      trustMode: 'static',
      eventType: 'peer.rotated',
      now: NOW,
    }),
    { message: 'audit write failed' },
  );
  assert.equal(eventsOf(repo, 'peer.rotated').length, 0);
  assert.deepEqual(await repo.getPeerByDomain(domain), previous);
});

test('upsertPeerWithAudit records the eventType it was given', async () => {
  const repo = createMemoryRepository();
  const eventType = 'peer.tofu_pinned';
  const before = eventsOf(repo, eventType).length;
  const record = await repo.upsertPeerWithAudit({
    domain: 'relay.example',
    relayUrl: 'https://relay.example/v1',
    keys: PEER_KEYS,
    trustMode: 'tofu',
    eventType,
    now: NOW,
  });
  assert.equal(record.domain, 'relay.example');
  assert.equal((await repo.getPeerByDomain('relay.example')).relayUrl, 'https://relay.example/v1');
  const events = eventsOf(repo, eventType);
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, eventType);
});

test('removePeerWithAudit leaves the peer in place when peer.removed fails', async () => {
  const repo = createMemoryRepository();
  const domain = 'relay.example';
  await repo.upsertPeer({ domain, relayUrl: 'https://relay.example/v1', keys: PEER_KEYS, trustMode: 'tofu', now: NOW });
  const previous = await repo.getPeerByDomain(domain);
  failAudit(repo, 'peer.removed');
  await assert.rejects(() => repo.removePeerWithAudit(domain, { now: NOW }), { message: 'audit write failed' });
  assert.equal(eventsOf(repo, 'peer.removed').length, 0);
  assert.deepEqual(await repo.getPeerByDomain(domain), previous);
});

test('removePeerWithAudit records peer.removed', async () => {
  const repo = createMemoryRepository();
  const domain = 'relay.example';
  await repo.upsertPeer({ domain, relayUrl: 'https://relay.example/v1', keys: PEER_KEYS, trustMode: 'tofu', now: NOW });
  const before = eventsOf(repo, 'peer.removed').length;
  const removed = await repo.removePeerWithAudit(domain, { now: NOW });
  assert.equal(removed, true);
  assert.equal(await repo.getPeerByDomain(domain), null);
  const events = eventsOf(repo, 'peer.removed');
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1).event_type, 'peer.removed');
});

test('POST /v1/directory/invites does not leave a redeemable invite when directory_invite.created fails', async () => {
  const repo = createMemoryRepository();
  const captured = captureCreateDirectoryInvite(repo);
  failAudit(repo, 'directory_invite.created');
  const server = createRelayServer({
    repository: repo,
    authenticate: async () => ({ human_id: 'hum_1', endpoint_id: 'ep_1' }),
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const response = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/directory/invites',
        headers: { 'content-type': 'application/json', connection: 'close' },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.ok(response.statusCode < 200 || response.statusCode >= 300, `expected a non-2xx response, got ${response.statusCode}`);
    if (captured.length > 0) {
      await assert.rejects(
        () => repo.redeemDirectoryInvite({
          code: captured[0].code,
          redeemerEndpointId: 'ep_2',
          redeemerHumanId: 'hum_2',
          homeRelay: HOME,
          now: NOW,
        }),
        { code: 'INVITE_UNAVAILABLE' },
      );
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
