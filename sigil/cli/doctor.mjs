import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { identityKeys, loadIdentity } from './identity.mjs';
import { runJcsAudit as defaultRunJcsAudit } from '../../jcs-audit-lib.mjs';
import { runDepAudit as defaultRunDepAudit } from '../../dep-audit-lib.mjs';
import { loadServiceConfigFile, validateServiceConfig, DEFAULT_SERVICE_CONFIG } from './service-config.mjs';

/**
 * Locates the sigil package's own root from this module's file location --
 * not process.cwd(), since `sigil doctor` audits the installed package's
 * source tree regardless of which directory the operator invoked it from.
 *
 * Walks ancestors looking for package.json. Prefers a root that owns the
 * audit tree (jcs-audit-lib.mjs and/or sigil/relay/v1) or is named
 * @sorensencc/sigil, so a nested sigil/cli/package.json does not shadow
 * the real package root. Falls back to the nearest package.json ancestor
 * when no stronger signal exists.
 */
function isSigilPackageRoot(dir, packageJsonPath) {
  if (fs.existsSync(path.join(dir, 'jcs-audit-lib.mjs'))) return true;
  if (fs.existsSync(path.join(dir, 'sigil', 'relay', 'v1'))) return true;
  try {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    if (pkg?.name === '@sorensencc/sigil') return true;
  } catch {
    // ignore unreadable/malformed package.json and keep walking
  }
  return false;
}

