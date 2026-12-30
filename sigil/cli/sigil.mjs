#!/usr/bin/env node
// Sigil CLI -- thin wrapper over the library code in sigil/relay and
// sigil/connectors so a person can send/receive a signed message between
// two local endpoints without hand-writing a script each time.
//
// Local-machine demo only tonight: `sigil relay up` runs an in-process
// relay with an in-memory store (see cli/memory-repository.mjs). It is not
// a hosted service, does not persist across restarts, and has no directory
// of other people's endpoints -- see docs/meta/sigil-cli-roadmap.md for
// what a real multi-user version would need.
import { parseArgs } from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import http from 'node:http';
import { WebSocket } from 'ws';

import { createIdentity, loadIdentity, saveIdentity, identityKeys } from './identity.mjs';
import { loadRegistryFile, addEndpointToRegistry, toRegistryMap, toTokenHashes } from './registry-store.mjs';
import { startRegistryRefresh } from './registry-refresh.mjs';
import { createMemoryRepository } from './memory-repository.mjs';
import { sendWithOptionalReceiptWait, deriveStreamUrl } from './send-with-receipt.mjs';
import { createRelayServer, createOnPersisted } from '../relay/v1/http-server.mjs';
import { createAcceptOptionsBuilder } from '../relay/v1/accept-options.mjs';
import { writeFileAtomicSync } from '../relay/v1/atomic-write.mjs';
import { createStreamServer } from '../relay/v1/stream-server.mjs';
import { createTicketStore } from '../relay/v1/ticket-store.mjs';
import { createBearerAuthenticator } from '../relay/v1/transport-auth.mjs';
import { seedRegistry } from './registry-seed.mjs';
import { createRoomHumanSigner } from '../relay/v1/room-human-signer.mjs';
import { loadWrapKey } from '../relay/v1/key-wrap.mjs';
import { loadReplyTokens } from '../relay/v1/floor-warden-token.mjs';
import { createRoomBotSigner } from '../relay/v1/room-bot-signer.mjs';
import { validateOAuthConfig, resolvePublicPort, buildOAuthStack, buildOAuthProviders, assertProviderIssuersNotAllowlisted } from '../relay/v1/oauth/wiring.mjs';
import { parseTrustedProxy, assertTrustedProxyBind } from '../relay/v1/oauth/visitor-key.mjs';
import { RelayClient } from '../connectors/v1/relay-client.mjs';
import { assertReplyUrl } from './reply-url.mjs';
import { LocalOutbox } from '../connectors/v1/local-outbox.mjs';
import { CLI_KINDS, createCli, isCliKind } from '../bridges/v1/cli-registry.mjs';
import { loadConfigFile, resolveConfig } from './config-resolver.mjs';
import { formatInboxItem, waitForOneInboxMessage, isRetryableInboxWaitExitCode } from './inbox-wait.mjs';
import { appendInboxLedger, readInboxLedger } from './ledger.mjs';
import { signContract, verifyContract } from './contract-signing.mjs';
import { checkRelayConnectivity } from './doctor.mjs';
import { resolveRateLimits, DEFAULT_INBOX_DEPTH_LIMIT } from '../relay/v1/relay-config.mjs';
import { createRelayMetrics } from '../relay/v1/metrics.mjs';
import { createReplyIngress } from '../relay/v1/reply-ingress.mjs';
import { createFloorWardenReadHandler } from '../relay/v1/floor-warden-reads.mjs';
import { createBoardIngressGate } from '../relay/v1/boards.mjs';
import { createBoardWakeDispatcher } from '../relay/v1/board-wakes.mjs';
import { boardNotifyStartupWarnings, loadBoardNotifyConfigFile } from '../relay/v1/board-notify-config.mjs';
import { createReplyTokenMatcher } from '../relay/v1/reply-token.mjs';
import { createAccessMatcher, createAccessVerifier, createIngressMatcher, loadIngressAccessConfig } from '../relay/v1/access-identity.mjs';
import { createFloorWardenGate } from '../relay/v1/floor-warden-gate.mjs';
import { createFloorWardenReplyHandler } from '../relay/v1/floor-warden-replies.mjs';
import { cmdBotAdd, cmdBotDisable, cmdBotToken } from './bot-commands.mjs';
import { cmdIngressDoctor, cmdIngressStatus } from './ingress-commands.mjs';
import { cmdAgentSetInvokable, cmdHumanAdd, cmdHumanAddToRoom, cmdHumanSuspend, cmdHumanUnsuspend } from './human-commands.mjs';
import { runRoomReport } from './room-report-command.mjs';
import { runRoomJoin } from './room-agent-invite-command.mjs';
import { runRoomExport, runVerify, runVerifyHandoff } from './transcript-commands.mjs';
import { cmdIdentityRevoke, cmdInviteCreate, cmdInviteList, cmdInviteRevoke } from './oauth-commands.mjs';
import { provisionIngressEndpoint } from './agentmail-provision.mjs';
import { createAgentMailDeployment } from '../ingress/v1/agentmail-bootstrap.mjs';
import { cmdService } from './service-command.mjs';
import { cmdSecret } from './secret-command.mjs';
import { cmdSchema, cmdTemplate } from './schema-commands.mjs';
import { cmdSessionStatus } from './session-status-command.mjs';
import { cmdBackup } from './backup-command.mjs';
import { runHealthCheck } from './health-check-command.mjs';
import { runRoomArchive } from './room-archive-command.mjs';
import { runOpsMetrics, runOpsWorkaround } from './ops-metrics-command.mjs';

const DEFAULT_CLI_CONFIG = path.join('.sigil', 'config.json');

const DEFAULT_REGISTRY = path.join('.sigil', 'registry.json');

export function usage() {
  console.log(`sigil <command> [options]

Commands:
  schema [type] [--json]                                    Inspect protocol and envelope JSON schemas for agents
  template <type> [--to id] [--out path]                   Emit scaffolded envelope template (task|task.result|room.message|contract)
  init <name> [--owner <owner_id> | --federation-owner <federated_id>] [--registry path] [--domain domain]      Create a local identity and register it (domain defaults to "local"; --federation-owner allows an owner id whose domain differs from --domain)
  sign-contract --contract path --identity path [--output path]          Sign a TorqueQuery agent dispatch contract
  verify-contract --contract path --registry path                        Verify a signed TorqueQuery agent dispatch contract
  agent run --identity path --relay-url url [--worker path] [--room-bridge claude|codex|copilot|router|floor-warden|email] [--room-sessions path] [--agent-command cmd] [--agent-cwd dir] [--router-model m] [--router-ollama-url u] [--router-timeout-ms n] [--router-context-messages n] [--router-sole-agent-fallback on|off] [--floor-warden-url-env N --floor-warden-key-env N [--floor-warden-key-header name] --floor-warden-reply-url url [--floor-warden-bot-id id] [--reply-timeout-ms n] [--floor-warden-post-timeout-ms n] [--floor-warden-retry-backoff-ms n,n,...]] [--email-provider agentmail|resend --email-api-key-env N --email-from-env N --email-to-env N --email-reply-url url [--email-bot-id id] [--email-wake-on mention,assignee,router] [--reply-timeout-ms n] [--email-post-timeout-ms n]] [--stream-url url] [--poll-interval-ms n] [--safety-poll-ms n]
                                                            Run the agent daemon; --room-bridge answers room.message deliveries via a local CLI (claude, codex, or copilot), or via a local Ollama router (--router-* flags: model, Ollama URL, timeout, context messages, sole-agent fallback on|off, default on), or forwards them to the Floor Warden webhook (--room-bridge floor-warden: webhook URL and key read from the named environment variables; a receive-only identity from sigil bot add is enough), or sends a wake email that carries ids only (--room-bridge email: API key, sender and recipient read from the named environment variables)
  agentmail provision --identity path --installation-id id [--registry path] [--audit-output path]
                                                            Explicitly provision non-mailbox ep_ingress; creates no grants or inbox mapping
  relay up [--registry path] [--port N] [--enable-mock-oidc] [--oidc-issuer-refresh-interval-ms N] [--domain domain] [--federation-mode sync|queue] [--federation-identity path] [--relay-request-freshness-ms N] [--room-system-identity path] [--browser-origin origin]... [--approval-origin origin]... [--rp-id host] [--room-human-identity path] [--public-origin origin] [--public-port N] [--trusted-proxy cloudflare] [--enable-mock-oauth] [--room-key-wrap-key env_var] [--floor-warden-reply-token-env env_var [--floor-warden-reply-token-next-env env_var]] [--room-bot-key-wrap-key env_var] [--ingress-origin https_origin] [--ingress-port N] [--ingress-rate-per-minute N] [--ingress-allow-global-token] [--reconcile-kind endpoint_id=kind]... [--p2p [--p2p-identity path] [--p2p-listen multiaddr] [--p2p-no-mdns]] Run a local relay; --room-system-identity is a dedicated identity file (endpoint ep_relay_system, owner relay_system) that signs room.event envelopes, without it rooms emit no events and the router route answers 503 --browser-origin is an exact origin a browser may call from (repeatable; default none); --approval-origin is an exact origin whose page may complete a WebAuthn approval (repeatable, or SIGIL_APPROVAL_ORIGINS comma-separated; default the relay's own origin; a set list replaces that default, so list the relay's origin too if /approve should keep working);--rp-id is the WebAuthn rpId approvals are signed for (or SIGIL_RP_ID; default the relay's hostname);--room-human-identity is the human identity file the relay signs POST /v1/rooms/{id}/messages with (its key must match the registry key; without it the route answers 503); --public-origin requires --room-human-identity; --room-key-wrap-key names the environment variable holding the 32-byte base64 key that unwraps provisioned humans' signing keys (pass the same name to "human add"); --floor-warden-reply-token-env names the environment variable holding the Floor Warden reply token (at least 32 characters; the reply route POST /v1/rooms/{id}/replies exists only when this is set; --floor-warden-reply-token-next-env names a second variable accepted during rotation); --room-bot-key-wrap-key names the environment variable holding the 32-byte base64 key that unwraps room bots' signing keys; --ingress-origin enables the loopback reply ingress; --ingress-port overrides the relay port plus 5; --ingress-rate-per-minute defaults to 120; --ingress-allow-global-token enables the legacy global token on the ingress; SIGIL_INGRESS_ACCESS_TEAM_DOMAIN, SIGIL_INGRESS_ACCESS_AUD and SIGIL_INGRESS_ACCESS_BOTS (<access_client_id>=<bot_id>,...) together let those bots call the ingress with a verified Cloudflare Access service-token assertion and no reply token; --reconcile-kind sets one endpoint's Postgres kind to the registry file's kind after a REGISTRY_CONFLICT. If you front the relay with a proxy, do not log request URLs for /v1/stream: they carry single-use tickets (blocks; Ctrl+C to stop; set SIGIL_STREAM_SEQ_ENABLED=1 to stamp stream sequences)
  relay well-known generate --identity path --domain domain --endpoint url [--ws-endpoint url] [--sign [--ttl seconds]] [--output path]
                                                            Emit this relay's .well-known/sigil discovery document from a designated endpoint identity
  oidc-issuer add <issuer> --client-id id [--label text] [--assurance level] [--database-url url]
                                                            Provision a real OIDC issuer for /v1/auth/login (requires --database-url or SIGIL_DATABASE_URL; restart the relay, or wait for the next poll, to pick it up)
  oidc-issuer list [--database-url url]                    List all OIDC issuer allow-list entries, including disabled ones
  oidc-issuer remove <issuer> [--database-url url]         Disable an OIDC issuer (soft-disable; re-add with "oidc-issuer add" to re-enable)
  peer resolve <domain> [--database-url url]               Discover and TOFU-pin a peer relay via https://<domain>/.well-known/sigil
  peer resolve --all [--database-url url]                  Re-resolve every tofu-pinned peer; continues past per-domain failure, exits non-zero if any failed
  peer validate-document <path> [--domain <domain>]        Validate a local .well-known/sigil JSON file offline -- no network, no database
  peer add <domain> --relay-url url --public-key key --kid id [--ws-url url] [--confirm] [--database-url url]
                                                            Manually (statically) pin a peer relay -- never auto-updated by discovery
                                                            (--confirm required to overwrite an existing pin)
  peer list [--database-url url]                           List all pinned peer relays
  peer get <domain> [--database-url url]                   Show one pinned peer relay
  peer remove <domain> [--database-url url]                Unpin a peer relay
  peer rotate <domain> --confirm [--database-url url]      Force-overwrite a pinned peer's key set, bypassing the TOFU mismatch check
  human add --name <name> [--room <room_id>:<member|room_manager>]... [--identity path] [--database-url url] [--room-key-wrap-key env_var]   Provision a human with a relay-custodial signing key; with --room the --identity operator must own or manage each room
  human add-to-room --human <human_id> --room <room_id>:<member|room_manager>... [--identity path] [--database-url url]   Add a provisioned human to rooms; the --identity operator must own or manage each room
  human suspend <human_id> [--identity path] [--database-url url]   Suspend a human: their active endpoints, sessions, and in-flight invocations; running relays close their sockets
  human unsuspend <human_id> [--identity path] [--database-url url]   Restore a suspended human and the endpoints the suspension flipped
  bot add --bot-id <id> --endpoint <endpoint_id> --name <display name> [--identity path] [--out path] [--database-url url] [--room-bot-key-wrap-key env_var]   Create a Floor Warden bot endpoint with a relay-held signing key and a receive-only identity file
  bot disable --bot-id <id> [--database-url url]   Disable a Floor Warden bot (idempotent)
  bot token create|rotate|revoke|list --bot-id <id> [--canary] [--token-id id] [--expires-in-days N] [--grace-minutes N] [--database-url url]   Manage per-bot reply tokens
  ingress status [--database-url url]                         Show reply token status and accepted replies
  ingress doctor --origin <url> [--access-client-id-env name --access-client-secret-env name] [--relay-port N --stream-port N --public-port N --ingress-port N]
                                                            Check the reply ingress through its public origin
  agent set-invokable --room <room_id> --agent <endpoint_id> --mode owner|members [--identity path] [--database-url url]   Set who may invoke an agent in a room; only the agent's owner (--identity) may change it
  room join <invite-code> --identity <agent.identity.json> --relay-url <url>   Redeem a room invite as the authenticated agent endpoint
  room report --identity path --relay-url url --room id (--bot id --status s --summary text [--alert t]... | --from-report json) [--state path] [--report-at iso] [--drop-pending] [--resend-as-new]
                                                            Post an Ironbots report as a signed room.message. Exit 0: posted, reconciled, policy skip, already_posted, or operator --drop-pending/--break-lock/--break-state-lock. Exit 1: usage. Exit 2: permanent refusal (report_refused). Exit 3: transient, pending unresolved, or lock_timeout. Also: --state path --break-lock <bot> | --break-state-lock
  room export --room id --out path [--database-url url]    Export a room transcript (envelopes plus sender public keys) as JSON
  room archive --room id [--out-dir path] [--pin path] [--service-config path] [--database-url url] [--record path] [--json]
                                                            Export a room, verify the export offline, and append the result to the weekly verify log. Exit 0: exported and verified. Exit 1: export or verification failed. Exit 2: usage
  verify <file> [--pin keys.json] [--json]                 Verify an exported room transcript offline (no relay): Ed25519 over JCS for every envelope; reports bad, missing, or reordered entries by entry number. Exit 0: verified. Exit 1: verification failed. Exit 2: usage or unreadable file
  verify-handoff <handoff.json> [--transcript file] [--pin keys.json] [--json]  Verify a concise handoff memory bundle (<= 12 files / <= 50K chars) against a signed room transcript offline. Exit 0: verified. Exit 1: rejected. Exit 2: usage or unreadable file
  endpoint revoke <endpoint_id> [--database-url url]       Revoke an endpoint and retire all of its signing keys
  federation outbox list [--database-url url]              List queue-mode federation forward jobs: state counts, then one row per job (no envelope bodies)
  federation outbox show <id> [--database-url url]         Show one relay_jobs federation row's metadata (no envelope body)
  federation outbox retry <id> [--database-url url]        Re-queue a forward_rejected / dead_letter row for another forward attempt
  federation invite create --peer <domain> --endpoint <fid> --identity <path> [--ttl 24h] [--database-url url]
                                                            Mint a redemption code for a peer domain; prints the code once, then the bare link_ref
  federation invite list [--database-url url]              List directory invites: link_ref, peer_domain, status, expires_at (never the code)
  federation invite revoke <link_ref> [--database-url url] Revoke a pending directory invite
  federation invite redeem <code> --identity <path> [--database-url url]
                                                            Redeem a peer's invite code; re-run it if the issuer is unreachable
  federation link list [--status s] [--database-url url]   List federation_directory_links rows: link_ref, role, owners, status, confirmation timestamps
  federation link show <link_ref> [--database-url url]     Show one federation_directory_links row (no hash, no code)
  federation link confirm <link_ref> --identity <path> [--database-url url]
                                                            Issuer-side explicit confirmation of a pending link (the redeemer side auto-confirms at redemption)
  federation link revoke <link_ref> --identity <path> [--database-url url]
                                                            Revoke a pending or active link from either side
  route test <recipient_federated_id> --identity path [--database-url url] [--registry path]
                                                            Read-only federation routing check: parse recipient, peer-directory pin lookup, /v1/health reachability, advisory same-owner line -- sends no envelope
  send [--identity path] [--relay-url url] [--stream-url url] [--wait-for-receipt] --to endpoint_id --to-owner owner_id --message "text" [--conversation id]
                                                            --wait-for-receipt: exits 0 on acknowledged/processed, 7 on processing_failed/dead_letter, 8 on timeout (message was sent; do not resend)
  inbox [--identity path] [--relay-url url] [--watch|--wait] [--loop] [--gaps] [--stream-url url] [--interval ms] [--timeout ms] [--local] [--ledger path]
  resend --identity path --relay-url url --conversation C --from N --to M --sender ep_X
  session-status <conversation> [--database-url url] [--json]
                                                            Show one conversation's stream_seq high-water marks, unrecovered gaps, outstanding resend requests, and relay_jobs
  backup create [--target dir:<path>|s3] [--database-url url] [--key ref] [--keep N] [--service-config path] [--pg-bin dir | --docker-container name]
                                                            Encrypted pg_dump copied to a folder or an S3-compatible bucket (see docs/backup-runbook.md)
  backup list | restore | drill [options]                  List backups; restore one into an empty database; or run the restore drill (restore into a *_drill database, export and verify every room, record the result)
  health check [--service-config path] [--relay-url url] [--public-url url]... [--json]
                                                            Relay health, dead letters, relay_jobs backlog and backup age; alerts a webhook and pings a heartbeat URL. Exit 0: all passed. Exit 1: a check failed
  ops metrics --room id [--days 30] [--service-config path] [--database-url url] [--out-dir dir] [--json]
                                                            Report the 30-day daily-use figures for one room. Exit 0: report printed. Exit 1: the database could not be read, or there is no such room. Exit 2: usage
  ops workaround --note text [--workarounds path]
                                                            Record a time we went around Sigil to get something done
  service <install|start|stop|status|uninstall> [--service-config path] [--dry-run] [--json]
                                                            Manage supervisor service lifecycle (dry-run plan)
  secret <set|get|delete> <target> [options]               Manage secrets in OS credential store (Windows Credential Manager)
  doctor [--identity path] [--relay-url url] [--service-config path] [--peers [--database-url url]] [--json]
                                                            Conformance check: JCS/dependency audits, keypair check (if --identity),
                                                            relay connectivity (if --relay-url), pinned peers health (if --peers),
                                                            and service config validation (if provided or present)

send/inbox resolve --identity/--relay-url/--stream-url from, in order: the flag, then
SIGIL_IDENTITY/SIGIL_RELAY_URL/SIGIL_STREAM_URL env vars, then .sigil/config.json
(default_identity/relay_url/stream_url), then a local default (relay-url only).

Everything here runs on this machine. See docs/meta/sigil-cli-roadmap.md for what's missing for real multi-user use.`);
}

