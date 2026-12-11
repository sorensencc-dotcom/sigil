# AGENTS.md

This file follows the open AGENTS.md spec (https://agents.md/) and is the
canonical agent-instructions surface for this project. Platform-specific
files (CLAUDE.md, GEMINI.md, `.github/copilot-instructions.md`,
`.cursor/rules/`, `.windsurf/rules/`) are adapters. Where they disagree with
this file, this file wins. `CLAUDE.md` keeps the full map of where things live
and every npm script.

<!-- trail:start -->
## Trail — repo context graph

This repo is indexed in `.trail/cache/`: small linked markdown nodes that explain each
system and carry exact file:line spans, kept in sync with the code through git.

For ANY task here — understanding how something works, finding where code lives,
or scoping a change — get context from the graph before grepping or opening
source files. Re-ask freely (it's cheap) and reuse literal identifiers you
already have (symbol, error string, file name) as the query. New to this repo?
Run `trail map` first — a token-budgeted orientation (dir clusters, hubs,
hotspots), no LLM, no key.

- Run `trail ask "<your question>" --source` → ranked nodes with the relevant
  code spans inlined (each hit's ≤8-line crux by default; `--full` for whole
  definitions when the crux isn't enough). Match the tool to the task shape:
  for understanding or editing, the top node IS the answer — cite its
  `covers:` file:line spans and edit straight from `--source`. For
  exhaustive tasks ("every occurrence / every caller of this pattern"), ranked
  results are top-N, not complete — run `trail grep "<literal>"` instead
  (exhaustive over indexed files, grouped by enclosing symbol), falling back
  to raw `grep -rn` only for unindexed files.
- `trail skeleton <file>` → every definition's signature + span, ~10× cheaper
  than reading the file; use it to skim an API surface.
- `trail callers <symbol>` gives precomputed, exact edges — who calls this.
  Add `--direction out` for what it calls, or `--depth N` to walk
  transitively for the full blast radius. For structural questions, skip
  ranking and use this directly.
- Or browse: `.trail/cache/INDEX.md` lists every node; follow the links.
- Monorepos and folders of multiple repos rank fairly across sub-projects —
  hits carry `[scope/]` labels naming which one they're from. Narrow with
  `trail ask "<task>" --in <scope>/` once you know where you're working.

If a returned span is truncated ("+N more lines"), open the file at that exact
range before finalizing. Only open source files when a node genuinely lacks a
needed detail, and then at the exact file:line the node points to — never
re-read whole files.

After big code changes, refresh the graph with `trail build` (deterministic,
no API key, $0).
<!-- trail:end -->

`.trail/cache/` is gitignored, so a fresh clone or remote run has no graph
and usually no `trail` CLI. Then use the map in `CLAUDE.md`, the notes in
`.trail/learnings/`, and `grep -rn`.

## Scope: stay inside one area

One change touches one area. If a task needs a second area, say so in the PR
and keep each area's edits minimal.

| Area | Paths | Pre-push tier |
| --- | --- | --- |
| Relay | `sigil/relay/v1/` | core |
| Connector / MCP | `sigil/connectors/v1/`, `.mcp.json`, `modules/grok-bridge/` (MCP client config only) | core |
| CLI and daemons | `bin/`, `sigil/cli/` | core |
| Ingress, bridges | `sigil/ingress/v1/`, `sigil/bridges/v1/` | core |
| Contracts | `sigil/contracts/v1/` (code), `docs/contracts/` (approved docs) | core / none |
| Database | `sigil/migrations/`, `*.pg.test.mjs` | db (runs core); add `test:live:local` |
| Rooms web client | `packages/sigil-rooms-web/` | web |
| Formal models | `verify/`, `packages/relay-jobs-verification/` | core |
| Docs | `docs/`, any `*.md` | none |

- Keep rooms-web-only changes inside `packages/sigil-rooms-web/`. A stray root
  file moves the push from the web tier to the full core gate.
- Extend the existing implementation; do not add a second one beside it (for
  example, extend `cmdVerifyContract` in `sigil/cli/sigil.mjs`, not a new
  verify module).
- Keep MCP connectors on their own service config, apart from room services.

## Invariants

Each one is stated in the code or a doc named here. Read the source before
changing behavior near it.

- **Envelope and signing.** Every message is a `sigil/1` envelope with an
  Ed25519 signature over its JCS-canonical form; `npm run audit:jcs` guards
  canonicalization. Identity, capability and approval rules fail closed: no
  implicit grants, no widened scopes, `APPROVAL_REQUIRED` and `DENIED` stay
  distinct, and a denial is terminal
  (`docs/contracts/sigil-helix-authority-contract-v1.md`).
- **Approval authority** stays in the WebAuthn ceremony and the capability
  risk gate. AG-UI is a read-only SSE projection bound to the envelope's
  canonical hash; it never grants anything.
- **Human messages** are relay-signed only through `signForEndpoint` in
  `sigil/relay/v1/room-human-signer.mjs`, which refuses any other endpoint.
- **Routes.** A new `/v1/me/*` route goes on both the bearer server and the
  public cookie listener (`matchPublicRoute`, `createPublicListener` in
  `sigil/relay/v1/oauth/public-listener.mjs`).
- **Migrations** are tracked by file name in `_sigil_schema_migrations`.
  Add a new numbered file; never edit one that is already on `main`, because
  databases that applied it will not run it again.
- **Required CI checks.** `Linux - Node 22.x/24.x` and `Windows - Node
  22.x/24.x` must always report. Skip their steps, never the jobs.
- **Rooms web** (decisions on #266, shipped in #349):
  - Brand is the endorsed sub-brand: Host Grotesk, graphite/paper tokens, the
    Sigil seal mark. "by Rewrite Labs" appears on the sign-in gate, Settings
    and README only, never in room chrome.
  - Amber means "act here": the active room and Send only. Focus,
    search-match and focused-row outlines use `--focus-ring` (cool blue).
  - Trust marks by exception (`src/rooms/rowTrust.ts`): an ordinary
    relay-attested row has no mark, every other state gets an icon and a text
    label, and the rule fails closed. Color is never the only signal.
  - `/design` exists only in builds with `VITE_ENABLE_DESIGN_ROUTE=true`;
    production builds must leave it out.
  - Test files are `*.spec.ts(x)`, never `*.test.ts`.

## Testing before you push

Run the narrowest check first, then the gate for your area. There is no lint
script; the audits and the web typecheck are the static gates.

1. The test next to your change: `node --test path/to/file.test.mjs`, or
   `npx vitest run src/path/file.spec.tsx` inside `packages/sigil-rooms-web`.
2. Your area's gate:
   - core: `npm test` with `SIGIL_TEST_DATABASE_URL` unset (matching
     `.githooks/pre-push`; running `npm test` with it set runs schema-resetting
     live-DB suites concurrently across files and can race or hang).
   - web: `npm --prefix packages/sigil-rooms-web run typecheck` and
     `npm --prefix packages/sigil-rooms-web test`.
3. Then, only if your change needs it, the items below.

- `npm run test:live:local`: starts a throwaway local PostgreSQL, runs the live gate (the suites that skip without SIGIL_TEST_DATABASE_URL and otherwise only run in Linux CI), and removes it; run it before pushing changes that touch CLI output, the relay, or anything a *.pg / live suite covers.
- On Windows, run tests from an uppercase drive path (`C:\dev\...`, not `c:\dev\...`). A lowercase drive makes vitest load under two path casings, and every spec fails with "Vitest failed to find the current suite". `packages/sigil-rooms-web/vite.config.ts` stops vitest early with a clear error.
- The rooms-web Playwright suite (`packages/sigil-rooms-web/e2e/`) runs only in CI. A room row's button is named by the room name alone (`aria-labelledby`); purpose, preview and time go in its description, so adding to the row never renames it. In e2e, find message text inside the timeline or thread, and find buttons by exact name. `packages/sigil-rooms-web/src/e2eLocators.spec.ts` enforces both in the pre-push web gate. If a UI change needs a locator change, you are probably repeating text somewhere new: scope the locator, do not loosen it. Run `npm --prefix packages/sigil-rooms-web run test:e2e` before pushing a change to what a room row or the timeline shows.
- A change to a modeled protocol (relay-job leases, room delivery, suspend
  vs pick, Floor Warden watch, AG-UI approval, the pre-push gate) runs the
  matching `.claude/skills/verify-*` skill.

CI runs, per touched area: core → `audit:jcs`, `npm test` and the live
Postgres gate on Linux and Windows, Node 22 and 24; web → typecheck, vitest,
build and Playwright.

## Branches and pull requests

- One branch per change, from `main`: `<type>/<issue>-<slug>`, for example
  `fix/370-delegation-gate-jcs` or `feat/276-attachments-relay`.
- Never push to `main` and never merge your own PR. Open it as a draft.
- PR titles follow `type(scope): summary (#issue)`, for example
  `feat(relay): room attachment upload, read, and send-time claim (#276)`.
- Do not skip, disable or loosen a test to get green. Scope a locator, fix
  the cause.

## Ask before touching

Before changing any of these, halt. Do not edit the file, and do not work
around it with a new file, a wrapper, a copied module or a test change. Report
in the PR or task what you would change, why the task needs it, and what you
did up to that point, then wait for the owner's answer. Do the same when a
rule in this file conflicts with your task.

- `.github/workflows/`, `.githooks/`, `sigil/scripts/prepush-*.mjs`,
  `sigil/scripts/ci-changes.mjs`.
- A migration already on `main`, or `sigil/contracts/v1/` and
  `docs/contracts/` (public contracts and approved authority docs).
- `package.json` `dependencies`, `files` or `exports`, and lockfiles, outside
  a change that needs them. The package is published to npm.
- `verify/` models and `packages/relay-jobs-verification/known-findings.json`.
- Secrets, `.env*` files, `.gitleaks.toml`, and the release workflow.

## Agent skills

### Issue tracker

GitHub Issues on `sorensencc-dotcom/sigil` via `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default Matt Pocock vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/` when present. See `docs/agents/domain.md`.

Federation architecture lives in `docs/superpowers/specs/`, one design per sub-project: `2026-08-24-sigil-federated-addressing.md` (#1), `2026-08-25-sigil-inter-relay-trust-discovery.md` (#2), `2026-08-30-sigil-inter-relay-routing-design.md` (#3) and `2026-09-02-sigil-cross-federation-directory-design.md` (#4), with later fixes in `2026-09-06-sigil-federation-directory-security-design.md`. The code on `main` wins where a design disagrees.