export function findPackageRoot(fromDir = path.dirname(fileURLToPath(import.meta.url))) {
  let dir = fromDir;
  let nearestWithPackageJson = null;
  while (true) {
    const packageJsonPath = path.join(dir, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      if (!nearestWithPackageJson) nearestWithPackageJson = dir;
      if (isSigilPackageRoot(dir, packageJsonPath)) return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return nearestWithPackageJson ?? fromDir;
    dir = parent;
  }
}

/**
 * Signs and verifies a nonce with the identity's Ed25519 keypair to prove
 * the stored PEM pair is internally consistent and usable. Never returns
 * or logs the nonce or key material -- only pass/fail plus key_id.
 */
export function checkKeypair(identity) {
  if (!identity?.key_id) {
    return { ok: false, error: 'missing key_id' };
  }
  try {
    const { privateKey, publicKey } = identityKeys(identity);
    const nonce = crypto.randomBytes(32);
    const signature = crypto.sign(null, nonce, privateKey);
    const verified = crypto.verify(null, nonce, publicKey, signature);
    if (!verified) return { ok: false, keyId: identity.key_id, error: 'signature did not verify against its own public key' };
    return { ok: true, keyId: identity.key_id };
  } catch (error) {
    return { ok: false, keyId: identity.key_id, error: error.message };
  }
}

/**
 * GETs {relayUrl}/v1/health and reports round-trip latency. Bounded by
 * timeoutMs (default 5000) via AbortController so a hung relay can't hang
 * `sigil doctor` itself; the timer is always cleared. fetchImpl is
 * injectable for tests.
 */
export async function checkRelayConnectivity(relayUrl, { timeoutMs = 5000, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  let timer;
  // Races the fetch against an independent timer rather than trusting
  // fetchImpl to honor AbortSignal -- guarantees the bound holds even
  // against a fetchImpl that ignores the signal.
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve({ timedOut: true }); }, timeoutMs);
  });
  const startedAt = Date.now();
  try {
    const outcome = await Promise.race([
      fetchImpl(new URL('/v1/health', relayUrl), { signal: controller.signal }).then((response) => ({ response })),
      timeout,
    ]);
    if (outcome.timedOut) return { ok: false, error: `relay did not respond within ${timeoutMs}ms` };
    const latencyMs = Date.now() - startedAt;
    if (!outcome.response.ok) return { ok: false, latencyMs, error: `relay responded with HTTP ${outcome.response.status}` };
    return { ok: true, latencyMs };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks `/v1/health` for every pinned peer relay concurrently with a bounded
 * timeout, returning `{ ok, results: [{ domain, relayUrl, ok, latencyMs?, error? }] }`.
 * Returns `ok: true` when `peers` is empty or all peers pass, and `ok: false`
 * if any pinned peer is unreachable or returns non-2xx.
 */
export async function checkPinnedPeersConnectivity(peers = [], { timeoutMs = 5000, fetchImpl = fetch } = {}) {
  const peerList = Array.isArray(peers) ? peers : [];
  const results = await Promise.all(
    peerList.map(async (peer) => {
      const probe = await checkRelayConnectivity(peer.relayUrl, { timeoutMs, fetchImpl });
      return {
        domain: peer.domain,
        relayUrl: peer.relayUrl,
        ...probe,
      };
    }),
  );
  return {
    ok: results.every((r) => r.ok),
    results,
  };
}

/**
 * Validates a Sigil service configuration file against the service schema,
 * checking port allocations and referenced files.
 */
export function checkServiceConfig(configPath, { basePath = process.cwd(), checkFiles = true } = {}) {
  try {
    const config = loadServiceConfigFile(configPath);
    const result = validateServiceConfig(config, { checkFiles, basePath });
    if (!result.ok) {
      return {
        ok: false,
        configPath,
        issues: result.issues,
        error: result.issues.map((i) => `[${i.code}] ${i.path}: ${i.message}`).join('; '),
      };
    }
    return { ok: true, configPath, issues: [] };
  } catch (err) {
    return {
      ok: false,
      configPath,
      error: err.message,
      issues: [{ code: 'CONFIG_LOAD_FAILED', path: configPath, message: err.message }],
    };
  }
}

/**
 * Orchestrates the full `sigil doctor` report: the two repo-conformance
 * audits always run; the keypair check runs only when identityPath is
 * given, the relay check only when relayUrl is given, and the service config
 * check runs when serviceConfigPath is provided or when .sigil/service.json exists.
 * All dependencies are injectable so this stays testable without subprocesses or a real
 * network. Overall pass requires every check that ran to have passed.
 */
export async function runDoctor({
  targetDir = findPackageRoot(),
  identityPath,
  relayUrl,
  serviceConfigPath,
  checkPeers = false,
  peers,
  listPeersFn,
  timeoutMs,
  auditFns: { runJcsAudit = defaultRunJcsAudit, runDepAudit = defaultRunDepAudit } = {},
  loadIdentityFn = loadIdentity,
  fetchImpl,
} = {}) {
  const checks = {
    jcs: runJcsAudit(targetDir),
    dep: runDepAudit(targetDir),
  };

  if (identityPath) {
    try {
      checks.keypair = checkKeypair(loadIdentityFn(identityPath));
    } catch (err) {
      checks.keypair = { ok: false, error: err.message };
    }
  }

  if (relayUrl) {
    checks.relay = await checkRelayConnectivity(relayUrl, { timeoutMs, fetchImpl });
  }

  if (checkPeers || peers !== undefined) {
    try {
      const resolvedPeers = peers !== undefined
        ? peers
        : (typeof listPeersFn === 'function' ? await listPeersFn() : null);
      if (resolvedPeers === null) {
        checks.peers = { ok: false, results: [], error: 'peer repository or listPeersFn is required when checkPeers is enabled' };
      } else {
        checks.peers = await checkPinnedPeersConnectivity(resolvedPeers, { timeoutMs, fetchImpl });
      }
    } catch (err) {
      checks.peers = { ok: false, results: [], error: err.message };
    }
  }

  const effectiveConfigPath = serviceConfigPath !== undefined
    ? serviceConfigPath
    : (fs.existsSync(path.join(targetDir, DEFAULT_SERVICE_CONFIG)) ? path.join(targetDir, DEFAULT_SERVICE_CONFIG) : null);

  if (effectiveConfigPath) {
    checks.serviceConfig = checkServiceConfig(effectiveConfigPath, { basePath: targetDir });
  }

  const pass = Object.values(checks).every((check) => check.pass !== false && check.ok !== false);
  return { pass, checks };
}