function listenerBindError(name, port, error) {
  return new Error(`sigil relay up: ${name} listener failed to bind on port ${port}: ${error.code ?? error.message}`, { cause: error });
}

function opt(args, flags, fallback) {
  for (const flag of flags) if (args.values[flag] !== undefined) return args.values[flag];
  return fallback;
}

// #255: origins whose pages may run the approval ceremony, and the WebAuthn
// rpId. Flags win over SIGIL_APPROVAL_ORIGINS (comma-separated) and
// SIGIL_RP_ID. Unset, the relay accepts only its own origin and its hostname.
function resolveApprovalConfig(args, env) {
  const fromFlags = args.values['approval-origin'];
  const listed = fromFlags?.length ? fromFlags : (env.SIGIL_APPROVAL_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const origin of listed) {
    let parsed = null;
    try { parsed = new URL(origin); } catch { /* reported below */ }
    if (!parsed || parsed.origin !== origin) throw new Error(`sigil relay up: approval origin must be an exact origin such as https://rooms.example.com, got ${origin}`);
  }
  const rpId = opt(args, ['rp-id']) ?? (env.SIGIL_RP_ID?.trim() || undefined);
  if (rpId !== undefined && !/^[a-z0-9.-]+$/i.test(rpId)) throw new Error(`sigil relay up: rp id must be a bare host name such as example.com, got ${rpId}`);
  return { approvalOrigins: listed.length ? listed : undefined, rpId };
}

