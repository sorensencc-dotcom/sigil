# Sandbox Token Scoping, Audit-Log Retention, and Credential-Rotation Playbook

Issue #523. Documents the current GitHub token scoping posture for `sorensencc-dotcom/sigil`, the >30-day audit-log retention requirement beyond GitHub's 7-day Git audit window, and the response playbook if a third-party AI coding sandbox reports unauthorized access.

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

- **Risk:** GitHub's default Git audit-log retention for clone/push events is 7 days, which is shorter than many breach-disclosure windows.
- **Target control:** Retain Git clone/push and token-access audit events externally for **>30 days** (aligning with the 35-day backup retention in `docs/backup-runbook.md` and 30-day standard retention in `docs/agentmail-ingress.md`).
- **External GitHub snapshot archival:** `sigil/scripts/archive-github-audit.mjs` snapshots `activity`, `keys`, `hooks`, and `actions/runs` for `sorensencc-dotcom/sigil` into `github-audit-YYYY-MM-DD.json` and enforces `>30` days retention (`--keep-days 35` default, minimum `31`):

  ```sh
  node sigil/scripts/archive-github-audit.mjs --out-dir <off-host-sync-dir>
  ```

- **Sigil relay audit rows:** `sigil backup create` (`docs/backup-runbook.md`) includes Postgres `audit` rows in the encrypted nightly off-host backup (35-day retention).

## 3. Credential-Rotation Playbook (Third-Party Sandbox Breach)

Run this checklist immediately if any third-party AI coding sandbox or cloud agent provider reports unauthorized access:

1. **Preserve evidence before the 7-day window expires:**
   - Export GitHub audit-log events (`git.clone`, `git.push`, `repo.access`, `oauth_authorization.*`) and local Sigil relay/ingress audit logs to an off-host archive.
2. **Revoke exposed credentials:**
   - Revoke any GitHub PATs, fine-grained tokens, OAuth authorizations, or deploy keys that were accessible from the affected sandbox.
   - If any Sigil host or bot credentials may have been exposed, revoke active browser sessions (`sigil relay identity revoke`, `human suspend`) and disable affected bot tokens (`sigil bot disable`).
3. **Inspect repository & workflow integrity:**
   - Check recent commits, branch/tag pushes, newly added deploy keys or webhooks, and any changes under `.github/workflows/`.
4. **Rotate and verify:**
   - Issue fresh, minimum-scope credentials from a clean host.
   - If host-level wrap keys (`SIGIL_ROOM_KEY_WRAP_KEY`, `SIGIL_ROOM_BOT_KEY_WRAP_KEY`) or connector tokens could be affected, rotate them and re-verify `npm run secret-scan`.
   - Record the incident timeline and rotation completion in the ops room (`#433`).
