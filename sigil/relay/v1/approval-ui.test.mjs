import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { renderApprovalPage, resolveSafeCallbackUrl } from './approval-ui.mjs';
import { EXACT_LOOPBACK_HOSTNAMES } from '../../contracts/v1/loopback-host.mjs';
import { createRelayServer } from './http-server.mjs';

// The relay reads origin and the user-verified flag only from the WebAuthn
// data (#255). These tests stub the signature check, so the data is unsigned.
function webauthnFields(origin, webauthnChallenge) {
  return {
    client_data_json: Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: webauthnChallenge, origin })).toString('base64url'),
    authenticator_data: Buffer.concat([Buffer.alloc(32), Buffer.from([0x05, 0, 0, 0, 1])]).toString('base64url'),
  };
}

test('renderApprovalPage passes the configured rpId to the WebAuthn request, and only when set', () => {
  const challenge = { id: 'c1', webauthnChallenge: 'abc', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  assert.match(renderApprovalPage({ challenge, rpId: 'example.com' }), /const configuredRpId = "example\.com";/);
  assert.match(renderApprovalPage({ challenge }), /const configuredRpId = "";/);
});

test('renderApprovalPage renders expired message when challenge is expired or used', () => {
  const expiredHtml = renderApprovalPage({ challenge: { id: 'c1', used: true } });
  assert.match(expiredHtml, /Approval Request Unavailable/);
  assert.match(expiredHtml, /already been consumed or has expired/);
});

test('renderApprovalPage renders interactive passkey UI for active challenge', () => {
  const html = renderApprovalPage({
    challenge: {
      id: 'chal_test_123',
      endpointId: 'ep_claude',
      actionHash: 'sha256:abcd1234ef',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      callbackUrl: 'http://127.0.0.1:4567/cb',
      webauthnChallenge: 'challenge_bytes_base64url'
    }
  });

  assert.match(html, /Authorization Required/);
  assert.match(html, /ep_claude/);
  assert.match(html, /sha256:abcd1234ef/);
  assert.match(html, /Approve with Passkey/);
  assert.match(html, /navigator\.credentials\.get/);
});

test('GET /approve serves interactive HTML ceremony page on real relay server', async () => {
  const challenges = new Map([
    ['chal_live_1', {
      id: 'chal_live_1',
      endpointId: 'ep_codex',
      actionHash: 'sha256:livehash',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      callbackUrl: 'http://127.0.0.1:8765/cb',
      webauthnChallenge: 'testchallenge'
    }]
  ]);

  const server = createRelayServer({ approvalChallenges: challenges });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  try {
    const res = await fetch(`http://127.0.0.1:${port}/approve?challenge=chal_live_1`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    const body = await res.text();
    assert.match(body, /Authorization Required/);
    assert.match(body, /ep_codex/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('renderApprovalPage escapes script closing tags in callbackUrl and challenge fields to prevent XSS', () => {
  const html = renderApprovalPage({
    challenge: {
      id: 'chal_xss_1',
      endpointId: 'ep_test',
      actionHash: 'sha256:abc',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      callbackUrl: 'http://127.0.0.1:9/</script><script>alert("xss")</script>',
      webauthnChallenge: 'test</script>'
    }
  });

  assert.ok(!html.includes('</script><script>alert("xss")</script>'));
  assert.ok(html.includes('\\u003c/script\\u003e'));
});

test('POST /v1/approval-challenges/:id/assertion succeeds without bearer token when authenticateRequest is enabled on relay', async () => {
  const challenges = new Map([
    ['chal_auth_test', {
      id: 'chal_auth_test',
      endpointId: 'ep_codex',
      actionHash: 'sha256:targethash',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      callbackUrl: 'http://127.0.0.1:8765/cb',
      webauthnChallenge: 'testwebauthnchallenge'
    }]
  ]);

  const fakeCredential = {
    endpointId: 'ep_codex',
    humanId: 'usr_soren',
    credentialId: 'cred_test_1',
    status: 'active',
    type: 'webauthn',
    publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'abc' }
  };

  const server = createRelayServer({
    relayOrigin: 'https://relay.sigil.test',
    approvalChallenges: challenges,
    authenticate: async () => null,
    lookupHumanCredential: async () => fakeCredential,
    verifyAssertion: async () => true
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  try {
    const pageRes = await fetch(`http://127.0.0.1:${port}/approve?challenge=chal_auth_test`);
    assert.equal(pageRes.status, 200);

    const inboxRes = await fetch(`http://127.0.0.1:${port}/v1/inbox`);
    assert.equal(inboxRes.status, 401);

    const assertRes = await fetch(`http://127.0.0.1:${port}/v1/approval-challenges/chal_auth_test/assertion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        credential_id: 'cred_test_1',
        challenge: 'chal_auth_test',
        actionHash: 'sha256:targethash',
        endpointId: 'ep_codex',
        ...webauthnFields('https://relay.sigil.test', 'testwebauthnchallenge'),
        signature: 'dGVzdA'
      })
    });
    assert.equal(assertRes.status, 200);
    const body = await assertRes.json();
    assert.equal(body.verified, true);
    assert.equal(body.actorId, 'usr_soren');
    assert.equal(body.credentialId, 'cred_test_1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /v1/approval-challenges/:id/assertion returns 404 for unknown challenge without calling lookupHumanCredential', async () => {
  let lookupCalled = false;
  const server = createRelayServer({
    lookupHumanCredential: async () => { lookupCalled = true; return null; }
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/approval-challenges/chal_nonexistent/assertion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential_id: 'cred_probe' })
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.code, 'APPROVAL_EXPIRED');
    assert.equal(lookupCalled, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /v1/approval-challenges/:id/assertion rate limits repeated failed attempts with 429', async () => {
  const challenges = new Map([
    ['chal_brute_force', {
      id: 'chal_brute_force',
      endpointId: 'ep_codex',
      actionHash: 'sha256:brutehash',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      callbackUrl: 'http://127.0.0.1:8765/cb',
      webauthnChallenge: 'brutechallenge'
    }]
  ]);

  const server = createRelayServer({
    relayOrigin: 'https://relay.test',
    approvalChallenges: challenges,
    lookupHumanCredential: async () => null // always fails to resolve credential
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  try {
    // 10 failed attempts
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/v1/approval-challenges/chal_brute_force/assertion`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credential_id: `cred_${i}` })
      });
      assert.equal(res.status, 409);
    }

    // 11th attempt is rate limited with 429
    const rateLimitedRes = await fetch(`http://127.0.0.1:${port}/v1/approval-challenges/chal_brute_force/assertion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential_id: 'cred_11' })
    });
    assert.equal(rateLimitedRes.status, 429);
    const body = await rateLimitedRes.json();
    assert.equal(body.code, 'RATE_LIMITED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /v1/approval-challenges/:id/assertion returns 500 when relayOrigin is not configured on server', async () => {
  const challenges = new Map([
    ['chal_no_origin', {
      id: 'chal_no_origin',
      endpointId: 'ep_codex',
      actionHash: 'sha256:targethash',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      callbackUrl: 'http://127.0.0.1:8765/cb',
      webauthnChallenge: 'challenge'
    }]
  ]);

  const server = createRelayServer({
    approvalChallenges: challenges
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/approval-challenges/chal_no_origin/assertion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential_id: 'cred_1' })
    });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.code, 'RELAY_ORIGIN_UNCONFIGURED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('dynamic relayOrigin with ephemeral port 0 validates WebAuthn assertion successfully', async () => {
  let server;
  const challenges = new Map();
  const fakeCredential = {
    endpointId: 'ep_codex',
    humanId: 'usr_soren',
    credentialId: 'cred_dyn_1',
    status: 'active',
    type: 'webauthn',
    publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'abc' }
  };

  server = createRelayServer({
    approvalChallenges: challenges,
    authenticate: async () => ({ endpoint_id: 'ep_codex' }),
    lookupHumanCredential: async () => fakeCredential,
    verifyAssertion: async () => true,
    relayOrigin: () => `http://127.0.0.1:${server.address()?.port}`
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const dynamicOrigin = `http://127.0.0.1:${port}`;

  try {
    // Create challenge using dynamic origin
    const createRes = await fetch(`http://127.0.0.1:${port}/v1/approval-challenges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action_hash: 'sha256:dynamic', callback_url: 'http://127.0.0.1:9090/cb' })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.match(created.approval_url, new RegExp(`^http://127\\.0\\.0\\.1:${port}/approve`));

    // Submit assertion matching dynamic origin
    const assertRes = await fetch(`http://127.0.0.1:${port}/v1/approval-challenges/${created.challenge_id}/assertion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        credential_id: 'cred_dyn_1',
        challenge: created.challenge_id,
        actionHash: 'sha256:dynamic',
        endpointId: 'ep_codex',
        ...webauthnFields(dynamicOrigin, challenges.get(created.challenge_id).webauthnChallenge),
        signature: 'dGVzdA'
      })
    });
    assert.equal(assertRes.status, 200);
    const result = await assertRes.json();
    assert.equal(result.verified, true);
    assert.equal(result.actorId, 'usr_soren');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});





const activeChallenge = (extra = {}) => ({
  id: 'chal_env_1', endpointId: 'ep_codex', actionHash: 'abcd'.repeat(16), callbackUrl: 'http://127.0.0.1:4567/cb',
  expiresAt: new Date(Date.now() + 3600000).toISOString(), webauthnChallenge: 'challenge_bytes', ...extra,
});

// #338: /approve is reachable by anyone holding the challenge id, so it must not
// reveal the held envelope. The approver matches the action hash against their agent.
const heldChallenge = () => activeChallenge({
  conversationId: 'conv_gated_secret', messageId: 'msg_1', capabilities: ['sigil.approval/request'],
  envelope: { message_type: 'chat.message', conversation_id: 'conv_gated_secret', recipient: { endpoint_id: 'ep_hidden_recipient' }, body: { text: 'held secret payload' } },
});

test('renderApprovalPage does not reveal the held envelope', () => {
  const html = renderApprovalPage({ challenge: heldChallenge() });
  assert.doesNotMatch(html, /held secret payload/);
  assert.doesNotMatch(html, /conv_gated_secret/);
  assert.doesNotMatch(html, /ep_hidden_recipient/);
  assert.doesNotMatch(html, /chat\.message/);
  assert.match(html, /(abcd){16}/);
  assert.match(html, /same action hash/);
});

test('GET /approve does not reveal the held envelope and is not cacheable', async () => {
  const challenges = new Map([['chal_env_1', heldChallenge()], ['chal_used', { id: 'chal_used', used: true }]]);
  const server = createRelayServer({ approvalChallenges: challenges });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  try {
    for (const id of ['chal_env_1', 'chal_used', 'missing']) {
      const res = await fetch(`http://127.0.0.1:${port}/approve?challenge=${id}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store', id);
      const body = await res.text();
      assert.doesNotMatch(body, /held secret payload|conv_gated_secret|ep_hidden_recipient/, id);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('resolveSafeCallbackUrl allows only absolute localhost HTTP(S) URLs', () => {
  assert.equal(resolveSafeCallbackUrl('http://127.0.0.1:4567/callback', 'tok_1'), 'http://127.0.0.1:4567/callback?token=tok_1');
  assert.equal(resolveSafeCallbackUrl('https://127.0.0.1:4567/callback', 'tok_1'), 'https://127.0.0.1:4567/callback?token=tok_1');
  assert.equal(resolveSafeCallbackUrl('https://localhost/cb?state=ok', 'tok_1'), 'https://localhost/cb?state=ok&token=tok_1');
  assert.equal(resolveSafeCallbackUrl('https://[::1]:8443/cb', 'tok_1'), 'https://[::1]:8443/cb?token=tok_1');
  for (const unsafe of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '/callback',
    'callback',
    'http://[invalid',
    'not a url',
    'http://evil.example/callback',
    'https://evil.example/callback',
    ''
  ]) {
    assert.equal(resolveSafeCallbackUrl(unsafe, 'tok_1'), null, unsafe);
  }
});

test('rendered approval page script blocks navigation for unsafe callback URLs and navigates for localhost HTTPS', async () => {
  async function runRenderedApprovalScript(callbackUrl) {
    const html = renderApprovalPage({
      challenge: activeChallenge({ callbackUrl, webauthnChallenge: 'dGVzdA' })
    });
    assert.match(html, /function resolveSafeCallbackUrl\(/);
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);
    let clickHandler = null;
    const btn = { disabled: false, addEventListener(event, fn) { if (event === 'click') clickHandler = fn; } };
    const statusText = { innerText: '', className: '' };
    const win = { location: { href: 'https://relay.example/approve' } };
    vm.runInNewContext(scriptMatch[1], {
      document: { getElementById: (id) => (id === 'approve-btn' ? btn : statusText) },
      navigator: {
        credentials: {
          get: async () => ({
            id: 'cred_1',
            response: {
              clientDataJSON: new Uint8Array([1]).buffer,
              authenticatorData: new Uint8Array([2]).buffer,
              signature: new Uint8Array([3]).buffer
            }
          })
        }
      },
      fetch: async () => ({ ok: true, json: async () => ({ token: 'tok_ok' }) }),
      window: win,
      URL,
      atob,
      btoa,
      Uint8Array,
      encodeURIComponent
    });
    assert.equal(typeof clickHandler, 'function');
    await clickHandler();
    return { href: win.location.href, statusText };
  }

  for (const unsafe of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '/callback',
    'callback',
    'http://[invalid',
    'https://evil.example/callback'
  ]) {
    const { href, statusText } = await runRenderedApprovalScript(unsafe);
    assert.equal(href, 'https://relay.example/approve', unsafe);
    assert.equal(statusText.className, 'status-indicator error', unsafe);
    assert.match(statusText.innerText, /Unsafe approval callback URL blocked/, unsafe);
  }

  const allowed = await runRenderedApprovalScript('https://127.0.0.1:4567/callback');
  assert.equal(allowed.href, 'https://127.0.0.1:4567/callback?token=tok_ok');
});

test('rendered approval page script embeds EXACT_LOOPBACK_HOSTNAMES from the shared constant', () => {
  const html = renderApprovalPage({ challenge: activeChallenge({ webauthnChallenge: 'dGVzdA' }) });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  assert.ok(scriptMatch[1].includes(JSON.stringify(EXACT_LOOPBACK_HOSTNAMES)));
  for (const host of EXACT_LOOPBACK_HOSTNAMES) {
    assert.ok(scriptMatch[1].includes(JSON.stringify(host)), host);
  }
});