function flushPrint(line) {
  return new Promise((resolve, reject) => {
    process.stdout.write(line + '\n', (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function cmdAgentmailProvision(argv) {
  const args = parseArgs({ args: argv, options: { identity: { type: 'string' }, registry: { type: 'string' }, 'audit-output': { type: 'string' }, 'installation-id': { type: 'string' }, runtime: { type: 'string' } } });
  const identityPath = args.values.identity;
  const installationId = args.values['installation-id'];
  if (!identityPath || !installationId) throw new Error('usage: sigil agentmail provision --identity path --installation-id id [--registry path] [--audit-output path]');
  const result = provisionIngressEndpoint({ identityPath, registryPath: args.values.registry ?? DEFAULT_REGISTRY, auditPath: args.values['audit-output'], installationId, runtime: args.values.runtime });
  console.log(JSON.stringify({ code: 'PROVISIONED', endpoint_id: result.record.endpoint_id, installation_id: result.record.installation_id, grants_changed: result.audit.grants_changed, mailbox_mapping: result.audit.mailbox_mapping, audit_event_id: result.audit.event_id }));
}

const NAME_CHARSET = /^[a-z0-9_-]+$/;

async function cmdInit(argv) {
  const args = parseArgs({ args: argv, options: { owner: { type: 'string' }, 'federation-owner': { type: 'string' }, registry: { type: 'string' }, kind: { type: 'string' }, domain: { type: 'string' } }, allowPositionals: true });
  const name = args.positionals[0];
  if (!name) throw new Error('usage: sigil init <name> [--owner <owner_id> | --federation-owner <federated_id>] [--domain domain]');
  if (!NAME_CHARSET.test(name)) throw new Error(`sigil init: <name> "${name}" must match ${NAME_CHARSET} (it becomes the federated id's local part)`);
  const domain = opt(args, ['domain']) ?? 'local';
  const { parseDomain, parseFederatedId, isLocalDomain, resolveDomainOrThrow } = await import('../relay/v1/federated-id.mjs');
  const { host: domainHost } = parseDomain(domain);
  if (domainHost !== 'local') await resolveDomainOrThrow(domain);
  const explicitOwner = opt(args, ['owner']);
  const federationOwner = opt(args, ['federation-owner']);
  if (explicitOwner !== undefined && federationOwner !== undefined) {
    throw new Error('sigil init: both --owner and --federation-owner given; pass at most one');
  }
  let owner;
  if (federationOwner !== undefined) {
    // #3 sub-project amendment: a deliberately cross-domain owner id, so one
    // owner can be shared verbatim across federated relays and the receiver's
    // same-owner exemption can fire. OWNER_DOMAIN_MISMATCH is suppressed for
    // this flag only; the id must still be a well-formed federated id.
    parseFederatedId(federationOwner);
    owner = federationOwner;
  } else if (explicitOwner !== undefined) {
    parseFederatedId(explicitOwner);
    if (!isLocalDomain(explicitOwner, domain)) throw Object.assign(new Error(`sigil init: --owner domain must match --domain`), { code: 'OWNER_DOMAIN_MISMATCH' });
    owner = explicitOwner;
  } else {
    owner = `usr_${name}@${domain}`;
  }
  const registryPath = opt(args, ['registry']) ?? DEFAULT_REGISTRY;
  const identityPath = path.join('.sigil', `${name}.identity.json`);
  const identity = createIdentity({ ownerId: owner, endpointId: `ep_${name}@${domain}`, kind: opt(args, ['kind']) ?? 'human' });
  saveIdentity(identityPath, identity);
  addEndpointToRegistry(registryPath, identity);
  console.log(`Created identity: ${identityPath}`);
  console.log(`Registered ${identity.endpoint_id} (owner ${identity.owner_id}) in ${registryPath}`);
  console.log(`\nKeep ${identityPath} private -- it holds this endpoint's private key and tokens.`);
}

// Refreshes `allowlistSet` in place from `repository.listOidcIssuerAllowlist()`
// on an interval, so `sigil oidc-issuer add`/`remove` take effect without a
// relay restart. Fetches into a temp array first and only clears+repopulates
// the real Set on success -- a DB hiccup during a poll logs and keeps the
// last-known Set rather than emptying it. Only meaningful when polling a
// shared Postgres allow-list; callers should not start this against the
// in-memory repository. Returns the interval handle (already unref()'d) so a
// test can clearInterval it instead of waiting for process exit.
export function startOidcIssuerAllowlistPolling({ repository, allowlistSet, intervalMs = 30_000 }) {
  return setInterval(async () => {
    try {
      const entries = await repository.listOidcIssuerAllowlist();
      allowlistSet.clear();
      for (const entry of entries) allowlistSet.add(entry.issuer);
    } catch (error) {
      console.error(`sigil: OIDC issuer allow-list poll failed, keeping last-known list: ${error.message}`);
    }
  }, intervalMs).unref();
}

export const RELAY_UP_OPTIONS = { registry: { type: 'string' }, port: { type: 'string' }, 'stream-port': { type: 'string' }, 'database-url': { type: 'string' }, 'enable-mock-oidc': { type: 'boolean' }, 'oidc-issuer-refresh-interval-ms': { type: 'string' }, domain: { type: 'string' }, 'federation-mode': { type: 'string' }, 'federation-identity': { type: 'string' }, 'room-system-identity': { type: 'string' }, 'browser-origin': { type: 'string', multiple: true }, 'approval-origin': { type: 'string', multiple: true }, 'rp-id': { type: 'string' }, 'room-human-identity': { type: 'string' }, 'room-key-wrap-key': { type: 'string' }, 'floor-warden-reply-token-env': { type: 'string' }, 'floor-warden-reply-token-next-env': { type: 'string' }, 'room-bot-key-wrap-key': { type: 'string' }, 'notify-config': { type: 'string' }, 'ingress-origin': { type: 'string' }, 'ingress-port': { type: 'string' }, 'ingress-rate-per-minute': { type: 'string' }, 'ingress-allow-global-token': { type: 'boolean' }, 'public-origin': { type: 'string' }, 'public-port': { type: 'string' }, 'trusted-proxy': { type: 'string' }, 'enable-mock-oauth': { type: 'boolean' }, 'reconcile-kind': { type: 'string', multiple: true }, 'relay-request-freshness-ms': { type: 'string' }, p2p: { type: 'boolean' }, 'p2p-listen': { type: 'string' }, 'p2p-identity': { type: 'string' }, 'p2p-no-mdns': { type: 'boolean' } };

async function cmdRelayUp(argv) {
  const args = parseArgs({ args: argv, options: RELAY_UP_OPTIONS });
  const registryPath = opt(args, ['registry']) ?? DEFAULT_REGISTRY;
  if (opt(args, ['public-origin']) !== undefined && !opt(args, ['room-human-identity'])) throw new Error('sigil relay up: --public-origin requires --room-human-identity');
  const trustedProxy = parseTrustedProxy(opt(args, ['trusted-proxy']));
  if (trustedProxy && opt(args, ['public-origin']) === undefined) throw new Error('sigil relay up: --trusted-proxy requires --public-origin');
  const reconcileKind = new Map();
  for (const spec of args.values['reconcile-kind'] ?? []) {
    const eq = spec.indexOf('=');
    const kind = eq > 0 ? spec.slice(eq + 1) : '';
    if (!['human', 'agent', 'system'].includes(kind)) throw new Error(`sigil relay up: --reconcile-kind expects <endpoint_id>=<human|agent|system>, got "${spec}"`);
    reconcileKind.set(spec.slice(0, eq), kind);
  }
  const port = Number(opt(args, ['port']) ?? 0);
  const streamPort = Number(opt(args, ['stream-port']) ?? (port ? port + 1 : 0));
  const databaseUrl = opt(args, ['database-url']) ?? process.env.SIGIL_DATABASE_URL;
  const notifyConfigPath = opt(args, ['notify-config']);
  const notifyConfig = notifyConfigPath ? loadBoardNotifyConfigFile(notifyConfigPath, process.env) : null;
  const ingressOrigin = opt(args, ['ingress-origin']);
  const ingressAllowGlobalToken = Boolean(args.values['ingress-allow-global-token']);
  // Read only with the ingress on, so the kill switch (no --ingress-origin)
  // still starts the relay with these variables left in its env file.
  let ingressAccess = null;
  const ingressRateRaw = opt(args, ['ingress-rate-per-minute']);
  const ingressRatePerMinute = ingressRateRaw === undefined ? 120 : Number(ingressRateRaw);
  const ingressPortRaw = opt(args, ['ingress-port']);
  const ingressPort = ingressPortRaw === undefined ? (port ? port + 5 : 0) : Number(ingressPortRaw);
  const validatePort = (name, value, raw = value) => {
    if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`sigil relay up: --${name} must be an integer 0-65535, got "${raw}"`);
  };
  validatePort('port', port, opt(args, ['port']) ?? 0);
  validatePort('stream-port', streamPort, opt(args, ['stream-port']) ?? streamPort);
  if (ingressOrigin !== undefined) {
    ingressAccess = loadIngressAccessConfig(process.env);
    let origin;
    try { origin = new URL(ingressOrigin); } catch { origin = null; }
    if (!origin || origin.protocol !== 'https:' || origin.origin !== ingressOrigin) throw new Error('sigil relay up: --ingress-origin must be a bare https: origin');
    if (!databaseUrl) throw new Error('sigil relay up: --ingress-origin requires --database-url (or SIGIL_DATABASE_URL)');
    if (!opt(args, ['room-bot-key-wrap-key'])) throw new Error('sigil relay up: --ingress-origin requires --room-bot-key-wrap-key');
    if (!port) throw new Error('sigil relay up: --ingress-origin requires a non-zero --port');
    validatePort('ingress-port', ingressPort, ingressPortRaw ?? ingressPort);
    const publicPortForValidation = opt(args, ['public-port']) === undefined ? (port ? port + 2 : 0) : Number(opt(args, ['public-port']));
    validatePort('public-port', publicPortForValidation, opt(args, ['public-port']) ?? publicPortForValidation);
    const ports = [port, streamPort, publicPortForValidation, ingressPort];
    if (new Set(ports).size !== ports.length) throw new Error(`sigil relay up: relay, stream, public and ingress ports must be distinct (relay=${port}, stream=${streamPort}, public=${publicPortForValidation}, ingress=${ingressPort}); 8793 overlaps the mesh stream port`);
    if (!Number.isInteger(ingressRatePerMinute) || ingressRatePerMinute <= 0) throw new Error(`sigil relay up: --ingress-rate-per-minute must be a positive integer, got "${ingressRateRaw}"`);
  }
  const enableMockOidc = Boolean(args.values['enable-mock-oidc']) || process.env.SIGIL_ENABLE_MOCK_OIDC === '1';
  const streamSequenceEnabled = process.env.SIGIL_STREAM_SEQ_ENABLED === '1';
  const oidcIssuerRefreshIntervalMsRaw = opt(args, ['oidc-issuer-refresh-interval-ms']);
  const oidcIssuerRefreshIntervalMs = oidcIssuerRefreshIntervalMsRaw === undefined ? 30_000 : Number(oidcIssuerRefreshIntervalMsRaw);
  if (!Number.isInteger(oidcIssuerRefreshIntervalMs) || oidcIssuerRefreshIntervalMs <= 0) {
    throw new Error(`--oidc-issuer-refresh-interval-ms must be a positive integer, got "${oidcIssuerRefreshIntervalMsRaw}"`);
  }
  // Inbound relay-request freshness window (signed_at skew tolerance). Flag
  // beats env beats the built-in default; `resolveRelayRequestFreshnessMs`
  // clamps to [60s, 1h] and falls back to 300s for anything unparseable. An
  // empty string from either source counts as "unset" rather than 0, which
  // would otherwise clamp up to the 60s floor and silently narrow the window.
  const relayRequestFreshnessMsRaw =
    opt(args, ['relay-request-freshness-ms'])
    ?? (process.env.SIGIL_RELAY_REQUEST_FRESHNESS_MS || undefined);
  const relayRequestFreshnessMs =
    relayRequestFreshnessMsRaw === undefined || relayRequestFreshnessMsRaw === ''
      ? undefined
      : Number(relayRequestFreshnessMsRaw);
  // Validate before anything starts listening or polling so a bad file exits cleanly.
  let roomSystemIdentity = null;
  const roomSystemPath = opt(args, ['room-system-identity']);
  if (roomSystemPath) {
    const { loadRoomSystemIdentity } = await import('../relay/v1/room-system-identity.mjs');
    roomSystemIdentity = loadRoomSystemIdentity(roomSystemPath);
  }
  const relayDomain = opt(args, ['domain']);
  let isLocalDomain;
  if (relayDomain !== undefined) {
    const federatedId = await import('../relay/v1/federated-id.mjs');
    federatedId.parseDomain(relayDomain); // throws INVALID_DOMAIN_SYNTAX / INVALID_PORT before anything else runs
    isLocalDomain = federatedId.isLocalDomain;
  }
  const federationMode = opt(args, ['federation-mode']);
  let federationIdentity;
  if (federationMode !== undefined) {
    if (!['sync', 'queue'].includes(federationMode)) throw new Error('sigil relay up: --federation-mode must be "sync" or "queue"');
    if (relayDomain === undefined) throw new Error('sigil relay up: --federation-mode requires --domain');
    const identityPath = opt(args, ['federation-identity']);
    if (!identityPath) throw new Error('sigil relay up: --federation-mode requires --federation-identity <path>');
    federationIdentity = loadIdentity(identityPath); // throws on missing / non-JSON
    if (federationMode === 'queue' && !databaseUrl) throw new Error('sigil relay up: --federation-mode queue requires --database-url (or SIGIL_DATABASE_URL); in-memory relays have no durable outbox');
  }
  const data = loadRegistryFile(registryPath);
  if (!data.endpoints.length) throw new Error(`No endpoints in ${registryPath}. Run "sigil init <name> --owner <owner_id>" (or --federation-owner <federated_id>) first.`);
  if (relayDomain !== undefined && !data.endpoints.some((ep) => isLocalDomain(ep.endpoint_id, relayDomain))) {
    console.log(`WARNING: no endpoint in ${registryPath} belongs to domain "${relayDomain}" -- every envelope will be rejected with RECIPIENT_NOT_LOCAL. Register an endpoint with "sigil init <name> --owner <owner_id> --domain ${relayDomain}" (or --federation-owner <federated_id> for an owner whose domain differs from --domain), or drop --domain.`);
  }
  const registry = toRegistryMap(data);
  const tokenHashes = toTokenHashes(data);
  let repository;
  let pool = null;
  if (databaseUrl) {
    const { applyMigrations } = await import('../scripts/apply-migrations.mjs');
    await applyMigrations(databaseUrl);
    const { PostgresRepository } = await import('../relay/v1/postgres-repository.mjs');
    const { default: pg } = await import('pg');
    const { instrumentPool, relayPoolOptions, positiveIntFromEnv, DEFAULT_SLOW_QUERY_MS } = await import('../relay/v1/pool-instrumentation.mjs');
    pool = instrumentPool(new pg.Pool({ connectionString: databaseUrl, ...relayPoolOptions(process.env) }), { slowQueryMs: positiveIntFromEnv(process.env.SIGIL_DB_SLOW_QUERY_MS, DEFAULT_SLOW_QUERY_MS) });
    repository = new PostgresRepository({ pool });

    if (enableMockOidc) {
      const { FIXTURE_ISSUER } = await import('../relay/v1/mock-oidc.mjs');
      await repository.upsertMockOidcIssuerAllowlist({ issuer: FIXTURE_ISSUER });
    }

    await seedRegistry(pool, data, { reconcileKind });
  } else {
    repository = createMemoryRepository({ registry });
  }

  // AgentMail is built before `stream` and `relayLogger` exist, so it gets a
  // late-bound handle; acceptOptionsHolder.build is set once the base is complete.
  const acceptOptionsHolder = { build: null };
  let agentmailDeployment = null;
  if (process.env.SIGIL_AGENTMAIL_ENABLE === '1') {
    const loadAdapterModule = async (key) => {
      const modulePath = process.env[key];
      if (!modulePath) return null;
      const loaded = await import(pathToFileURL(path.resolve(modulePath)).href);
      return loaded;
    };
    const providerModule = await loadAdapterModule('SIGIL_AGENTMAIL_PROVIDER_MODULE');
    const secretModule = await loadAdapterModule('SIGIL_AGENTMAIL_SECRET_PROVIDER_MODULE');
    const rotationModule = await loadAdapterModule('SIGIL_AGENTMAIL_PROVIDER_ROTATION_MODULE');
    const ingressEndpoint = data.endpoints.find((endpoint) => endpoint.endpoint_id === 'ep_ingress');
    agentmailDeployment = await createAgentMailDeployment({
      env: process.env,
      mode: databaseUrl ? 'production' : 'test',
      registry,
      repository,
      ingress: ingressEndpoint ? { endpoint: ingressEndpoint, ownerId: ingressEndpoint.owner_id, signer: ingressEndpoint.signer } : null,
      providerFactory: providerModule?.createAgentMailProvider,
      secretProviders: secretModule?.secretProviders ?? secretModule?.providers ?? {},
      providerRotation: rotationModule?.providerRotation,
      buildAcceptOptions: (overrides) => acceptOptionsHolder.build(overrides),
    });
  }

  // Stream server needs its own http.Server (createRelayServer builds one
  // internally and doesn't accept an existing one), so push notifications
  // run on a second port, separate from the main relay HTTP port.
  const streamHttpServer = http.createServer();
  const relayLogger = Object.freeze({
    debug: (entry) => console.debug(JSON.stringify(entry)),
    info: (entry) => console.info(JSON.stringify(entry)),
    warn: (entry) => console.warn(JSON.stringify(entry)),
    error: (entry) => console.error(JSON.stringify(entry)),
  });
  let floorWardenReplies = null;
  let botSigner = null;
  const replyTokenEnv = opt(args, ['floor-warden-reply-token-env']);
  const replyTokenNextEnv = opt(args, ['floor-warden-reply-token-next-env']);
  if (replyTokenNextEnv && !replyTokenEnv) throw new Error('sigil relay up: --floor-warden-reply-token-next-env requires --floor-warden-reply-token-env');
  if (replyTokenEnv) {
    try {
      floorWardenReplies = { tokens: loadReplyTokens(process.env, replyTokenEnv, replyTokenNextEnv) };
    } catch (error) { throw error.code ? new Error(`${error.code}: ${error.message}`) : error; }
  }
  const botWrapKeyRef = opt(args, ['room-bot-key-wrap-key']);
  const roomBotWrapKey = botWrapKeyRef ? loadWrapKey(botWrapKeyRef) : undefined;
  // Without the bot wrap key the relay still runs; the signer then throws
  // WRAP_KEY_UNAVAILABLE and the reply route answers 503 BOT_SIGNING_UNAVAILABLE.
  // createRelayServer binds the handler to this signer and its accept path.
  if (floorWardenReplies || ingressOrigin) {
    botSigner = createRoomBotSigner({ repository, wrapKey: roomBotWrapKey });
    if (floorWardenReplies) floorWardenReplies.botSigner = botSigner;
  }
  const publicOrigin = opt(args, ['public-origin']);
  const allowedOrigins = [...(args.values['browser-origin'] ?? []), ...(publicOrigin ? [publicOrigin] : [])];
  const { approvalOrigins, rpId } = resolveApprovalConfig(args, process.env);
  const ticketStore = createTicketStore();
  let humanSigner = null;
  const humanIdentityPath = opt(args, ['room-human-identity']);
  if (humanIdentityPath) {
    try {
      const wrapKeyRef = opt(args, ['room-key-wrap-key']);
      const roomWrapKey = wrapKeyRef ? loadWrapKey(wrapKeyRef) : undefined;
      // One leaked key must not unwrap both the human and the bot signing keys.
      if (roomWrapKey && roomBotWrapKey && roomWrapKey.equals(roomBotWrapKey)) {
        throw Object.assign(new Error('--room-bot-key-wrap-key and --room-key-wrap-key must hold different keys'), { code: 'WRAP_KEY_REUSED' });
      }
      humanSigner = createRoomHumanSigner({ identity: loadIdentity(humanIdentityPath), repository, wrapKey: roomWrapKey });
      await humanSigner.verifyOperator();
    } catch (error) {
      throw error.code ? new Error(`${error.code}: ${error.message}`) : error;
    }
  }
  // Postgres mode: owner, kind, and liveness come from Postgres through a 5 s
  // cache that sigil_admin notifications clear. Memory mode reads the registry.
  let registryRefresh = null;
  const bearerAuth = createBearerAuthenticator(tokenHashes, registry, {
    repository: pool ? repository : null,
    isAvailable: () => (registryRefresh ? registryRefresh.isAvailable() : true),
  });
  const relayMetrics = createRelayMetrics();
  // The public (cookie-only) listener must exist before the stream server so
  // /v1/stream shares its http.Server; the stack reaches `stream` lazily.
  let publicStack = null;
  let publicServer = null;
  const { attachmentLimitsFromEnv, startAttachmentReaper } = await import('../relay/v1/room-attachments.mjs');
  const attachmentLimits = attachmentLimitsFromEnv(process.env);
  const publicPortRaw = opt(args, ['public-port']);
  const publicPort = publicPortRaw === undefined ? undefined : Number(publicPortRaw);
  if (publicPort !== undefined && (!Number.isInteger(publicPort) || publicPort < 0 || publicPort > 65535)) throw new Error(`sigil relay up: --public-port must be an integer 0-65535, got "${publicPortRaw}"`);
  const enableMockOAuth = Boolean(args.values['enable-mock-oauth']);
  if (publicOrigin) {
    validateOAuthConfig({
      databaseUrl, publicOrigin, port, publicPort,
      roomKeyWrapKey: opt(args, ['room-key-wrap-key']), roomHumanIdentity: humanIdentityPath,
    });
    const oauthProviders = buildOAuthProviders({ env: process.env, enableMockOAuth });
    assertProviderIssuersNotAllowlisted({
      providers: Object.values(oauthProviders),
      oidcIssuerAllowlist: new Set((await repository.listOidcIssuerAllowlist()).map((entry) => entry.issuer)),
    });
    const operatorEntry = await repository.lookupTrustedEndpoint(loadIdentity(humanIdentityPath).endpoint_id);
    publicStack = buildOAuthStack({
      repository, publicOrigin, wrapKey: loadWrapKey(opt(args, ['room-key-wrap-key'])), operatorHumanId: operatorEntry.owner_id,
      ticketStore, stream: { closeSession: (sessionId) => stream.closeSession(sessionId) },
      roomRouteContext: () => ({ attachmentLimits, repository, registry, now: new Date(), stream, inboxDepthLimit: DEFAULT_INBOX_DEPTH_LIMIT, systemIdentity: roomSystemIdentity, logger: relayLogger, ticketStore, humanSigner, buildAcceptOptions }),
      env: process.env, enableMockOAuth, trustedProxy, metrics: relayMetrics, logger: relayLogger, notifyConfig, providers: oauthProviders,
    });
    publicServer = publicStack.listener;
  } else if (enableMockOAuth) {
    throw new Error('sigil relay up: --enable-mock-oauth requires --public-origin');
  }
  const stream = createStreamServer({ server: streamHttpServer, authenticate: bearerAuth, ticketStore, allowedOrigins, logger: relayLogger, repository, publicServer, publicOrigin: publicOrigin ?? null, admitPublicStream: publicStack?.admitStream ?? null });
  registryRefresh = startRegistryRefresh({
    registryPath,
    registry,
    tokenHashes,
    logger: relayLogger,
    onInvalidate: (ids) => {
      for (const id of ids) {
        bearerAuth.clear?.({ endpointId: id });
        stream?.closeRevoked?.({ endpointId: id, endpointRemoved: !registry.has(id), isTokenCurrent: (digest) => tokenHashes.get(digest) === id });
        stream?.revalidate?.({ endpointId: id });
      }
    },
  });
  await registryRefresh.refreshNow();
  let adminListener = null;
  if (pool) {
    const { startAdminListener, createAdminMessageHandler } = await import('../relay/v1/admin-notify.mjs');
    adminListener = await startAdminListener({
      pool,
      onMessage: createAdminMessageHandler({ auth: bearerAuth, stream, repository, logger: relayLogger }),
      // Notifications sent while the listener was down are lost, so drop every cached entry
      // and revalidate all open sockets.
      onReconnect: async () => {
        bearerAuth.clearAll();
        await stream?.revalidateAll?.();
      },
      logger: relayLogger,
    });
  }
  const buildAcceptOptions = createAcceptOptionsBuilder({
    registered: registry, request_id: undefined, now: undefined, repository, relayDomain, persist: undefined,
    federationMode, federationIdentity, fetchImpl: undefined, stream_seq: { enabled: streamSequenceEnabled },
    resendMetrics: relayMetrics, logger: relayLogger,
    onPersisted: createOnPersisted(stream, { repository, logger: relayLogger }), systemIdentity: roomSystemIdentity, stream,
  });
  acceptOptionsHolder.build = buildAcceptOptions;
  const startupListeners = [];
  const closeStartupListeners = async () => {
    while (startupListeners.length) {
      const listener = startupListeners.pop();
      if (listener?.listening) await new Promise((resolve) => listener.close(resolve));
    }
  };
  const closeStartupResources = async () => {
    registryRefresh?.close();
    await closeStartupListeners();
    agentmailDeployment?.close();
    await adminListener?.close();
    await pool?.end();
  };
  const listenHttp = (listener, port, name) => new Promise((resolve, reject) => {
    const onError = (error) => {
      listener.removeListener('listening', onListening);
      void closeStartupResources().finally(() => reject(listenerBindError(name, port, error)));
    };
    const onListening = () => {
      listener.removeListener('error', onError);
      startupListeners.push(listener);
      resolve();
    };
    listener.once('error', onError);
    listener.once('listening', onListening);
    listener.listen(port, '127.0.0.1');
  });
  await listenHttp(streamHttpServer, streamPort, 'stream');
  const streamAddress = streamHttpServer.address();
  let publicAddress = null;
  if (publicServer) {
    const resolvedPublicPort = resolvePublicPort({ port, publicPort });
    await listenHttp(publicServer, resolvedPublicPort, 'public');
    publicAddress = publicServer.address();
    try { assertTrustedProxyBind({ trustedProxy, address: publicAddress.address }); }
    catch (error) { await closeStartupResources(); throw error; }
  }
  let ingressListener = null;
  let ingressAddress = null;
  if (ingressOrigin) {
    const replyTokenMatch = createReplyTokenMatcher({ repository, globalTokens: floorWardenReplies?.tokens, allowGlobal: ingressAllowGlobalToken, logger: relayLogger });
    // Bots listed in SIGIL_INGRESS_ACCESS_BOTS may authenticate with their
    // Cloudflare Access service token alone; every other caller needs a reply token.
    const ingressMatch = ingressAccess
      ? createIngressMatcher({ replyToken: replyTokenMatch, access: createAccessMatcher({ verify: createAccessVerifier(ingressAccess), bots: ingressAccess.bots, logger: relayLogger }) })
      : replyTokenMatch;
    const ingressGate = createFloorWardenGate({
      match: replyTokenMatch,
      handler: createFloorWardenReplyHandler({ repository, botSigner, buildAcceptOptions }),
      distinguishEndpointPrincipal: false,
      logger: relayLogger,
    });
    const ingressReadGate = createFloorWardenGate({
      match: replyTokenMatch,
      handler: createFloorWardenReadHandler({ repository }),
      distinguishEndpointPrincipal: false,
      logger: relayLogger,
    });
    ingressListener = createReplyIngress({ gate: ingressGate, readGate: ingressReadGate, boardGate: createBoardIngressGate({ repository, logger: relayLogger, notifyConfig, dispatchWake: createBoardWakeDispatcher({ repository, registry, humanSigner, buildAcceptOptions }) }), match: ingressMatch, repository, ratePerMinute: ingressRatePerMinute, metrics: relayMetrics, logger: relayLogger });
    try {
      ingressAddress = await ingressListener.listen(ingressPort);
      startupListeners.push(ingressListener.server);
    } catch (error) {
      await closeStartupResources();
      throw listenerBindError('reply ingress', ingressPort, error);
    }
  }

  // Optional libp2p transport (spec §8), started alongside the existing
  // HTTP/WS relay rather than replacing it. Off by default -- without
  // --p2p, cmdRelayUp's behavior is byte-for-byte unchanged from before this
  // block existed.
  //
  // Identity source: the registry (`data.endpoints`, loaded above) only ever
  // holds PUBLIC endpoint data (registry-store.mjs's toRegistryMap /
  // addEndpointToRegistry never write a private key into registry.json --
  // that would leak every registered endpoint's signing key to anyone who
  // can read the relay's registry file). The libp2p host needs its OWN
  // private key material to derive a PeerId (see p2p-host.mjs), so it is
  // loaded the same way --federation-identity is: a separate identity file
  // (written by `sigil init`, containing private_key_pem) via loadIdentity.
  //
  // This block is placed after `stream`/`streamHttpServer` are created (final
  // review M2) so that `wireDataProtocol` can be handed the exact same
  // `onPersisted` closure (see http-server.mjs's `createOnPersisted`) that
  // the HTTP transport uses -- otherwise p2p-accepted envelopes never notify
  // WebSocket stream subscribers or emit delivery receipts.
  let p2pHost = null;
  if (args.values.p2p) {
    const p2pIdentityPath = opt(args, ['p2p-identity']);
    if (!p2pIdentityPath) throw new Error('sigil relay up: --p2p requires --p2p-identity <path> (an identity file written by "sigil init", not the registry file)');
    const p2pIdentity = loadIdentity(p2pIdentityPath); // throws on missing / non-JSON
    const { createP2pHost } = await import('../relay/v1/transport-libp2p/p2p-host.mjs');
    const { wireDataProtocol } = await import('../relay/v1/transport-libp2p/p2p-data-protocol.mjs');
    const { wireControlProtocol } = await import('../relay/v1/transport-libp2p/p2p-control-protocol.mjs');
    p2pHost = await createP2pHost({
      identity: p2pIdentity,
      // Default to loopback, not 0.0.0.0: this relay's whole in-process test
      // suite (and its own p2p-host.test.mjs) dials over 127.0.0.1, and an
      // 0.0.0.0 listen's interface-expansion into getMultiaddrs() is not
      // guaranteed to include a loopback entry on every platform/sandbox.
      listenAddrs: [opt(args, ['p2p-listen']) ?? '/ip4/127.0.0.1/tcp/0'],
      // m7: mDNS used to be hard-enabled with no opt-out. A relay that
      // advertises itself on the local network's multicast segment may not
      // be wanted (shared/untrusted LAN, container host networking that
      // leaks mDNS beyond the intended peers) -- --p2p-no-mdns lets an
      // operator keep --p2p (still needed for the data/control protocols
      // and any explicit --p2p-listen dial-in) without that broadcast.
      enableMdns: !args.values['p2p-no-mdns'],
      // enableDht deliberately left false (off by default in createP2pHost
      // too): createP2pHost now registers the "@libp2p/ping" service
      // kad-dht requires (TODOS.md: "p2p-host.mjs's enableDht: true path
      // throws at startup" -- fixed 2026-09-20, see p2p-host.test.mjs), so
      // the startup crash this comment used to document no longer applies.
      // Still off by default here: turning on Kademlia changes what this
      // relay advertises/discovers on the network, which is a deployment
      // decision (see TODOS.md "sigil relay up --p2p's default listen
      // address is loopback-only") not made yet, not a remaining bug.
      enableDht: false,
    });
    wireControlProtocol(p2pHost);
    // repository is passed through exactly as http-server.mjs's own
    // acceptEnvelopeAsync call site does (registered/relayDomain/
    // federationMode/repository) -- both the Postgres- and memory-backed
    // repositories built above implement `withTransaction`, so
    // acceptEnvelopeAsync always takes its repository-backed persistence
    // path here and never needs the legacy `options.persist` callback (that
    // callback exists only for the no-repository unit-test path in
    // accept-envelope.mjs). No `repository.saveDelivery`/`insertMessage`
    // method exists anywhere in this codebase -- verified by grep before
    // wiring this up, per this task's brief.
    //
    // federationIdentity / onPersisted / stream_seq mirror http-server.mjs's
    // acceptEnvelopeAsync call site (sigil/relay/v1/http-server.mjs:381-383)
    // exactly, so a foreign-domain recipient arriving over
    // /sigil/data/1.0.0 forwards correctly instead of throwing an
    // unguarded TypeError (final review M1), envelopes accepted over p2p
    // notify WS stream subscribers / emit delivery receipts identically to
    // HTTP (M2), and SIGIL_STREAM_SEQ_ENABLED=1 applies uniformly across
    // both transports instead of leaving unstamped holes in the
    // session-layer sequence stream (M3).
    // m8: reuse the SAME relayLogger/relayMetrics instances the HTTP
    // transport is handed at the createRelayServer call site below (not a
    // second, separately-constructed instance) so p2p-accepted traffic
    // shows up in the same log stream / metric counters as HTTP -- the
    // "which instance" question TODOS.md flagged as needing a decision was
    // already settled by this file: both transports share one relay
    // process's logger and metrics, never per-transport ones.
    wireDataProtocol(p2pHost, {
      registered: registry,
      buildAcceptOptions,
    });
    for (const addr of p2pHost.getMultiaddrs()) console.log(`sigil relay p2p listening on ${addr.toString()}`);
  }

  const oidcIssuerAllowList = new Set((await repository.listOidcIssuerAllowlist()).map((entry) => entry.issuer));
  // Only meaningful when persisting to Postgres -- polling a single-process
  // in-memory repository for changes nothing else can make is pointless.
  if (databaseUrl) startOidcIssuerAllowlistPolling({ repository, allowlistSet: oidcIssuerAllowList, intervalMs: oidcIssuerRefreshIntervalMs });

  if (roomSystemIdentity) await repository.ensureRoomSystemEndpoint({ identity: roomSystemIdentity, now: new Date() });

  let server;
  const relayOrigin = () => {
    const addr = server?.address();
    return addr ? `http://127.0.0.1:${addr.port}` : `http://127.0.0.1:${port}`;
  };
  server = createRelayServer({ attachmentLimits, floorWardenReplies, notifyConfig, buildAcceptOptions, roomSystemIdentity, registry, repository, authenticate: bearerAuth, stream, ticketStore, allowedOrigins, approvalOrigins, rpId, humanSigner, relayOrigin, enableMockOidc, oidcIssuerAllowList, relayDomain, federationMode, federationIdentity, relayRequestFreshnessMs, stream_seq: { enabled: streamSequenceEnabled }, logger: relayLogger, resendMetrics: relayMetrics, agentmailIngress: agentmailDeployment?.agentmailIngress, agentmailControl: agentmailDeployment?.agentmailControl, registryRefreshAvailable: () => Boolean(registryRefresh?.isAvailable()) });
  await listenHttp(server, port, 'relay');
  const address = server.address();
  let federationReaperTimer;
  if (federationMode === 'queue') {
    const { startFederationReaper } = await import('../relay/v1/federation-reaper.mjs');
    federationReaperTimer = startFederationReaper({ repository, identity: federationIdentity, originDomain: relayDomain });
    console.log('Federation outbox reaper running (60s interval).');
  }
  const { startResendWorker } = await import('../relay/v1/resend-worker.mjs');
  const resendWorkerTimer = startResendWorker({ repository, stream, logger: relayLogger, metrics: relayMetrics });
  const { startBoardNotifyWorker } = await import('../relay/v1/board-notify-worker.mjs');
  const boardNotifyWorker = startBoardNotifyWorker({ repository, notifyConfig, logger: relayLogger, metrics: relayMetrics });
  if (boardNotifyWorker) console.log('Board notify worker running (15s interval).');
  for (const warning of boardNotifyStartupWarnings(notifyConfig)) relayLogger.warn(warning);
  const { startEventLoopMonitor, DEFAULT_EVENT_LOOP_WARN_MS } = await import('../relay/v1/event-loop-monitor.mjs');
  const { positiveIntFromEnv: envInt } = await import('../relay/v1/pool-instrumentation.mjs');
  const eventLoopMonitor = startEventLoopMonitor({ thresholdMs: envInt(process.env.SIGIL_EVENT_LOOP_WARN_MS, DEFAULT_EVENT_LOOP_WARN_MS) });
  if (resendWorkerTimer) console.log('Session resend worker running (60s interval).');
  const { startApprovalExpirySweep } = await import('../relay/v1/approval-expiry-sweep.mjs');
  const approvalExpirySweep = startApprovalExpirySweep({ repository, systemIdentity: roomSystemIdentity, registered: registry, stream, logger: relayLogger });
  const attachmentReaper = startAttachmentReaper({ repository, limits: attachmentLimits, logger: relayLogger });
  const { startQuotaUsageSweep } = await import('../relay/v1/quota-usage-sweep.mjs');
  const quotaUsageSweep = startQuotaUsageSweep({ repository, logger: relayLogger });
  if (enableMockOidc) console.log('WARNING: mock-OIDC login is enabled (--enable-mock-oidc). This is for local development and CI only -- never expose this relay to untrusted networks.');
  if (ingressOrigin && ingressAllowGlobalToken) console.log('WARNING: --ingress-allow-global-token enables the legacy global reply token on the ingress.');
  console.log(`Sigil relay listening on http://127.0.0.1:${address.port}`);
  console.log(`Sigil stream (push notify) on ws://127.0.0.1:${streamAddress.port}/v1/stream`);
  if (ingressAddress) {
    console.log(`Reply ingress origin: ${ingressOrigin}`);
    console.log(`Reply ingress listener: 127.0.0.1:${ingressAddress.port}`);
    if (ingressAccess) console.log(`Reply ingress accepts Cloudflare Access service tokens alone for ${ingressAccess.bots.size} bot(s): ${[...ingressAccess.bots.values()].join(', ')}`);
  }
  if (publicAddress) {
    console.log(`Public origin: ${publicOrigin}`);
    console.log(`Cookie-only listener: 127.0.0.1:${publicAddress.port}`);
    console.log(`Sign-in providers: ${Object.keys(publicStack?.providers ?? {}).join(', ')}`);
    console.log('Proxy table (dedicated hostname required):');
    console.log(`  /v1/*        -> 127.0.0.1:${publicAddress.port}   (includes the /v1/stream upgrade)`);
    console.log('  everything else -> sigil-rooms-web --auth-mode cookie');
    console.log('Set-Cookie, Origin, and Host must pass through unchanged.');
    console.log(trustedProxy
      ? 'Visitor addresses: read from CF-Connecting-IP, so each visitor has their own limits.'
      : 'Visitor addresses: not known, so all visitors share one sign-in limit (see --trusted-proxy).');
    if (enableMockOAuth) console.log('WARNING: mock OAuth is enabled (--enable-mock-oauth). This is for CI only -- never expose this relay to untrusted networks.');
  }
  console.log(`Registered endpoints: ${[...registry.keys()].join(', ')}`);
  console.log(databaseUrl ? 'Connecting to PostgreSQL... Ctrl+C to stop.' : 'In-memory only -- state is lost when this process exits. Ctrl+C to stop.');
  await new Promise((resolve) => {
    const shutdown = async () => {
      registryRefresh.close();
      eventLoopMonitor.stop();
      approvalExpirySweep.stop();
      attachmentReaper.stop();
      quotaUsageSweep.stop();
      boardNotifyWorker?.stop();
      // First: upgraded sockets keep an http server's close() waiting. Stop
      // listening before dropping clients, so a quick reconnect cannot get in.
      const streamClosing = new Promise((done) => streamHttpServer.close(() => done()));
      await stream.close();
      streamHttpServer.closeAllConnections();
      await streamClosing;
      agentmailDeployment?.close();
      await adminListener?.close();
      if (p2pHost) await p2pHost.stop();
      await new Promise((done) => server.close(() => done()));
      if (publicServer) { const closing = new Promise((done) => publicServer.close(() => done())); publicServer.closeAllConnections?.(); await closing; await publicStack.refusals.close(); }
      if (ingressListener) await new Promise((done) => ingressListener.server.close(() => done()));
      if (pool) await pool.end();
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

const RELAY_WELL_KNOWN_USAGE =
  'usage: sigil relay well-known generate --identity path --domain domain --endpoint url [--ws-endpoint url] [--sign [--ttl seconds]] [--output path]';

async function cmdRelayWellKnown(argv) {
  if (argv[0] !== 'generate') throw new Error(RELAY_WELL_KNOWN_USAGE);
  const args = parseArgs({
    args: argv.slice(1),
    options: {
      identity: { type: 'string' },
      domain: { type: 'string' },
      endpoint: { type: 'string' },
      'ws-endpoint': { type: 'string' },
      sign: { type: 'boolean' },
      ttl: { type: 'string' },
      output: { type: 'string' },
    },
  });
  const identityPath = opt(args, ['identity']);
  const domain = opt(args, ['domain']);
  const endpoint = opt(args, ['endpoint']);
  const wsEndpoint = opt(args, ['ws-endpoint']);
  const outputPath = opt(args, ['output']);
  if (!identityPath || !domain || !endpoint) throw new Error(RELAY_WELL_KNOWN_USAGE);
  // A signed document expires (issued_at + ttl) and every consumer enforces
  // expires_at, so a static file generated once would break discovery for all
  // peers after the TTL. Signing is opt-in until the relay serves and re-signs
  // the document itself; the default stays the unsigned, non-expiring shape.
  const sign = Boolean(args.values.sign);
  const ttlRaw = opt(args, ['ttl']);
  if (ttlRaw !== undefined && !sign) throw new Error('sigil relay well-known generate: --ttl requires --sign');
  if (ttlRaw !== undefined && !/^[1-9]\d*$/.test(ttlRaw)) throw new Error('sigil relay well-known generate: --ttl must be a positive whole number of seconds');
  const ttlSeconds = ttlRaw === undefined ? undefined : Number(ttlRaw);

  await requireValidPeerDomain(domain); // throws INVALID_DOMAIN_SYNTAX / INVALID_PORT before anything else

  const identity = loadIdentity(identityPath);
  const { buildPeerDocument } = await import('../relay/v1/well-known-document.mjs');
  const { validatePeerDocument } = await import('../relay/v1/peer-discovery.mjs');
  const { isLocalDomain } = await import('../relay/v1/federated-id.mjs');

  const doc = buildPeerDocument({ identity, domain, endpoint, wsEndpoint, sign, ...(ttlSeconds !== undefined ? { ttlSeconds } : {}) });
  if (doc.expires_at) {
    console.error(`signed document expires at ${doc.expires_at}; peers reject it after that, so regenerate and republish before then`);
  }

  // Non-blocking consistency warnings -- the consumer's validatePeerDocument
  // checks none of these cross-field relationships, so a document that routes
  // trust to a host other than the one it is published under would otherwise
  // pass silently.
  const hostOf = (url) => {
    try { return new URL(url).host; } catch { return null; }
  };
  const endpointHost = hostOf(endpoint);
  if (endpointHost && endpointHost !== domain) {
    console.error(`WARNING: --endpoint host "${endpointHost}" does not match --domain "${domain}"`);
  }
  const wsHost = wsEndpoint ? hostOf(wsEndpoint) : null;
  if (wsHost && wsHost !== domain) {
    console.error(`WARNING: --ws-endpoint host "${wsHost}" does not match --domain "${domain}"`);
  }
  if (identity.endpoint_id && !isLocalDomain(identity.endpoint_id, domain)) {
    console.error(`WARNING: identity endpoint "${identity.endpoint_id}" does not belong to domain "${domain}"`);
  }

  // Refuse to emit a document this repo's own discovery consumer would reject.
  validatePeerDocument(doc, { expectedDomain: domain });

  const serialized = JSON.stringify(doc, null, 2) + '\n';
  if (!outputPath) {
    process.stdout.write(serialized);
    return;
  }

  writeFileAtomicSync(outputPath, serialized);
  console.error(`wrote ${outputPath} -- verify with: sigil peer validate-document ${outputPath}`);
}

async function cmdSend(argv) {
  const args = parseArgs({ args: argv, options: { identity: { type: 'string' }, 'relay-url': { type: 'string' }, 'stream-url': { type: 'string' }, 'wait-for-receipt': { type: 'boolean' }, to: { type: 'string' }, 'to-owner': { type: 'string' }, message: { type: 'string' }, conversation: { type: 'string' }, config: { type: 'string' } } });
  const config = loadConfigFile(opt(args, ['config']) ?? DEFAULT_CLI_CONFIG);
  const resolved = resolveConfig({ flags: { relayUrl: opt(args, ['relay-url']), streamUrl: opt(args, ['stream-url']), identity: opt(args, ['identity']) }, config });
  if (!resolved.identityPath) throw new Error('usage: sigil send --identity path --relay-url url --to endpoint_id --to-owner owner_id --message "text" (or set SIGIL_IDENTITY / default_identity in .sigil/config.json)');
  const identity = loadIdentity(resolved.identityPath);
  const relayUrl = resolved.relayUrl;
  const to = opt(args, ['to']);
  const toOwner = opt(args, ['to-owner']);
  const message = opt(args, ['message']);
  if (!relayUrl || !to || !toOwner || !message) throw new Error('usage: sigil send --identity path --relay-url url --to endpoint_id --to-owner owner_id --message "text"');
  const keys = identityKeys(identity);
  const outbox = new LocalOutbox({ privateKey: keys.privateKey, endpoint: { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id, key_id: identity.key_id, kind: identity.kind } });
  const now = new Date();
  const conversationId = opt(args, ['conversation']) ?? `conv_${crypto.randomUUID()}`;
  const unsigned = {
    protocol: 'sigil/1', message_id: `msg_${crypto.randomUUID()}`, conversation_id: conversationId,
    message_type: 'chat.message', sender: { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id, kind: identity.kind },
    recipient: { owner_id: toOwner, endpoint_id: to },
    body: { text: message }, context_refs: [], capabilities: [], correlation_id: null,
    idempotency_key: `send_${crypto.randomUUID()}`,
    created_at: now.toISOString(), expires_at: new Date(now.getTime() + 24 * 3600_000).toISOString(),
    signature: { algorithm: 'Ed25519', key_id: identity.key_id, value: '' }
  };
  const queued = outbox.queue(unsigned);
  const relay = new RelayClient({ baseUrl: relayUrl, token: identity.relay_token });
  const waitForReceipt = args.values['wait-for-receipt'];
  const streamUrl = waitForReceipt
    ? (resolved.streamUrl ?? deriveStreamUrl(relayUrl))
    : null;
  await sendWithOptionalReceiptWait({
    relay, envelope: queued.envelope, waitForReceipt, streamUrl, token: identity.relay_token,
    print: (line) => console.log(line),
  });
}

async function cmdResend(argv) {
  const args = parseArgs({ args: argv, options: { identity: { type: 'string' }, 'relay-url': { type: 'string' }, conversation: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, sender: { type: 'string' }, config: { type: 'string' } } });
  const config = loadConfigFile(opt(args, ['config']) ?? DEFAULT_CLI_CONFIG);
  const resolved = resolveConfig({ flags: { relayUrl: opt(args, ['relay-url']), identity: opt(args, ['identity']) }, config });
  const conversation = opt(args, ['conversation']);
  const sender = opt(args, ['sender']);
  const begin = Number(opt(args, ['from']));
  const end = Number(opt(args, ['to']));
  if (!resolved.identityPath || !resolved.relayUrl || !conversation || !sender || !Number.isSafeInteger(begin) || begin < 1 || !Number.isSafeInteger(end) || end < 0 || (end !== 0 && end < begin)) {
    throw new Error('usage: sigil resend --identity path --relay-url url --conversation C --from N --to M --sender ep_X');
  }
  const identity = loadIdentity(resolved.identityPath);
  const outbox = new LocalOutbox({ privateKey: identityKeys(identity).privateKey, endpoint: { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id, key_id: identity.key_id, kind: identity.kind } });
  const now = new Date();
  const queued = outbox.queue({
    protocol: 'sigil/1', message_id: `msg_${crypto.randomUUID()}`, conversation_id: conversation, message_type: 'session.resend_request',
    sender: { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id, kind: identity.kind }, recipient: { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id, kind: identity.kind },
    body: { target_sender_endpoint_id: sender, conversation_id: conversation, begin_seq: begin, end_seq: end }, context_refs: [], capabilities: [], correlation_id: null,
    idempotency_key: `resend_${crypto.randomUUID()}`, created_at: now.toISOString(), expires_at: new Date(now.getTime() + 24 * 3600_000).toISOString(), signature: { algorithm: 'Ed25519', key_id: identity.key_id, value: '' },
  });
  const result = await new RelayClient({ baseUrl: resolved.relayUrl, token: identity.relay_token }).sendEnvelope(queued.envelope);
  console.log(JSON.stringify(result));
}

async function cmdInbox(argv) {
  const args = parseArgs({ args: argv, options: { identity: { type: 'string' }, 'relay-url': { type: 'string' }, 'stream-url': { type: 'string' }, watch: { type: 'boolean' }, wait: { type: 'boolean' }, loop: { type: 'boolean' }, gaps: { type: 'boolean' }, local: { type: 'boolean' }, ledger: { type: 'string' }, interval: { type: 'string' }, timeout: { type: 'string' }, config: { type: 'string' }, json: { type: 'boolean' } } });
  const config = loadConfigFile(opt(args, ['config']) ?? DEFAULT_CLI_CONFIG);
  const resolved = resolveConfig({ flags: { relayUrl: opt(args, ['relay-url']), streamUrl: opt(args, ['stream-url']), identity: opt(args, ['identity']) }, config });
  if (!resolved.identityPath) throw new Error('usage: sigil inbox --identity path --relay-url url [--watch] (or set SIGIL_IDENTITY / default_identity in .sigil/config.json)');
  const identity = loadIdentity(resolved.identityPath);
  const ledgerPath = opt(args, ['ledger']) ?? path.join(path.dirname(resolved.identityPath), 'inbox.jsonl');

  if (Boolean(args.values.local)) {
    const records = await readInboxLedger(ledgerPath);
    if (Boolean(args.values.json)) {
      console.log(JSON.stringify(records, null, 2));
      return;
    }
    if (Boolean(args.values.gaps)) {
      const grouped = new Map();
      for (const record of records) { const envelope = record.envelope ?? record; const seq = envelope.stream_seq ?? envelope.streamSeq; if (Number.isSafeInteger(seq)) { const key = `${envelope.conversation_id}:${envelope.sender?.endpoint_id}`; const list = grouped.get(key) ?? []; list.push(seq); grouped.set(key, list); } }
      for (const [key, values] of grouped) { values.sort((a, b) => a - b); const gaps = []; for (let i = 1; i < values.length; i += 1) if (values[i] > values[i - 1] + 1) gaps.push(`${values[i - 1] + 1}-${values[i] - 1}`); console.log(`${key}: ${gaps.length ? gaps.join(', ') : '(no gaps)'}`); }
      return;
    }
    if (!records.length) {
      console.log('(local inbox empty)');
    } else {
      for (const record of records) {
        console.log(formatInboxItem(record));
      }
    }
    return;
  }

  const relayUrl = resolved.relayUrl;
  const relay = new RelayClient({ baseUrl: relayUrl, token: identity.relay_token });
  const watch = Boolean(args.values.watch);
  const wait = Boolean(args.values.wait);
  const loop = Boolean(args.values.loop);
  if (watch && wait) throw new Error('use either --watch or --wait, not both');
  if (loop && !wait) throw new Error('--loop requires --wait');
  const streamUrl = resolved.streamUrl ?? deriveStreamUrl(relayUrl);
  let since = '';
  const pollOnce = async () => {
    const page = await relay.reconcileInbox(since);
    for (const item of page.items) {
      if (ledgerPath) {
        await appendInboxLedger(ledgerPath, {
          received_at: new Date().toISOString(),
          delivery_id: item.delivery_id,
          envelope: item.envelope ?? item,
        });
      }
      await flushPrint(formatInboxItem(item));
      if (item.delivery_id) await relay.acknowledge(item.delivery_id);
    }
    since = page.nextSince ?? since;
    return page.items.length;
  };
  // Stream events and the fallback timer can arrive together; polling one at a
  // time keeps a delivery from being printed and acknowledged twice.
  let polling = Promise.resolve();
  const poll = () => {
    const run = polling.then(pollOnce);
    polling = run.catch(() => {});
    return run;
  };
  if (wait) {
    const timeoutMs = Number(opt(args, ['timeout']) ?? 300_000);
    let retryDelayMs = 250;
    do {
      try {
        await waitForOneInboxMessage({ relay, identity, streamUrl, timeoutMs, print: flushPrint, ledgerPath });
        retryDelayMs = 250;
      } catch (error) {
        if (!loop || !isRetryableInboxWaitExitCode(error.exitCode)) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
      }
    } while (loop);
    return;
  }
  if (!watch) {
    const count = await poll();
    if (!count) console.log('(inbox empty)');
    return;
  }
  console.log(`Watching inbox for ${identity.endpoint_id} via ${streamUrl}. Ctrl+C to stop.`);
  let socket; let reconnectDelay = 250; let reconnectTimer;
  const scheduleReconnect = () => { if (reconnectTimer) return; reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, reconnectDelay); reconnectDelay = Math.min(reconnectDelay * 2, 30_000); };
  const connect = () => {
    socket = new WebSocket(streamUrl, { headers: { authorization: `Bearer ${identity.relay_token}` } });
    socket.once('open', () => { reconnectDelay = 250; });
    socket.on('message', async (raw) => { try { const event = JSON.parse(raw); if (event.type === 'delivered') await poll(); } catch (error) { console.error(`sigil: stream message failed: ${error.message}`); } });
    socket.once('error', () => { try { socket.close(); } catch {} });
    socket.once('close', scheduleReconnect);
  };
  setInterval(() => { poll().catch((error) => console.error(`sigil: fallback inbox poll failed: ${error.message}`)); }, 30_000);
  connect();
  await new Promise(() => {});
}

// Shared by every command that needs a durable (Postgres-backed) repository:
// resolve --database-url/SIGIL_DATABASE_URL, optionally migrate, open a pool,
// run fn(repository), always close the pool. `requireDatabaseUrl` is the
// command-specific error message so each caller keeps its own wording.
async function withRepository(args, requireDatabaseUrl, fn, { migrate = false } = {}) {
  const databaseUrl = opt(args, ['database-url']) ?? process.env.SIGIL_DATABASE_URL;
  const notifyConfigPath = opt(args, ['notify-config']);
  const notifyConfig = notifyConfigPath ? loadBoardNotifyConfigFile(notifyConfigPath, process.env) : null;
  if (!databaseUrl) throw new Error(requireDatabaseUrl);
  if (migrate) {
    const { applyMigrations } = await import('../scripts/apply-migrations.mjs');
    await applyMigrations(databaseUrl);
  }
  const { PostgresRepository } = await import('../relay/v1/postgres-repository.mjs');
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    return await fn(new PostgresRepository({ pool }));
  } finally {
    await pool.end();
  }
}

async function cmdOidcIssuerAdd(argv) {
  const args = parseArgs({ args: argv, options: { 'client-id': { type: 'string' }, label: { type: 'string' }, assurance: { type: 'string' }, 'database-url': { type: 'string' } }, allowPositionals: true });
  const issuer = args.positionals[0];
  const clientId = opt(args, ['client-id']);
  if (!issuer || !clientId) throw new Error('usage: sigil oidc-issuer add <issuer> --client-id <id> [--label text] [--assurance level] [--database-url url]');
  await withRepository(args, 'sigil oidc-issuer add requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable allow-list to provision', async (repository) => {
    await repository.upsertOidcIssuerAllowlist({ issuer, clientId, displayLabel: opt(args, ['label']) ?? issuer, assuranceLevel: opt(args, ['assurance']) ?? 'standard' });
    console.log(`Added ${issuer} (client_id ${clientId}) to the OIDC issuer allow-list. Restart the relay to pick it up.`);
  }, { migrate: true });
}

async function cmdOidcIssuerList(argv) {
  const args = parseArgs({ args: argv, options: { 'database-url': { type: 'string' } } });
  await withRepository(args, 'sigil oidc-issuer list requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable allow-list to list', async (repository) => {
    const entries = await repository.listOidcIssuerAllowlist({ includeDisabled: true });
    for (const entry of entries) console.log(`${entry.issuer}\t${entry.clientId ?? ''}\t${entry.enabled}\t${entry.assuranceLevel}`);
  });
}

async function cmdOidcIssuerRemove(argv) {
  const args = parseArgs({ args: argv, options: { 'database-url': { type: 'string' } }, allowPositionals: true });
  const issuer = args.positionals[0];
  if (!issuer) throw new Error('usage: sigil oidc-issuer remove <issuer> [--database-url url]');
  await withRepository(args, 'sigil oidc-issuer remove requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable allow-list to modify', async (repository) => {
    await repository.disableOidcIssuerAllowlist(issuer);
    console.log(`Disabled ${issuer} in the OIDC issuer allow-list. Restart the relay, or wait for the next poll, to pick it up.`);
  });
}

// Validates `domain` via federated-id's parseDomain() before any peer
// subcommand touches the repository or network, folding the thrown error's
// `.code` (e.g. INVALID_DOMAIN_SYNTAX) into the message so it's visible on
// stderr -- scoped to this task's `peer` commands only, not a change to how
// errors are reported anywhere else in the CLI.
async function requireValidPeerDomain(domain) {
  const { parseDomain } = await import('../relay/v1/federated-id.mjs');
  try {
    parseDomain(domain);
  } catch (error) {
    throw new Error(`${error.message} (${error.code})`);
  }
}

async function cmdPeerValidateDocument(argv) {
  const args = parseArgs({ args: argv, options: { domain: { type: 'string' }, 'require-signed': { type: 'boolean' } }, allowPositionals: true });
  const filePath = args.positionals[0];
  if (!filePath) throw new Error('usage: sigil peer validate-document <path> [--domain <domain>] [--require-signed]');
  const expectedDomain = opt(args, ['domain']);
  if (expectedDomain !== undefined) await requireValidPeerDomain(expectedDomain); // keeps "every sigil peer subcommand validates domain input" true with no exception (/plan-ceo-review outside-voice finding OV2)
  const { validatePeerDocument } = await import('../relay/v1/peer-discovery.mjs');
  let raw;
  try {
    raw = await (await import('node:fs/promises')).readFile(filePath, 'utf8');
  } catch (error) {
    console.error(`sigil peer validate-document: cannot read "${filePath}": ${error.code ?? error.message}`);
    process.exitCode = 1;
    return;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    console.error(`sigil peer validate-document: "${filePath}" is not valid JSON`);
    process.exitCode = 1;
    return;
  }
  try {
    const record = validatePeerDocument(data, { expectedDomain, requireSigned: Boolean(args.values['require-signed']) });
    console.log(`Valid .well-known/sigil document for "${record.domain}".`);
    console.log(JSON.stringify(record, null, 2));
  } catch (error) {
    console.error(`sigil peer validate-document: ${error.code} — ${error.message}`);
    process.exitCode = 1;
  }
}

// Pure formatting on an already-stored field -- no schema change. Surfaces
// staleness for an operator, since this plan deliberately has no background
// poller (see Global Constraints) to do it automatically.
export function freshness(lastResolvedAt, now = new Date()) {
  if (!lastResolvedAt) return 'never resolved';
  const days = Math.floor((now - new Date(lastResolvedAt)) / 86400000);
  return days <= 0 ? 'resolved today' : `resolved ${days}d ago`;
}

async function cmdPeerResolveAll(args) {
  await withRepository(args, 'sigil peer resolve --all requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable peer directory', async (repository) => {
    const { resolvePeer } = await import('../relay/v1/peer-discovery.mjs');
    const peers = (await repository.listPeers()).filter((p) => p.trustMode === 'tofu');
    let anyFailed = false;
    for (const peer of peers) {
      try {
        await resolvePeer(peer.domain, repository);
        console.log(`${peer.domain}\tOK`);
      } catch (error) {
        anyFailed = true;
        const suffix = error.code === 'PEER_KEY_MISMATCH' ? ` — run "sigil peer rotate ${peer.domain} --confirm"` : ` (${error.message})`;
        console.log(`${peer.domain}\t${error.code ?? 'ERROR'}${suffix}`);
      }
    }
    if (anyFailed) process.exitCode = 1;
  }, { migrate: true });
}

async function cmdPeerResolve(argv) {
  const args = parseArgs({ args: argv, options: { 'database-url': { type: 'string' }, all: { type: 'boolean' } }, allowPositionals: true });
  if (args.values.all) return cmdPeerResolveAll(args);
  const domain = args.positionals[0];
  if (!domain) throw new Error('usage: sigil peer resolve <domain> [--database-url url]');
  await requireValidPeerDomain(domain);
  try {
    await withRepository(args, 'sigil peer resolve requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable peer directory', async (repository) => {
      const { resolvePeer } = await import('../relay/v1/peer-discovery.mjs');
      const record = await resolvePeer(domain, repository);
      console.log(JSON.stringify(record, null, 2));
    }, { migrate: true });
  } catch (error) {
    if (error.code === 'PEER_KEY_MISMATCH') {
      console.error(`sigil peer resolve: peer "${domain}" changed`);
      if (error.keysChanged) {
        console.error(`  pinned keys:  ${error.pinnedKeys.map((k) => `${k.kid}=${k.publicKey}`).join(', ')}`);
        console.error(`  fetched keys: ${error.fetchedKeys.map((k) => `${k.kid}=${k.publicKey}`).join(', ')}`);
      }
      if (error.endpointChanged) {
        console.error(`  pinned relay:  ${error.pinnedRelayUrl} (ws: ${error.pinnedWsUrl ?? 'none'})`);
        console.error(`  fetched relay: ${error.fetchedRelayUrl} (ws: ${error.fetchedWsUrl ?? 'none'})`);
      }
      console.error(`  Run "sigil peer rotate ${domain} --confirm" to accept the change.`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

async function cmdPeerAdd(argv) {
  const args = parseArgs({ args: argv, options: { 'relay-url': { type: 'string' }, 'ws-url': { type: 'string' }, 'public-key': { type: 'string' }, kid: { type: 'string' }, confirm: { type: 'boolean' }, 'database-url': { type: 'string' } }, allowPositionals: true });
  const domain = args.positionals[0];
  const relayUrl = opt(args, ['relay-url']);
  const publicKey = opt(args, ['public-key']);
  const kid = opt(args, ['kid']);
  if (!domain || !relayUrl || !publicKey || !kid) throw new Error('usage: sigil peer add <domain> --relay-url <url> --public-key <key> --kid <id> [--ws-url <url>] [--database-url url]');
  await requireValidPeerDomain(domain); // throws INVALID_DOMAIN_SYNTAX / INVALID_PORT before anything else runs
  const { isValidEndpointUrl, isValidWsEndpointUrl, isValidKeyEntry } = await import('../relay/v1/peer-discovery.mjs');
  if (!isValidEndpointUrl(relayUrl)) throw new Error(`sigil peer add: --relay-url "${relayUrl}" is not a valid https:// URL (http:// only allowed outside NODE_ENV=production)`);
  const wsUrl = opt(args, ['ws-url']) ?? null;
  if (wsUrl !== null && !isValidWsEndpointUrl(wsUrl)) throw new Error(`sigil peer add: --ws-url "${wsUrl}" is not a valid wss:// URL`);
  if (!isValidKeyEntry({ kid, alg: 'Ed25519', publicKey })) throw new Error('sigil peer add: --kid/--public-key must be non-empty');
  await withRepository(args, 'sigil peer add requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable peer directory', async (repository) => {
    const existing = await repository.getPeerByDomain(domain);
    if (existing && !args.values.confirm) {
      throw new Error(`sigil peer add: "${domain}" is already pinned (trustMode=${existing.trustMode}) -- pass --confirm to overwrite`);
    }
    // Overwriting a prior pin can swap the key material under a reused kid --
    // record what was there before so that swap is visible in the audit trail.
    const payload = existing
      ? { relayUrl, kid, previousRelayUrl: existing.relayUrl, previousWsUrl: existing.wsUrl, previousKeys: existing.keys, previousTrustMode: existing.trustMode }
      : { relayUrl, kid };
    if (repository.upsertPeerWithAudit) {
      await repository.upsertPeerWithAudit({ domain, relayUrl, wsUrl, keys: [{ kid, alg: 'Ed25519', publicKey }], trustMode: 'static', eventType: 'peer.static_pinned', payload });
    } else {
      await repository.upsertPeer({ domain, relayUrl, wsUrl, keys: [{ kid, alg: 'Ed25519', publicKey }], trustMode: 'static' });
      await repository.recordAuditEvent({ eventType: 'peer.static_pinned', subjectId: domain, objectType: 'peer_relay', objectId: domain, outcome: 'accepted', payload });
    }
    console.log(`Statically pinned ${domain} -> ${relayUrl} (kid ${kid}).`);
  }, { migrate: true });
}

async function cmdPeerList(argv) {
  const args = parseArgs({ args: argv, options: { 'database-url': { type: 'string' }, json: { type: 'boolean' } } });
  await withRepository(args, 'sigil peer list requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable peer directory', async (repository) => {
    const peers = await repository.listPeers();
    if (opt(args, ['json'])) {
      console.log(JSON.stringify(peers, null, 2));
      return;
    }
    for (const peer of peers) console.log(`${peer.domain}\t${peer.relayUrl}\t${peer.trustMode}\t${peer.keys.map((k) => k.kid).join(',')}\t(${freshness(peer.lastResolvedAt)})`);
  });
}

async function cmdPeerGet(argv) {
  const args = parseArgs({ args: argv, options: { 'database-url': { type: 'string' } }, allowPositionals: true });
  const domain = args.positionals[0];
  if (!domain) throw new Error('usage: sigil peer get <domain> [--database-url url]');
  await requireValidPeerDomain(domain);
  await withRepository(args, 'sigil peer get requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable peer directory', async (repository) => {
    const peer = await repository.getPeerByDomain(domain);
    console.log(peer ? `${JSON.stringify(peer, null, 2)}\n(${freshness(peer.lastResolvedAt)})` : `No peer pinned for "${domain}".`);
  });
}

async function cmdPeerRemove(argv) {
  const args = parseArgs({ args: argv, options: { 'database-url': { type: 'string' } }, allowPositionals: true });
  const domain = args.positionals[0];
  if (!domain) throw new Error('usage: sigil peer remove <domain> [--database-url url]');
  await requireValidPeerDomain(domain);
  await withRepository(args, 'sigil peer remove requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable peer directory', async (repository) => {
    const removed = repository.removePeerWithAudit
      ? await repository.removePeerWithAudit(domain)
      : await (async () => {
          const result = await repository.removePeer(domain);
          if (result) await repository.recordAuditEvent({ eventType: 'peer.removed', subjectId: domain, objectType: 'peer_relay', objectId: domain, outcome: 'accepted', payload: {} });
          return result;
        })();
    if (removed) {
      console.log(`Removed peer pin for "${domain}".`);
    } else {
      console.log(`No peer pinned for "${domain}".`);
    }
  });
}

async function cmdPeerRotate(argv) {
  const args = parseArgs({ args: argv, options: { confirm: { type: 'boolean' }, 'database-url': { type: 'string' } }, allowPositionals: true });
  const domain = args.positionals[0];
  if (!domain) throw new Error('usage: sigil peer rotate <domain> --confirm [--database-url url]');
  if (!args.values.confirm) throw new Error('sigil peer rotate requires --confirm -- this force-overwrites a pinned peer key without the usual TOFU mismatch check');
  await requireValidPeerDomain(domain);
  await withRepository(args, 'sigil peer rotate requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable peer directory', async (repository) => {
    const { rotatePeer } = await import('../relay/v1/peer-discovery.mjs');
    const existing = await repository.getPeerByDomain(domain);
    if (existing?.trustMode === 'static') {
      console.error(`sigil peer rotate: WARNING - "${domain}" was statically pinned; this downgrades it to tofu trust.`);
    }
    const record = await rotatePeer(domain, repository);
    console.log(JSON.stringify(record, null, 2));
  }, { migrate: true });
}

export function printDoctorReport(result) {
  const printCheck = (label, check) => {
    if (!check) return console.log(`${label}: skipped`);
    const ok = check.pass ?? check.ok;
    console.log(`${label}: ${ok ? 'PASS' : 'FAIL'}`);
    if (check.issues) {
      for (const issue of check.issues) {
        const severity = issue.severity ? `[${issue.severity}] ` : '';
        const loc = issue.file || issue.path ? ` (${issue.file || issue.path})` : '';
        console.log(`  ${severity}${issue.code}${loc}: ${issue.message}`);
      }
    }
    if (check.keyId) console.log(`  key_id: ${check.keyId}`);
    if (typeof check.latencyMs === 'number') console.log(`  latency: ${check.latencyMs}ms`);
    if (check.error && (!check.issues || check.issues.length === 0)) console.log(`  error: ${check.error}`);
  };
  printCheck('JCS conformance', result.checks.jcs);
  printCheck('Dependency audit', result.checks.dep);
  printCheck('Keypair', result.checks.keypair);
  printCheck('Relay connectivity', result.checks.relay);
  printCheck('Service config', result.checks.serviceConfig);
  if (result.checks.peers) {
    printCheck('Pinned peers', result.checks.peers);
    for (const peer of result.checks.peers.results ?? []) {
      const status = peer.ok ? 'PASS' : 'FAIL';
      const detail = peer.ok
        ? (typeof peer.latencyMs === 'number' ? ` (${peer.latencyMs}ms)` : '')
        : ` (${peer.error ?? 'unreachable'})`;
      console.log(`  ${peer.domain} (${peer.relayUrl}): ${status}${detail}`);
    }
  }
  console.log(result.pass ? 'sigil doctor: PASS' : 'sigil doctor: FAIL');
}

export async function cmdDoctor(argv) {
  const args = parseArgs({
    args: argv,
    options: {
      identity: { type: 'string' },
      'relay-url': { type: 'string' },
      config: { type: 'string' },
      'service-config': { type: 'string' },
      peers: { type: 'boolean' },
      'database-url': { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const config = loadConfigFile(opt(args, ['config']) ?? DEFAULT_CLI_CONFIG);
  const resolved = resolveConfig({ flags: { identity: opt(args, ['identity']) }, config });
  const { runDoctor } = await import('./doctor.mjs');
  const doctorOptions = {
    identityPath: resolved.identityPath ?? undefined,
    relayUrl: opt(args, ['relay-url']),
    serviceConfigPath: opt(args, ['service-config']),
  };
  const result = opt(args, ['peers'])
    ? await withRepository(
        args,
        'sigil doctor --peers requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable peer directory',
        (repository) => runDoctor({ ...doctorOptions, checkPeers: true, listPeersFn: () => repository.listPeers() }),
      )
    : await runDoctor(doctorOptions);
  if (opt(args, ['json'])) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printDoctorReport(result);
  }
  if (!result.pass) process.exitCode = 1;
}

async function cmdSignContract(argv) {
  const args = parseArgs({ args: argv, options: { contract: { type: 'string' }, identity: { type: 'string' }, output: { type: 'string' } } });
  const contractPath = opt(args, ['contract']);
  const identityPath = opt(args, ['identity']);
  if (!contractPath || !identityPath) throw new Error('usage: sigil sign-contract --contract path --identity path [--output path]');
  const identity = loadIdentity(identityPath);
  const signed = signContract(JSON.parse(fs.readFileSync(contractPath, 'utf8')), { privateKey: identityKeys(identity).privateKey, keyId: identity.key_id });
  const outputPath = opt(args, ['output']) ?? contractPath;
  fs.writeFileSync(outputPath, JSON.stringify(signed, null, 2) + '\n');
  console.log(JSON.stringify({ signed: true, contract: outputPath }));
}

async function cmdVerifyContract(argv) {
  const args = parseArgs({ args: argv, options: { contract: { type: 'string' }, registry: { type: 'string' } } });
  const contractPath = opt(args, ['contract']);
  const registryPath = opt(args, ['registry']);
  if (!contractPath || !registryPath) throw new Error('usage: sigil verify-contract --contract path --registry path');
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  const registry = loadRegistryFile(registryPath);
  const entry = registry.endpoints.find((candidate) => candidate.key_id === contract?.signature?.key_id);
  if (!entry) {
    console.log(JSON.stringify({ valid: false, reason: 'SIGNING_KEY_NOT_REGISTERED' }));
    process.exitCode = 1;
    return;
  }
  if (entry.status === 'revoked') {
    console.log(JSON.stringify({ valid: false, reason: 'KEY_REVOKED', key_id: entry.key_id }));
    process.exitCode = 1;
    return;
  }
  const valid = verifyContract(contract, { publicKey: crypto.createPublicKey(entry.public_key_pem) });
  console.log(JSON.stringify(valid ? { valid: true, key_id: contract.signature.key_id } : { valid: false, reason: 'SIGNATURE_INVALID' }));
  if (!valid) process.exitCode = 1;
}
const AGENT_RUN_USAGE = 'usage: sigil agent run --identity path --relay-url url [--worker path] [--room-bridge claude|codex|copilot|router|floor-warden|email] [--room-sessions path] [--agent-command cmd] [--agent-cwd dir] [--router-model m] [--router-ollama-url u] [--router-timeout-ms n] [--router-context-messages n] [--router-sole-agent-fallback on|off] [--floor-warden-url-env N --floor-warden-key-env N [--floor-warden-key-header name] --floor-warden-reply-url url [--floor-warden-bot-id id] [--reply-timeout-ms n] [--floor-warden-post-timeout-ms n] [--floor-warden-retry-backoff-ms n,n,...]] [--email-provider agentmail|resend --email-api-key-env N --email-from-env N --email-to-env N --email-reply-url url [--email-bot-id id] [--email-wake-on mention,assignee,router] [--reply-timeout-ms n] [--email-post-timeout-ms n]] [--stream-url url] [--poll-interval-ms n] [--safety-poll-ms n]';

function positiveIntFlag(args, flag, fallback) {
  const raw = opt(args, [flag]);
  if (raw == null) return fallback;
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`--${flag} must be a positive integer`);
  return Number(raw);
}

// `sigil bot add` writes bot_id into the receive-only identity; the flag is
// the fallback for an identity file that lacks it.
function resolveBotId(args, identity, flag, title) {
  const identityBotId = typeof identity.bot_id === 'string' && identity.bot_id ? identity.bot_id : null;
  const flagBotId = opt(args, [flag]) || null;
  if (identityBotId && flagBotId && identityBotId !== flagBotId) throw new Error(`--${flag} does not match the bot_id in the identity file`);
  const botId = identityBotId ?? flagBotId;
  if (!botId) throw new Error(`${title} bot id missing: the identity file has no bot_id (re-create it with sigil bot add) and --${flag} was not given`);
  return botId;
}

const roomSessionsPath = (args, identity) => opt(args, ['room-sessions']) ?? path.join('.sigil', `room-sessions-${identity.endpoint_id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);

// `--room-bridge floor-warden` (spec "CLI", "Secrets and token storage"). The
// webhook URL and sender key come from environment variables named by flags,
// never argv. Errors name the missing flag or variable and never print a value.
// The returned logger scrubs the URL, its path, the key, and the relay token
// from every line the daemon or the bridge writes; the origin may appear.
async function buildFloorWardenRoomBridge({ args, identity, relayUrl }) {
  const urlEnv = opt(args, ['floor-warden-url-env']);
  const keyEnv = opt(args, ['floor-warden-key-env']);
  const replyUrl = opt(args, ['floor-warden-reply-url']);
  if (!urlEnv) throw new Error('--room-bridge floor-warden requires --floor-warden-url-env <ENV_VAR> naming the environment variable that holds the webhook URL');
  if (!keyEnv) throw new Error('--room-bridge floor-warden requires --floor-warden-key-env <ENV_VAR> naming the environment variable that holds the webhook sender key');
  if (!replyUrl) throw new Error('--room-bridge floor-warden requires --floor-warden-reply-url <public relay URL>');
  const webhookUrl = process.env[urlEnv];
  if (!webhookUrl) throw new Error(`environment variable ${urlEnv} (named by --floor-warden-url-env) is not set`);
  let parsedUrl = null;
  try { parsedUrl = new URL(webhookUrl); } catch { /* reported below without the value */ }
  if (!parsedUrl || (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:')) throw new Error(`environment variable ${urlEnv} (named by --floor-warden-url-env) is not an http(s) URL`);
  const key = process.env[keyEnv];
  if (!key) throw new Error(`environment variable ${keyEnv} (named by --floor-warden-key-env) is not set`);
  assertReplyUrl(replyUrl, 'floor-warden-reply-url');
  const botId = resolveBotId(args, identity, 'floor-warden-bot-id', 'Floor Warden');
  const replyTimeoutMs = positiveIntFlag(args, 'reply-timeout-ms', 15 * 60_000);
  const postTimeoutMs = positiveIntFlag(args, 'floor-warden-post-timeout-ms', 10_000);
  const backoffRaw = opt(args, ['floor-warden-retry-backoff-ms']);
  const retryBackoffMs = backoffRaw === undefined ? undefined : backoffRaw.split(',').map((part) => (part.trim() === '' ? NaN : Number(part)));
  if (retryBackoffMs && !retryBackoffMs.every((ms) => Number.isInteger(ms) && ms >= 0)) throw new Error('--floor-warden-retry-backoff-ms must be a comma-separated list of non-negative integers');

  const { createRedactingLogger, floorWardenSecrets } = await import('./redacting-logger.mjs');
  const secrets = floorWardenSecrets({ webhookUrl, key, relayToken: identity.relay_token });
  const { logger } = createRedactingLogger({ secrets });

  const { createFloorWardenBridge } = await import('../bridges/v1/floor-warden-bridge.mjs');
  const { createSessionStore } = await import('../bridges/v1/session-store.mjs');
  const sessionsPath = roomSessionsPath(args, identity);
  const bridge = createFloorWardenBridge({
    identity,
    bot: { bot_id: botId },
    relay: new RelayClient({ baseUrl: relayUrl, token: identity.relay_token }),
    sessions: createSessionStore(sessionsPath),
    webhook: { url: webhookUrl, key, keyHeader: opt(args, ['floor-warden-key-header']) },
    replyUrl,
    replyTimeoutMs,
    postTimeoutMs,
    retryBackoffMs,
    logger,
  });
  return { bridge, logger, banner: `floor-warden (bot ${botId}, webhook ${parsedUrl.origin}, sessions in ${sessionsPath})` };
}

// `--room-bridge email`: the same bridge with a wake email in place of the
// webhook. The API key and both addresses come from environment variables named
// by flags. Errors name the flag or variable and never print a value.
async function buildEmailRoomBridge({ args, identity, relayUrl }) {
  const fromEnv = (flag, what) => {
    const name = opt(args, [flag]);
    if (!name) throw new Error(`--room-bridge email requires --${flag} <ENV_VAR> naming the environment variable that holds the ${what}`);
    if (!process.env[name]) throw new Error(`environment variable ${name} (named by --${flag}) is not set`);
    return process.env[name];
  };
  const { createEmailTransport, EMAIL_PROVIDERS, WAKE_KINDS } = await import('../bridges/v1/email-transport.mjs');
  const provider = opt(args, ['email-provider']);
  if (!EMAIL_PROVIDERS.includes(provider)) throw new Error(`--room-bridge email requires --email-provider ${EMAIL_PROVIDERS.join('|')}`);
  const replyUrl = opt(args, ['email-reply-url']);
  if (!replyUrl) throw new Error('--room-bridge email requires --email-reply-url <public relay URL>');
  assertReplyUrl(replyUrl, 'email-reply-url', { allowLoopback: false });
  const botId = resolveBotId(args, identity, 'email-bot-id', 'Email bridge');
  const wakeOn = (opt(args, ['email-wake-on']) ?? WAKE_KINDS.join(',')).split(',').map((kind) => kind.trim());
  const replyTimeoutMs = positiveIntFlag(args, 'reply-timeout-ms', 60 * 60_000);
  const transport = createEmailTransport({
    provider,
    apiKey: fromEnv('email-api-key-env', 'email provider API key'),
    from: fromEnv('email-from-env', 'sender address'),
    to: fromEnv('email-to-env', 'recipient address'),
    wakeOn,
    postTimeoutMs: positiveIntFlag(args, 'email-post-timeout-ms', 10_000),
  });

  const { createRedactingLogger } = await import('./redacting-logger.mjs');
  const { logger } = createRedactingLogger({ secrets: [...transport.secrets, identity.relay_token] });
  const { createFloorWardenBridge } = await import('../bridges/v1/floor-warden-bridge.mjs');
  const { createSessionStore } = await import('../bridges/v1/session-store.mjs');
  const sessionsPath = roomSessionsPath(args, identity);
  const bridge = createFloorWardenBridge({
    identity,
    bot: { bot_id: botId },
    relay: new RelayClient({ baseUrl: relayUrl, token: identity.relay_token }),
    sessions: createSessionStore(sessionsPath),
    transport,
    replyUrl,
    replyTimeoutMs,
    logger,
  });
  return { bridge, logger, banner: `email (bot ${botId}, provider ${provider}, wakes on ${wakeOn.join(',')}, reply deadline ${replyTimeoutMs} ms, sessions in ${sessionsPath})` };
}

const WATCHED_BRIDGES = { 'floor-warden': buildFloorWardenRoomBridge, email: buildEmailRoomBridge };

// The relay serves its stream on the next port at /v1/stream (as `send --wait-for-receipt` assumes).
function defaultStreamUrl(relayUrl) {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.port = String(Number(url.port || (url.protocol === 'wss:' ? 443 : 80)) + 1);
  url.pathname = '/v1/stream';
  url.search = '';
  return url.toString();
}

export const AGENT_RUN_OPTIONS = { identity: { type: 'string' }, 'relay-url': { type: 'string' }, 'stream-url': { type: 'string' }, worker: { type: 'string' }, config: { type: 'string' }, 'room-bridge': { type: 'string' }, 'room-sessions': { type: 'string' }, 'agent-command': { type: 'string' }, 'agent-cwd': { type: 'string' }, 'router-model': { type: 'string' }, 'router-ollama-url': { type: 'string' }, 'router-timeout-ms': { type: 'string' }, 'router-context-messages': { type: 'string' }, 'router-sole-agent-fallback': { type: 'string' }, 'floor-warden-url-env': { type: 'string' }, 'floor-warden-key-env': { type: 'string' }, 'floor-warden-key-header': { type: 'string' }, 'floor-warden-reply-url': { type: 'string' }, 'floor-warden-bot-id': { type: 'string' }, 'reply-timeout-ms': { type: 'string' }, 'floor-warden-post-timeout-ms': { type: 'string' }, 'floor-warden-retry-backoff-ms': { type: 'string' }, 'email-provider': { type: 'string' }, 'email-api-key-env': { type: 'string' }, 'email-from-env': { type: 'string' }, 'email-to-env': { type: 'string' }, 'email-reply-url': { type: 'string' }, 'email-bot-id': { type: 'string' }, 'email-wake-on': { type: 'string' }, 'email-post-timeout-ms': { type: 'string' }, 'poll-interval-ms': { type: 'string' }, 'safety-poll-ms': { type: 'string' } };

async function cmdAgentRun(argv) {
  const args = parseArgs({ args: argv, options: AGENT_RUN_OPTIONS });
  const config = loadConfigFile(opt(args, ['config']) ?? DEFAULT_CLI_CONFIG);
  const resolved = resolveConfig({ flags: { relayUrl: opt(args, ['relay-url']), streamUrl: opt(args, ['stream-url']), identity: opt(args, ['identity']) }, config });
  if (!resolved.identityPath) throw new Error(AGENT_RUN_USAGE);
  const identity = loadIdentity(resolved.identityPath);
  const bridgeKind = opt(args, ['room-bridge']);
  let onRoomMessage = null;
  let onStart = null;
  let onStop = null;
  let daemonLogger = console;
  if (bridgeKind) {
    if (!isCliKind(bridgeKind) && bridgeKind !== 'router' && !Object.hasOwn(WATCHED_BRIDGES, bridgeKind)) throw new Error(`--room-bridge must be ${CLI_KINDS.join(', ')}, router, floor-warden, or email`);
    if (isCliKind(bridgeKind) && identity.receive_only === true) throw new Error(`--room-bridge ${bridgeKind} signs its replies and needs an identity with a private key; this identity is receive-only (made by sigil bot add)`);
    if (Object.hasOwn(WATCHED_BRIDGES, bridgeKind)) {
      const { bridge, logger, banner } = await WATCHED_BRIDGES[bridgeKind]({ args, identity, relayUrl: resolved.relayUrl });
      onRoomMessage = bridge.handle;
      onStart = () => bridge.recover();
      onStop = () => bridge.close();
      daemonLogger = logger;
      console.log(`Room bridge: ${banner}`);
    } else if (bridgeKind === 'router') {
      const { createRoomRouter, createOllamaClient } = await import('../bridges/v1/room-router.mjs');
      const model = opt(args, ['router-model']) ?? 'qwen2.5:7b';
      const fallbackFlag = opt(args, ['router-sole-agent-fallback']) ?? 'on';
      if (fallbackFlag !== 'on' && fallbackFlag !== 'off') throw new Error('--router-sole-agent-fallback must be on or off');
      const timeoutMs = positiveIntFlag(args, 'router-timeout-ms', 20000);
      const contextMessages = positiveIntFlag(args, 'router-context-messages', 12);
      const router = createRoomRouter({
        identity,
        relay: new RelayClient({ baseUrl: resolved.relayUrl, token: identity.relay_token }),
        ollama: createOllamaClient({ baseUrl: opt(args, ['router-ollama-url']) ?? 'http://127.0.0.1:11434' }),
        model,
        timeoutMs,
        contextMessages,
        soleAgentFallback: fallbackFlag === 'on',
      });
      onRoomMessage = router.handle;
      console.log(`Room bridge: router (model ${model}, sole-agent fallback ${fallbackFlag})`);
    } else {
    const { createRoomBridge } = await import('../bridges/v1/room-bridge.mjs');
    const { createSessionStore } = await import('../bridges/v1/session-store.mjs');
    const cliOptions = { command: opt(args, ['agent-command']) ?? bridgeKind, cwd: opt(args, ['agent-cwd']) ?? process.cwd() };
    const cli = createCli(bridgeKind, cliOptions);
    const sessionsPath = roomSessionsPath(args, identity);
    const bridge = createRoomBridge({
      identity,
      relay: new RelayClient({ baseUrl: resolved.relayUrl, token: identity.relay_token }),
      outbox: new LocalOutbox({ privateKey: identityKeys(identity).privateKey, endpoint: { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id, key_id: identity.key_id, kind: identity.kind } }),
      cli,
      sessions: createSessionStore(sessionsPath)
    });
    onRoomMessage = bridge.handle;
    console.log(`Room bridge: ${bridgeKind} (sessions in ${sessionsPath})`);
    }
  }
  const workerScript = opt(args, ['worker']) ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'claude-worker.mjs');
  const { createAgentDaemon } = await import('./agent-daemon.mjs');
  const daemon = createAgentDaemon({
    identity,
    relayUrl: resolved.relayUrl,
    // The stream drives the inbox; without one the daemon falls back to timer polls.
    streamUrl: resolved.streamUrl ?? defaultStreamUrl(resolved.relayUrl),
    pollIntervalMs: positiveIntFlag(args, 'poll-interval-ms', 15_000),
    safetyPollIntervalMs: positiveIntFlag(args, 'safety-poll-ms', 60_000),
    workerCommand: process.execPath,
    workerArgs: [workerScript],
    autoReply: true,
    logger: daemonLogger,
    onRoomMessage,
    onStart,
    onStop
  });
  console.log(`Sigil autonomous agent daemon running for ${identity.endpoint_id} (${identity.owner_id}).`);
  console.log(`Relay: ${resolved.relayUrl}`);
  console.log(`Worker: ${workerScript}`);
  console.log('Listening for inbound task envelopes. Press Ctrl+C to stop.');
  daemon.start();
  if (onStop) {
    // Stop disarms the bridge's reply deadlines and halt polls; recover() re-arms them on the next start.
    const shutdown = () => { daemon.stop(); process.exit(0); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }
  await new Promise(() => {});
}

// `sigil federation <outbox|invite|link>` -- dispatch on group. `outbox`
// inspects/re-queues queue-mode federation forward jobs; `invite` is the
// operator on-ramp for minting/redeeming cross-federation directory invite
// codes (Task 13); `link` (Task 14) manages the resulting
// federation_directory_links rows: list/show them and drive the issuer-side
// confirm/revoke transitions (redemption itself, and the redeemer's implicit
// confirmation, both happen in `invite redeem`/Task 13).
async function cmdFederation(argv) {
  const [group, action, ...rest] = argv;
  if (group === 'outbox') return cmdFederationOutbox(action, rest);
  if (group === 'invite') return cmdFederationInvite(action, rest);
  if (group === 'link') return cmdFederationLink(action, rest);
  throw new Error('usage: sigil federation <outbox|invite|link> ...');
}

// `sigil federation outbox list|show|retry` -- inspect and re-queue the
// queue-mode federation forward jobs in federation_outbox (Task 13 repo
// methods). Never prints an envelope body: `list` rows are already
// body-stripped by listFederationOutbox; `show` omits envelope/senderKey
// before printing.
async function cmdFederationOutbox(action, rest) {
  const actions = ['list', 'show', 'retry'];
  if (!actions.includes(action)) {
    throw new Error('usage: sigil federation outbox <list|show|retry> [<id>] [--database-url url]');
  }
  const args = parseArgs({ args: rest, options: { 'database-url': { type: 'string' } }, allowPositionals: true });
  const requireMsg = 'sigil federation outbox requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable outbox';

  if (action === 'list') {
    await withRepository(args, requireMsg, async (repository) => {
      const { counts, rows } = await repository.listFederationOutbox();
      console.log(`pending=${counts.pending}  processing=${counts.processing}  forwarded=${counts.forwarded}  forward_rejected=${counts.forward_rejected}  dead_letter=${counts.dead_letter}`);
      console.log('id\tstate\trecipient_domain\tattempt_count\tnext_attempt_at\tlast_reason_code');
      for (const row of rows) {
        console.log(`${row.id}\t${row.state}\t${row.recipientDomain}\t${row.attemptCount}\t${row.nextAttemptAt ?? ''}\t${row.lastReasonCode ?? ''}`);
      }
    }, { migrate: true });
    return;
  }

  const id = args.positionals[0];
  if (!id) throw new Error(`usage: sigil federation outbox ${action} <id> [--database-url url]`);

  if (action === 'show') {
    await withRepository(args, requireMsg, async (repository) => {
      const record = await repository.getFederationOutboxRow(id);
      if (!record) {
        console.error(`No relay_jobs federation row for "${id}".`);
        process.exitCode = 1;
        return;
      }
      // Strip the envelope body, the propagated sender key, the internal lease
      // fields (claim token / claimed-at), and the directory payload (a
      // redemption row's payload historically carried the plaintext
      // `sigil-fed-invite:` code) -- none belong in operator output.
      const { envelope, senderKey, claimToken, claimedAt, directoryPayload, ...meta } = record;
      console.log(JSON.stringify(meta, null, 2));
    }, { migrate: true });
    return;
  }

  await withRepository(args, requireMsg, async (repository) => {
    const result = await repository.retryFederationForward(id, new Date());
    if (result.retried) {
      console.log(`Re-queued ${id}`);
      return;
    }
    if (result.reason === 'MESSAGE_EXPIRED') {
      console.error(`Cannot retry ${id}: the stored envelope has expired — have the sender resend.`);
    } else {
      console.error(`Cannot retry ${id}: not in a retryable state (only forward_rejected / dead_letter rows can be re-queued).`);
    }
    process.exitCode = 1;
  }, { migrate: true });
}

// `sigil federation invite create|list|revoke|redeem` -- the operator
// on-ramp for the cross-federation directory (design §"New CLI: sigil
// federation invite"). `create`/`redeem` bind the acting operator to a
// specific local endpoint via `--identity <path>`, the CLI's equivalent of
// "an authenticated human session whose owner equals X" (same role
// `--identity` plays in `sigil route test`).
async function cmdFederationInvite(action, rest) {
  const actions = ['create', 'list', 'revoke', 'redeem'];
  if (!actions.includes(action)) {
    throw new Error('usage: sigil federation invite <create|list|revoke|redeem> ...');
  }
  if (action === 'create') return cmdFederationInviteCreate(rest);
  if (action === 'list') return cmdFederationInviteList(rest);
  if (action === 'revoke') return cmdFederationInviteRevoke(rest);
  return cmdFederationInviteRedeem(rest);
}

const ONE_HOUR_MS = 3_600_000;
const SEVEN_DAYS_MS = 7 * 24 * ONE_HOUR_MS;

// Parses `30m` / `24h` / `7d` style durations and clamps to [1h, 7d]
// (design default: 24h). No unit -> error rather than silently guessing.
function parseInviteTtlMs(raw) {
  if (raw == null) return 24 * ONE_HOUR_MS;
  const match = /^([0-9]+)(s|m|h|d)$/.exec(String(raw).trim());
  if (!match) throw new Error(`sigil federation invite create: invalid --ttl "${raw}" (expected e.g. "30m", "24h", "7d")`);
  const unitMs = { s: 1000, m: 60_000, h: ONE_HOUR_MS, d: 24 * ONE_HOUR_MS }[match[2]];
  const ms = Number(match[1]) * unitMs;
  return Math.min(Math.max(ms, ONE_HOUR_MS), SEVEN_DAYS_MS);
}

const INVITE_CREATE_USAGE = 'usage: sigil federation invite create --peer <domain> --endpoint <federated-id> --identity <path> [--ttl <duration>] [--domain <domain>] [--registry <path>] [--database-url url]';

export async function cmdFederationInviteCreate(rest, { withRepository: runWithRepository = withRepository } = {}) {
  const args = parseArgs({
    args: rest,
    options: {
      peer: { type: 'string' },
      endpoint: { type: 'string' },
      identity: { type: 'string' },
      domain: { type: 'string' },
      ttl: { type: 'string' },
      registry: { type: 'string' },
      'database-url': { type: 'string' },
    },
  });
  const peerDomain = opt(args, ['peer']);
  const endpoint = opt(args, ['endpoint']);
  const identityPath = opt(args, ['identity']);
  if (!peerDomain || !endpoint || !identityPath) throw new Error(INVITE_CREATE_USAGE);

  const { parseDomain, parseFederatedId } = await import('../relay/v1/federated-id.mjs');
  parseDomain(peerDomain);
  const parsedEndpoint = parseFederatedId(endpoint);

  // This relay's own domain: an explicit --domain wins; otherwise it is read
  // off the endpoint being introduced (the endpoint IS hosted on this relay,
  // by construction of the check right below). Either way the endpoint's
  // domain must equal it -- an operator cannot mint an invite that names an
  // endpoint on someone else's relay.
  const relayDomain = opt(args, ['domain']) ?? parsedEndpoint.domain;
  if (relayDomain !== parsedEndpoint.domain) {
    throw new Error(`sigil federation invite create: --domain "${relayDomain}" does not match --endpoint domain "${parsedEndpoint.domain}"`);
  }

  // Actor binding: --identity must be the human session that owns --endpoint,
  // per the local registry (same source of truth "sigil route test" reads for
  // its advisory same-owner-exemption line).
  const identity = loadIdentity(identityPath);
  const registryPath = opt(args, ['registry']) ?? DEFAULT_REGISTRY;
  const registryEntry = toRegistryMap(loadRegistryFile(registryPath)).get(endpoint);
  if (!registryEntry || registryEntry.owner_id !== identity.owner_id) {
    throw new Error(`sigil federation invite create: --identity must own the endpoint "${endpoint}"`);
  }

  const ttlMs = parseInviteTtlMs(opt(args, ['ttl']));
  const requireMsg = 'sigil federation invite create requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable directory invites';
  await runWithRepository(args, requireMsg, async (repository) => {
    const now = new Date();

    // (rate) Load-bearing invite-mint abuse scope, keyed per issuer endpoint+owner.
    if (typeof repository.reserveRateLimit === 'function') {
      const windowStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
      const limit = resolveRateLimits().federation_directory_invite_create;
      const reservation = await repository.reserveRateLimit('federation_directory_invite_create', `${endpoint}:${identity.owner_id}`, windowStart, limit);
      if (reservation && reservation.allowed === false) {
        throw new Error('invite-create rate limit reached');
      }
    }

    const linkRef = crypto.randomUUID();
    const segment = crypto.randomBytes(24).toString('base64url');
    const codeHash = crypto.createHash('sha256').update(segment).digest('hex');
    const expiresAt = new Date(now.getTime() + ttlMs);
    // The invite row and its audit event commit together: a failed audit
    // write rolls the invite back, so no invite exists without its record.
    await repository.withTransaction(async (client) => {
      await repository.createFederationDirectoryInvite({
        linkRef,
        issuerEndpointId: endpoint,
        issuerOwnerId: identity.owner_id,
        peerDomain,
        codeHash,
        expiresAt,
        now,
      }, client);
      await repository.recordAuditEvent({
        eventType: 'federation_directory.invite_created',
        subjectId: linkRef,
        actorId: identity.owner_id,
        endpointId: endpoint,
        objectType: 'federation_directory_invite',
        objectId: linkRef,
        outcome: 'accepted',
        payload: { peer_domain: peerDomain },
        now,
        client,
      });
    });
    // The full redemption code is printed exactly once -- only the sha256 of
    // its segment is ever persisted (createFederationDirectoryInvite above).
    // The second, bare link_ref line lets an operator grab just the id (e.g.
    // for `sigil federation invite revoke`) without re-parsing the code line.
    console.log(`sigil-fed-invite:${relayDomain}:${linkRef}:${segment}`);
    console.log(linkRef);
  }, { migrate: true });
}

async function cmdFederationInviteList(rest) {
  const args = parseArgs({ args: rest, options: { 'database-url': { type: 'string' } } });
  const requireMsg = 'sigil federation invite list requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable directory invites';
  await withRepository(args, requireMsg, async (repository) => {
    const rows = await repository.listFederationDirectoryInvites({});
    for (const row of rows) {
      console.log(`${row.link_ref}\t${row.peer_domain}\t${row.status}\t${row.expires_at}`);
    }
  }, { migrate: true });
}

export async function cmdFederationInviteRevoke(rest, { withRepository: runWithRepository = withRepository } = {}) {
  const args = parseArgs({ args: rest, options: { 'database-url': { type: 'string' } }, allowPositionals: true });
  const linkRef = args.positionals[0];
  if (!linkRef) throw new Error('usage: sigil federation invite revoke <link_ref> [--database-url url]');
  const requireMsg = 'sigil federation invite revoke requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable directory invites';
  await runWithRepository(args, requireMsg, async (repository) => {
    const now = new Date();
    // The status change and its audit event commit together; a failed audit
    // write leaves the invite pending.
    const result = await repository.withTransaction(async (client) => {
      const revoked = await repository.revokeFederationDirectoryInvite(linkRef, now, client);
      if (revoked.updated) {
        await repository.recordAuditEvent({
          eventType: 'federation_directory.invite_revoked',
          subjectId: linkRef,
          objectType: 'federation_directory_invite',
          objectId: linkRef,
          outcome: 'accepted',
          payload: {},
          now,
          client,
        });
      }
      return revoked;
    });
    if (result.updated) {
      console.log(`Revoked invite ${linkRef}.`);
      return;
    }
    const invite = await repository.getFederationDirectoryInviteByRef(linkRef);
    if (!invite) {
      console.error(`No invite for link_ref "${linkRef}".`);
    } else if (invite.status === 'redeemed') {
      console.error('already redeemed — use `sigil federation link revoke <link_ref>`');
    } else {
      console.error(`already ${invite.status}`);
    }
    process.exitCode = 1;
  }, { migrate: true });
}

const INVITE_REDEEM_USAGE = 'usage: sigil federation invite redeem <code> --identity <path> [--database-url url]';

// Synchronous redemption (locked design decision (b)): POST to the issuer
// relay and wait. A 202 lets us write the redeemer's federation_directory_links
// row fully populated right away (we now know the issuer's identity from the
// response body). A terminal 4xx writes nothing.
//
// A transport failure / 5xx writes nothing and is NOT retried: there is no
// durable-outbox fallback for a redemption, because a `directory_redemption`
// outbox row would have to persist the plaintext invite code in
// `directory_payload` (Q4). The operator re-runs the command instead. Do not
// reintroduce the fallback -- it leaks the code at rest.
export async function cmdFederationInviteRedeem(rest, { withRepository: runWithRepository = withRepository, postDirectory: postDirectoryOverride = null } = {}) {
  const args = parseArgs({
    args: rest,
    options: { identity: { type: 'string' }, endpoint: { type: 'string' }, 'database-url': { type: 'string' } },
    allowPositionals: true,
  });
  const code = args.positionals[0];
  const identityPath = opt(args, ['identity']);
  if (!code || !identityPath) throw new Error(INVITE_REDEEM_USAGE);

  const parts = code.split(':');
  if (parts.length !== 4 || parts[0] !== 'sigil-fed-invite') {
    throw new Error('sigil federation invite redeem: code is not sigil-fed-invite:<domain>:<link_ref>:<segment>');
  }
  const [, issuerDomain, linkRef] = parts;
  const { parseDomain } = await import('../relay/v1/federated-id.mjs');
  parseDomain(issuerDomain);

  const identity = loadIdentity(identityPath);
  const endpointOverride = opt(args, ['endpoint']);
  if (endpointOverride !== undefined && endpointOverride !== identity.endpoint_id) {
    throw new Error("sigil federation invite redeem: --endpoint must match --identity's own endpoint_id");
  }
  const redeemer = { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id };
  const { parseFederatedId } = await import('../relay/v1/federated-id.mjs');
  const redeemerDomain = parseFederatedId(identity.endpoint_id).domain;

  const requireMsg = 'sigil federation invite redeem requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable directory links';
  await runWithRepository(args, requireMsg, async (repository) => {
    const peer = await repository.getPeerByDomain(issuerDomain);
    if (!peer) {
      console.error(`pin the peer relay first: sigil peer resolve ${issuerDomain}`);
      process.exitCode = 1;
      return;
    }

    const { buildRedemptionRequest, signRelayRequest, postDirectory: defaultPostDirectory, assertIssuerResponseIdentity } = await import('../relay/v1/federation-directory-client.mjs');
    const postDirectory = postDirectoryOverride ?? defaultPostDirectory;
    const now = new Date();
    const { canonicalBytes } = buildRedemptionRequest({ linkRef, code, redeemer, redeemerDomain, now });
    const signed = signRelayRequest(canonicalBytes, identity);

    let outcome;
    try {
      outcome = await postDirectory(peer, '/v1/federation/directory/redemptions', canonicalBytes, signed);
    } catch (error) {
      if (error && error.code === 'FORWARD_TRANSPORT_FAILED') {
        // Do NOT enqueue a durable federation_outbox retry row here: its
        // directory_payload carries the plaintext invite code (Q4). The
        // redemption is cheap to re-drive by hand, so ask the operator to
        // re-run the command once the issuer relay is reachable again.
        console.error(`issuer relay unreachable; re-run 'sigil federation invite redeem ${code}' when it is back`);
        process.exitCode = 1;
        return;
      }
      throw error;
    }

    if (outcome.ok) {
      const redeemedAudit = {
        eventType: 'federation_directory.invite_redeemed',
        subjectId: linkRef,
        actorId: redeemer.owner_id,
        endpointId: redeemer.endpoint_id,
        objectType: 'federation_directory_invite',
        objectId: linkRef,
        outcome: 'accepted',
        payload: { peer_domain: issuerDomain },
        now,
      };
      let audited = false;
      const issuer = outcome.body?.issuer;
      if (issuer && issuer.owner_id && issuer.endpoint_id) {
        // (E2) Do not trust the issuer relay's self-description: its 202 must
        // name an owner/endpoint that are well-formed federated ids on its own
        // domain. Reject before reserving quota or writing the link row.
        try {
          assertIssuerResponseIdentity(issuer, issuerDomain);
        } catch (err) {
          if (err?.code !== 'ISSUER_IDENTITY_DOMAIN_MISMATCH') throw err;
          await repository.recordAuditEvent({
            eventType: 'federation_directory.invite_redeem_rejected',
            subjectId: linkRef, actorId: redeemer.owner_id, endpointId: redeemer.endpoint_id,
            objectType: 'federation_directory_invite', objectId: linkRef,
            outcome: 'rejected', reason: 'ISSUER_IDENTITY_DOMAIN_MISMATCH',
            payload: { peer_domain: issuerDomain }, now,
          });
          console.error(`sigil federation invite redeem: issuer relay response names an owner/endpoint outside ${issuerDomain}; refusing to write the link`);
          process.exitCode = 1;
          return;
        }
        // (rate) Load-bearing redeem-attempt abuse scope, keyed per redeemer
        // endpoint+owner. Placed here -- after the peer-pinned check has
        // passed and the outbound POST has come back accepted -- so an
        // unpinned-peer error or a transport failure (both return before
        // reaching this branch) never consumes the redeemer's own quota;
        // only a redemption that actually clears and is about to write the
        // local link row does.
        if (typeof repository.reserveRateLimit === 'function') {
          const windowStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
          const limit = resolveRateLimits().federation_directory_redeem;
          const reservation = await repository.reserveRateLimit('federation_directory_redeem', `${redeemer.endpoint_id}:${redeemer.owner_id}`, windowStart, limit);
          if (reservation && reservation.allowed === false) {
            throw new Error('invite-redeem rate limit reached');
          }
        }
        // The local link row and the invite_redeemed audit event commit
        // together; a failed audit write leaves no link row behind.
        try {
          await repository.withTransaction(async (client) => {
            await repository.createFederationDirectoryLink({
              linkRef,
              localOwnerId: redeemer.owner_id,
              localEndpointId: redeemer.endpoint_id,
              remoteOwnerId: issuer.owner_id,
              remoteEndpointId: issuer.endpoint_id,
              remoteDomain: issuerDomain,
              role: 'redeemer',
              initiatedVia: redeemer.owner_id === issuer.owner_id ? 'self_pair' : 'invite',
              status: 'pending',
              localConfirmedAt: now,
              remoteConfirmedAt: null,
              sourceInviteId: null,
              peerDomain: issuerDomain,
            }, client);
            await repository.recordAuditEvent({ ...redeemedAudit, client });
          });
          audited = true;
        } catch (error) {
          // Idempotent: a prior reaper pass (or a retried redeem) already wrote
          // the link. The duplicate insert aborted that transaction, so nothing
          // was written; the audit event below is recorded on its own.
          if (!error || error.code !== 'FEDERATION_LINK_EXISTS') throw error;
        }
      }
      // No link row was written here (no issuer block, or the link already
      // existed), so the audit event is the only write.
      if (!audited) await repository.recordAuditEvent(redeemedAudit);
      console.log(linkRef);
      console.log('waiting for issuer confirmation.');
      return;
    }

    console.error(`sigil federation invite redeem: redemption rejected by issuer relay (${outcome.peerCode ?? outcome.status})`);
    process.exitCode = 1;
  }, { migrate: true });
}

// `sigil federation link list|show|confirm|revoke` -- operates on
// federation_directory_links rows created by `invite redeem`/the reaper
// (Tasks 11/13). `list`/`show` never print a hash or code segment -- there
// is none on this table (those live only on federation_directory_invites).
// `confirm`/`revoke` synthesise the outbox row's message_id/idempotency_key
// from the parsed link_ref, matching the (linkRef, linkRef) /
// (linkRef, linkRef + ':confirm') / (linkRef, linkRef + ':revoke')
// convention Task 13's redemption path already uses.
async function cmdFederationLink(action, rest) {
  const actions = ['list', 'show', 'confirm', 'revoke'];
  if (!actions.includes(action)) {
    throw new Error('usage: sigil federation link <list|show|confirm|revoke> ...');
  }
  if (action === 'list') return cmdFederationLinkList(rest);
  if (action === 'show') return cmdFederationLinkShow(rest);
  if (action === 'confirm') return cmdFederationLinkConfirm(rest);
  return cmdFederationLinkRevoke(rest);
}

async function cmdFederationLinkList(rest) {
  const args = parseArgs({ args: rest, options: { status: { type: 'string' }, 'database-url': { type: 'string' } } });
  const requireMsg = 'sigil federation link list requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable directory links';
  await withRepository(args, requireMsg, async (repository) => {
    const status = opt(args, ['status']);
    const rows = await repository.listFederationDirectoryLinks(status ? { status } : {});
    for (const row of rows) {
      console.log(`${row.link_ref}\t${row.role}\t${row.local_owner_id}\t${row.remote_owner_id}@${row.remote_domain}\t${row.status}\t${row.local_confirmed_at ?? ''}\t${row.remote_confirmed_at ?? ''}`);
    }
  }, { migrate: true });
}

async function cmdFederationLinkShow(rest) {
  const args = parseArgs({ args: rest, options: { 'database-url': { type: 'string' } }, allowPositionals: true });
  const linkRef = args.positionals[0];
  if (!linkRef) throw new Error('usage: sigil federation link show <link_ref> [--database-url url]');
  const requireMsg = 'sigil federation link show requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable directory links';
  await withRepository(args, requireMsg, async (repository) => {
    const row = await repository.getFederationDirectoryLinkByRef(linkRef);
    if (!row) {
      console.error(`No federation directory link for "${linkRef}".`);
      process.exitCode = 1;
      return;
    }
    console.log(`link_ref\t${row.link_ref}`);
    console.log(`role\t${row.role}`);
    console.log(`local_owner_id\t${row.local_owner_id}`);
    console.log(`local_endpoint_id\t${row.local_endpoint_id}`);
    console.log(`remote_owner_id\t${row.remote_owner_id}`);
    console.log(`remote_endpoint_id\t${row.remote_endpoint_id}`);
    console.log(`remote_domain\t${row.remote_domain}`);
    console.log(`status\t${row.status}`);
    console.log(`local_confirmed_at\t${row.local_confirmed_at ?? ''}`);
    console.log(`remote_confirmed_at\t${row.remote_confirmed_at ?? ''}`);
    console.log(`revoked_at\t${row.revoked_at ?? ''}`);
    console.log(`revoked_by\t${row.revoked_by ?? ''}`);
    console.log(`last_reason_code\t${row.last_reason_code ?? ''}`);
    // No repository method returns audit events by subject id, so there is no history to print.
    console.log('\n(transition history needs an audit-event query by subject id, not yet exposed by the repository)');
  }, { migrate: true });
}

const LINK_CONFIRM_USAGE = 'usage: sigil federation link confirm <link_ref> --identity <path> [--database-url url]';

export async function cmdFederationLinkConfirm(rest, { withRepository: runWithRepository = withRepository } = {}) {
  const args = parseArgs({
    args: rest,
    options: { identity: { type: 'string' }, 'database-url': { type: 'string' } },
    allowPositionals: true,
  });
  const linkRef = args.positionals[0];
  const identityPath = opt(args, ['identity']);
  if (!linkRef || !identityPath) throw new Error(LINK_CONFIRM_USAGE);
  const identity = loadIdentity(identityPath);

  const requireMsg = 'sigil federation link confirm requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable directory links';
  await runWithRepository(args, requireMsg, async (repository) => {
    const row = await repository.getFederationDirectoryLinkByRef(linkRef);
    if (!row) {
      console.error(`No federation directory link for "${linkRef}".`);
      process.exitCode = 1;
      return;
    }
    if (row.role === 'redeemer') {
      console.error('sigil federation link confirm: redeemer side auto-confirmed at redemption');
      process.exitCode = 1;
      return;
    }
    if (row.status !== 'pending') {
      console.error('sigil federation link confirm: link is already revoked/terminal; nothing enqueued');
      process.exitCode = 1;
      return;
    }
    if (identity.owner_id !== row.local_owner_id) {
      console.error('sigil federation link confirm: --identity is not the link owner');
      process.exitCode = 1;
      return;
    }

    const now = new Date();
    const { parseFederatedId } = await import('../relay/v1/federated-id.mjs');
    // The confirmation, its outbox row and its audit event(s) commit together:
    // a failed audit write rolls back the status change and the queued peer
    // notification, so none of the three exists without the others.
    const result = await repository.withTransaction(async (client) => {
      const confirmed = await repository.setFederationDirectoryLinkConfirmation(linkRef, 'local', now, client);
      if (!confirmed.updated) return confirmed;

      if (typeof repository.enqueueFederationForward === 'function') {
        // Store only { link_ref }; the reaper rebuilds the signed confirmation
        // request (fresh nonce + signed_at) on every pass.
        await repository.enqueueFederationForward({
          kind: 'directory_confirmation',
          messageId: linkRef,
          idempotencyKey: `${linkRef}:confirm`,
          recipientDomain: row.remote_domain,
          originDomain: parseFederatedId(identity.endpoint_id).domain,
          directoryPayload: { link_ref: linkRef },
          now,
        }, client);
      }

      await repository.recordAuditEvent({
        eventType: 'federation_directory.link_confirmed',
        subjectId: linkRef,
        actorId: identity.owner_id,
        endpointId: identity.endpoint_id,
        objectType: 'federation_directory_link',
        objectId: linkRef,
        outcome: 'accepted',
        payload: {},
        now,
        client,
      });
      if (confirmed.activated) {
        await repository.recordAuditEvent({
          eventType: 'federation_directory.link_activated',
          subjectId: linkRef,
          actorId: identity.owner_id,
          endpointId: identity.endpoint_id,
          objectType: 'federation_directory_link',
          objectId: linkRef,
          outcome: 'accepted',
          payload: {},
          now,
          client,
        });
      }
      return confirmed;
    });
    if (!result.updated) {
      console.error('sigil federation link confirm: link is already revoked/terminal; nothing enqueued');
      process.exitCode = 1;
      return;
    }
    console.log('Confirmed; peer notification enqueued.');
  }, { migrate: true });
}

const LINK_REVOKE_USAGE = 'usage: sigil federation link revoke <link_ref> --identity <path> [--database-url url]';

export async function cmdFederationLinkRevoke(rest, { withRepository: runWithRepository = withRepository } = {}) {
  const args = parseArgs({
    args: rest,
    options: { identity: { type: 'string' }, 'database-url': { type: 'string' } },
    allowPositionals: true,
  });
  const linkRef = args.positionals[0];
  const identityPath = opt(args, ['identity']);
  if (!linkRef || !identityPath) throw new Error(LINK_REVOKE_USAGE);
  const identity = loadIdentity(identityPath);

  const requireMsg = 'sigil federation link revoke requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable directory links';
  await runWithRepository(args, requireMsg, async (repository) => {
    const row = await repository.getFederationDirectoryLinkByRef(linkRef);
    if (!row) {
      console.error(`No federation directory link for "${linkRef}".`);
      process.exitCode = 1;
      return;
    }
    if (identity.owner_id !== row.local_owner_id) {
      console.error('sigil federation link revoke: --identity is not the link owner');
      process.exitCode = 1;
      return;
    }

    const now = new Date();
    const { parseFederatedId } = await import('../relay/v1/federated-id.mjs');
    // The revocation, its outbox row and its audit event commit together: a
    // failed audit write rolls back the status change and the queued peer
    // notification.
    const result = await repository.withTransaction(async (client) => {
      const revoked = await repository.revokeFederationDirectoryLink(linkRef, 'local', now, client);
      if (!revoked.updated) return revoked;

      if (typeof repository.enqueueFederationForward === 'function') {
        // Store only { link_ref }; the reaper rebuilds the signed revocation
        // request (fresh nonce + signed_at) on every pass.
        await repository.enqueueFederationForward({
          kind: 'directory_revocation',
          messageId: linkRef,
          idempotencyKey: `${linkRef}:revoke`,
          recipientDomain: row.remote_domain,
          originDomain: parseFederatedId(identity.endpoint_id).domain,
          directoryPayload: { link_ref: linkRef },
          now,
        }, client);
      }

      await repository.recordAuditEvent({
        eventType: 'federation_directory.link_revoked',
        subjectId: linkRef,
        actorId: identity.owner_id,
        endpointId: identity.endpoint_id,
        objectType: 'federation_directory_link',
        objectId: linkRef,
        outcome: 'accepted',
        payload: { by: 'local' },
        now,
        client,
      });
      return revoked;
    });
    if (!result.updated) {
      console.error('sigil federation link revoke: already revoked');
      process.exitCode = 1;
      return;
    }
    console.log('Revoked; peer notification enqueued.');
  }, { migrate: true });
}

// `sigil endpoint revoke <endpoint_id>`: revokes the endpoint, retires its keys,
// and tells running relays over pg NOTIFY so open streams drop.

async function cmdEndpoint(argv) {
  const [action, ...rest] = argv;
  const usageLine = 'usage: sigil endpoint revoke <endpoint_id> [--database-url url]';
  if (action !== 'revoke') throw new Error(usageLine);
  const args = parseArgs({ args: rest, options: { 'database-url': { type: 'string' } }, allowPositionals: true });
  const endpointId = args.positionals[0];
  if (!endpointId) throw new Error(usageLine);
  await withRepository(args, 'sigil endpoint revoke requires --database-url (or SIGIL_DATABASE_URL)', async (repository) => {
    const { publishAdmin } = await import('../relay/v1/admin-notify.mjs');
    try {
      await repository.withTransaction(async (client) => {
        await repository.revokeEndpoint({ endpointId }, client);
        await publishAdmin(client, { type: 'endpoint.revoked', endpoint_id: endpointId });
      });
    } catch (error) {
      if (error.code !== 'ENDPOINT_NOT_FOUND') throw error;
      console.error(`sigil endpoint revoke: endpoint "${endpointId}" not found`);
      process.exitCode = 1;
      return;
    }
    console.log(`Revoked ${endpointId}.`);
  }, { migrate: true });
}

// Read-only federation routing diagnostic. Sends NO envelope, ever: it only
// parses the recipient id, reads the local peer directory, GETs the peer
// relay's /v1/health, and prints an advisory same-owner-exemption line based
// on the local registry. The receiving relay always re-checks everything.
async function cmdRoute(argv) {
  const [action, ...rest] = argv;
  const usageLine = 'usage: sigil route test <recipient_federated_id> --identity <path> [--database-url url] [--registry path]';
  if (action !== 'test') throw new Error(usageLine);
  const args = parseArgs({ args: rest, options: { identity: { type: 'string' }, 'database-url': { type: 'string' }, registry: { type: 'string' } }, allowPositionals: true });
  const recipient = args.positionals[0];
  const identityPath = opt(args, ['identity']);
  if (!recipient || !identityPath) throw new Error(usageLine);
  const registryPath = opt(args, ['registry']) ?? DEFAULT_REGISTRY;

  // Step 1: parse the recipient federated id.
  const { parseFederatedId } = await import('../relay/v1/federated-id.mjs');
  let parsed;
  try {
    parsed = parseFederatedId(recipient);
  } catch (error) {
    console.error(`sigil route test: malformed recipient federated id "${recipient}" (${error.code ?? 'MALFORMED_FEDERATED_ID'}): ${error.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Recipient: ${parsed.localPart}@${parsed.domain}`);

  // Step 2: resolve the recipient domain against the local peer directory.
  // With no database there is no durable peer directory, so every domain is
  // treated as unpinned.
  const databaseUrl = opt(args, ['database-url']) ?? process.env.SIGIL_DATABASE_URL;
  const notifyConfigPath = opt(args, ['notify-config']);
  const notifyConfig = notifyConfigPath ? loadBoardNotifyConfigFile(notifyConfigPath, process.env) : null;
  let peer = null;
  if (databaseUrl) {
    // databaseUrl is non-empty in this branch, so withRepository's own
    // missing-url guard is never reached -- the message is intentionally empty.
    await withRepository(args, '', async (repository) => {
      peer = await repository.getPeerByDomain(parsed.domain);
    });
  }
  if (!peer) {
    console.log('Pinned: no');
    process.exitCode = 1;
    return;
  }
  console.log('Pinned: yes');
  console.log(`Peer relay URL: ${peer.relayUrl}`);

  // Step 3: probe the pinned peer relay's health endpoint (read-only GET).
  const reach = await checkRelayConnectivity(peer.relayUrl);
  if (reach.ok) {
    console.log(`Reachable: yes (${reach.latencyMs}ms)`);
  } else {
    console.log(`Reachable: no (${reach.error})`);
    process.exitCode = 1;
  }

  // Step 4: resolve the recipient's owner from the local registry, which is
  // what the directory-link lookup below needs. The receiving relay re-checks
  // against its own registry regardless.
  const localRegistry = toRegistryMap(loadRegistryFile(registryPath));
  // Look up by the normalized federated id (localPart@domain), not the raw CLI
  // arg -- the registry is keyed on the canonical form printed above.
  const recipientEntry = localRegistry.get(`${parsed.localPart}@${parsed.domain}`);
  const identity = loadIdentity(identityPath);
  console.log('(advisory only — the receiving relay re-checks against its own registry)');

  // Step 5: advisory directory-link line. EVERY federated delivery needs an
  // active directory link, including a same-owner pair: B1 removed the
  // same-owner exemption, so an owner federating with itself must hold a
  // self-pair link like anyone else. Requires a database, since the directory
  // only exists in PostgreSQL. `route test` only has the recipient's federated
  // id, not its owner, so this can only run when the local registry resolved
  // the recipient entry above; without that, the recipient owner is not
  // derivable here.
  // A pinned peer means databaseUrl is set.
  if (!recipientEntry) {
    console.log('Directory link: not determinable locally');
  } else {
    await withRepository(args, '', async (repository) => {
      const link = await repository.getActiveFederationDirectoryLink(identity.owner_id, recipientEntry.owner_id, parsed.domain);
      if (link) console.log(`Directory link: active (link_ref ${link.link_ref})`);
      else console.log('Directory link: none — delivery would be DIRECTORY_LINK_REQUIRED');
    });
  }
}

export async function main() {
  const [command, sub, ...rest] = process.argv.slice(2);
  try {
    if (command === 'schema') await cmdSchema(process.argv.slice(3));
    else if (command === 'template') await cmdTemplate(process.argv.slice(3));
    else if (command === 'init') await cmdInit(process.argv.slice(3));
    else if (command === 'sign-contract') await cmdSignContract(process.argv.slice(3));
    else if (command === 'verify-contract') await cmdVerifyContract(process.argv.slice(3));
    else if (command === 'relay' && sub === 'up') await cmdRelayUp(rest);
    else if (command === 'relay' && sub === 'well-known') await cmdRelayWellKnown(rest);
    else if (command === 'oidc-issuer' && sub === 'add') await cmdOidcIssuerAdd(rest);
    else if (command === 'oidc-issuer' && sub === 'list') await cmdOidcIssuerList(rest);
    else if (command === 'oidc-issuer' && sub === 'remove') await cmdOidcIssuerRemove(rest);
    else if (command === 'peer' && sub === 'resolve') await cmdPeerResolve(rest);
    else if (command === 'peer' && sub === 'add') await cmdPeerAdd(rest);
    else if (command === 'peer' && sub === 'list') await cmdPeerList(rest);
    else if (command === 'peer' && sub === 'get') await cmdPeerGet(rest);
    else if (command === 'peer' && sub === 'remove') await cmdPeerRemove(rest);
    else if (command === 'peer' && sub === 'rotate') await cmdPeerRotate(rest);
    else if (command === 'peer' && sub === 'validate-document') await cmdPeerValidateDocument(rest);
    else if (command === 'agent' && sub === 'run') await cmdAgentRun(rest);
    else if (command === 'agent' && sub === 'set-invokable') await cmdAgentSetInvokable(rest);
    else if (command === 'agentmail' && sub === 'provision') await cmdAgentmailProvision(rest);
    else if (command === 'doctor') await cmdDoctor(process.argv.slice(3));
    else if (command === 'service') await cmdService(process.argv.slice(3));
    else if (command === 'backup') await cmdBackup(process.argv.slice(3));
    else if (command === 'health' && sub === 'check') {
      const code = await runHealthCheck(rest);
      if (code) process.exitCode = code;
    }
    else if (command === 'secret') await cmdSecret(process.argv.slice(3));
    else if (command === 'send') await cmdSend(process.argv.slice(3));
    else if (command === 'resend') await cmdResend(process.argv.slice(3));
    else if (command === 'session-status') await cmdSessionStatus(process.argv.slice(3), { withRepository });
    else if (command === 'inbox') await cmdInbox(process.argv.slice(3));
    else if (command === 'federation') await cmdFederation(process.argv.slice(3));
    else if (command === 'route') await cmdRoute(process.argv.slice(3));
    else if (command === 'endpoint') await cmdEndpoint(process.argv.slice(3));
    else if (command === 'relay' && sub === 'invite' && rest[0] === 'create') await cmdInviteCreate(rest.slice(1));
    else if (command === 'relay' && sub === 'invite' && rest[0] === 'list') await cmdInviteList(rest.slice(1));
    else if (command === 'relay' && sub === 'invite' && rest[0] === 'revoke') await cmdInviteRevoke(rest.slice(1));
    else if (command === 'relay' && sub === 'identity' && rest[0] === 'revoke') await cmdIdentityRevoke(rest.slice(1));
    else if (command === 'human' && sub === 'add') await cmdHumanAdd(rest);
    else if (command === 'human' && sub === 'add-to-room') await cmdHumanAddToRoom(rest);
    else if (command === 'human' && sub === 'suspend') await cmdHumanSuspend(rest);
    else if (command === 'human' && sub === 'unsuspend') await cmdHumanUnsuspend(rest);
    else if (command === 'bot' && sub === 'add') await cmdBotAdd(rest);
    else if (command === 'bot' && sub === 'disable') await cmdBotDisable(rest);
    else if (command === 'bot' && sub === 'token') await cmdBotToken(rest);
    else if (command === 'ingress' && sub === 'status') await cmdIngressStatus(rest);
    else if (command === 'ingress' && sub === 'doctor') await cmdIngressDoctor(rest);
    else if (command === 'room' && sub === 'join') await runRoomJoin(rest);
    else if (command === 'verify') {
      const code = await runVerify(process.argv.slice(3));
      if (code) process.exitCode = code;
    }
    else if (command === 'verify-handoff') {
      const code = await runVerifyHandoff(process.argv.slice(3));
      if (code) process.exitCode = code;
    }
    else if (command === 'room' && sub === 'export') {
      const args = parseArgs({ args: rest, options: { 'database-url': { type: 'string' } }, strict: false });
      await runRoomExport(rest, { withRepository: (fn) => withRepository(args, 'usage: sigil room export requires --database-url or SIGIL_DATABASE_URL', fn) });
    }
    else if (command === 'room' && sub === 'report') {
      const code = await runRoomReport(rest);
      if (code) process.exitCode = code;
    }
    else if (command === 'room' && sub === 'archive') {
      process.exitCode = await runRoomArchive(rest);
    }
    else if (command === 'ops' && sub === 'metrics') {
      process.exitCode = await runOpsMetrics(rest);
    }
    else if (command === 'ops' && sub === 'workaround') {
      process.exitCode = runOpsWorkaround(rest);
    }
    else usage();
  } catch (error) {
    console.error(`sigil: ${error.message}`);
    process.exitCode = Number.isInteger(error.exitCode) ? error.exitCode : 1;
  }
}

const isDirectRun = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main();
}
