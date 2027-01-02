# Sandbox Token Scoping, Audit-Log Retention, and Credential-Rotation Playbook

Issue #525. Documents the current GitHub token scoping posture for `sorensencc-dotcom/sigil`, the >30-day retention target for repository access records, and the response playbook if a third-party AI coding sandbox reports unauthorized access.

## 1. Token Scoping Audit (2026-12-30)

### GitHub Actions & Repository Defaults
- **Repository default `GITHUB_TOKEN` permissions:** `read` (`can_approve_pull_request_reviews: false`).
- **`.github/workflows/release.yml`:** Pins top-level `permissions: contents: read`; the publish job adds `id-token: write` for npm OIDC provenance.
- **`.github/workflows/wiki-sync.yml`:** Pins `permissions: contents: write` to clone and push `github.repository.wiki.git`.
- **`.github/workflows/ci.yml`:** Pins top-level `permissions: contents: read`, matching the repository default (`read`) in code so every CI job runs with read-only repository access regardless of UI setting changes.

### Local Agent Bridges & Ephemeral Sandboxes
- **Local bridge isolation (`sigil/bridges/v1/cli-registry.mjs`):** `createCli` constructs a filtered environment via `agentEnv` (`sigil/bridges/v1/cli-runner.mjs`) using per-CLI allowlisted prefixes (`ANTHROPIC_`, `CLAUDE_` for `claude`; `CODEX_`, `OPENAI_` for `codex`; `[]` for `copilot`). `GITHUB_TOKEN`, `GH_TOKEN`, `SIGIL_RELAY_TOKEN`, and `AWS_SECRET_ACCESS_KEY` are never forwarded by default (guarded by `sigil/bridges/v1/cli-registry.test.mjs`).
- **Ephemeral cloud agent sandboxes:** Never inject long-lived GitHub PATs (`ghp_`, `github_pat_`) or broad repository write tokens into ephemeral cloud sandboxes. Use short-lived, single-repository, minimum-scope tokens (read-only where write access is not needed).

## 2. Git & Audit-Log Retention (>30 Days)

- **What GitHub keeps for this repository:** `sorensencc-dotcom/sigil` belongs to a personal account, not an organization. GitHub's audit log with individual Git events (`git.clone`, `git.push`) is an organization and enterprise feature, so there is no per-person clone-event record for this personal repository. What GitHub does keep is the repository activity feed (pushes, force pushes, merges, branch creation and deletion), clone *counts* (total and unique cloners per day, last 14 days only, with no names), and the account owner's own security log.
- **Target control:** Keep those records off GitHub for **>30 days** (aligning with the 35-day backup retention in `docs/backup-runbook.md` and 30-day standard retention in `docs/agentmail-ingress.md`).
- **External GitHub snapshot archival:** `sigil/scripts/archive-github-audit.mjs` reads every page of the last week of `activity`, the 14-day `traffic/clones` counts, deploy `keys`, `hooks`, and the last 3 days of `actions/runs` for `sorensencc-dotcom/sigil`, writes them to `github-audit-YYYY-MM-DD.json`, and then removes snapshots older than the retention (`--keep-days 35` default, minimum `31`). The windows overlap, so a missed day loses nothing as long as the next run is within 3 days. If any endpoint fails, nothing is written and nothing is removed.

  ```sh
  node sigil/scripts/archive-github-audit.mjs --out-dir <off-host-sync-dir>
  ```

  It needs `gh` 2.48 or later, signed in with admin access to the repository (webhooks and deploy keys are admin-only; clone counts need push access). Webhook secrets come back masked, but webhook URLs, deploy key titles and GitHub logins are in the file, so keep the folder private.
- **Scheduling:** The retention control is active when this archiver is scheduled at least every 3 days; deployment must install that schedule and point --out-dir at an off-host, private sync directory. The archive is not considered verified until a run succeeds and the resulting snapshot is present off-host. A scheduled task under S4U probably cannot read `gh`'s saved sign-in from the Windows credential store, so a daily task needs its own read-only token decision first.
- **Sigil relay audit rows:** `sigil backup create` (`docs/backup-runbook.md`) includes Postgres `audit` rows in the encrypted nightly off-host backup (35-day retention).

## 3. Credential-Rotation Playbook (Third-Party Sandbox Breach)

Run this checklist immediately if any third-party AI coding sandbox or cloud agent provider reports unauthorized access:

1. **Preserve evidence first:**
   - Run `node sigil/scripts/archive-github-audit.mjs --out-dir <off-host-sync-dir>` at once. Clone counts are gone after 14 days, and the script saves only the last week of activity.
   - Export the account owner's security log (GitHub **Settings > Security log > Export**) for token, OAuth app and SSH key events.
   - Copy the local Sigil relay and ingress audit logs to the same off-host archive.
2. **Revoke exposed credentials:**
   - Revoke any GitHub PATs, fine-grained tokens, OAuth authorizations, or deploy keys that were accessible from the affected sandbox.
   - If any Sigil host or bot credentials may have been exposed, revoke active browser sessions (`sigil relay identity revoke`, `human suspend`) and disable affected bot tokens (`sigil bot disable`).
3. **Inspect repository & workflow integrity:**
   - Check recent commits, branch/tag pushes, newly added deploy keys or webhooks, and any changes under `.github/workflows/`.
4. **Rotate and verify:**
   - Issue fresh, minimum-scope credentials from a clean host.
   - If host-level wrap keys (`SIGIL_ROOM_KEY_WRAP_KEY`, `SIGIL_ROOM_BOT_KEY_WRAP_KEY`) or connector tokens could be affected, rotate them and re-verify `npm run secret-scan`.
   - Record the incident timeline and rotation completion in the ops room (`#433`).
