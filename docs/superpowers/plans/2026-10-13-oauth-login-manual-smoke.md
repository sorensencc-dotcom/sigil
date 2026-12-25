# OAuth login manual smoke checklist

Run this once against real GitHub before you hand a link to a guest. The automated e2e (`sigil/integration/oauth-login.e2e.test.mjs`) covers the topology with a fake GitHub; this checklist covers what only the real provider and a real phone can prove.

Spec: `docs/superpowers/specs/2026-10-11-sigil-rooms-third-party-login-design.md`.

## Prerequisites

- A Postgres relay already running rooms with `--room-human-identity` and `--room-key-wrap-key` (see README "Multi-human rooms").
- A dedicated hostname on your tailnet with HTTPS (for example `rooms.<tailnet>.ts.net`). Cookies use the `__Host-` prefix, so a path prefix on a shared hostname does not work.
- A built web client: `npm run build` in `packages/sigil-rooms-web`.
- A second GitHub account (or a friend) to act as the guest, and a phone on the tailnet.

## Steps

1. Create a GitHub OAuth App (Settings, Developer settings, OAuth Apps).
   - Homepage URL: `https://<hostname>`.
   - Authorization callback URL: `https://<hostname>/v1/auth/oauth/github/callback`.
   - Open item 1: if GitHub rejects the tailnet hostname, record the failure here and fall back to a domain you own that resolves to the same proxy. Write the domain you used: `____________`.
2. Export the credentials in the shell that starts the relay.
   ```bash
   export GITHUB_OAUTH_CLIENT_ID=<client id>
   export GITHUB_OAUTH_CLIENT_SECRET=<client secret>
   ```
3. Start the relay with the public origin.
   ```bash
   sigil relay up --port 7777 --database-url "$SIGIL_DATABASE_URL" \
     --public-origin https://<hostname> \
     --room-human-identity .sigil/<you>.identity.json \
     --room-key-wrap-key SIGIL_WRAP_KEY \
     --room-system-identity .sigil/relay_system.identity.json
   ```
   Expect the startup output to print `Public origin`, `Cookie-only listener: 127.0.0.1:<port>`, and the proxy table. Note the cookie-only port (default `--port` plus 2).
4. Start the static server in cookie mode.
   ```bash
   node packages/sigil-rooms-web/bin/sigil-rooms-web.mjs --auth-mode cookie --public-origin https://<hostname> --port 5173
   ```
5. Publish the two upstreams behind one hostname with the proxy table the relay printed. For Tailscale (adapt the flags to your installed version):
   ```bash
   tailscale serve --bg --https=443 --set-path /v1 http://127.0.0.1:<public-port>/v1
   tailscale serve --bg --https=443 --set-path / http://127.0.0.1:5173
   ```
   Confirm `Set-Cookie`, `Origin`, and `Host` pass through unchanged (Tailscale does by default; another proxy may not). `/v1/stream` WebSocket upgrades must go to the same upstream as `/v1/*`.
6. Open item 4: confirm `api.github.com` is reachable from the operator machine (unauthenticated calls are limited to 60 an hour).
   ```bash
   curl -s https://api.github.com/users/<your-login> | head -5
   ```
7. Create your own login invite (valid 10 minutes, pinned to your human).
   ```bash
   sigil relay invite create --self --provider github --login <your-github-login> \
     --identity .sigil/<you>.identity.json --database-url "$SIGIL_DATABASE_URL" --public-origin https://<hostname>
   ```
8. Open the printed `https://<hostname>/invite#<token>` link on your phone over the tailnet. Check:
   - [ ] The address bar loses the `#<token>` fragment right after the page loads.
   - [ ] Continue with GitHub goes to github.com, then back to the rooms list signed in.
   - [ ] The operator-only controls (new room, roster controls) are visible.
   - [ ] Reloading the page keeps you signed in.
9. Create a room, then invite a guest.
   ```bash
   sigil relay invite create --name Guest --room <room_id>:member \
     --identity .sigil/<you>.identity.json --database-url "$SIGIL_DATABASE_URL" --public-origin https://<hostname>
   ```
10. Send the link to the guest. Check on the guest's device:
    - [ ] Login completes and shows only the invited room.
    - [ ] The operator-only controls are absent.
    - [ ] The guest posts a message and you see it on your phone without a reload.
    - [ ] Using the same link a second time fails with the "invite expired" message.
11. Revoke an unused invite.
    ```bash
    sigil relay invite create --name Spare --room <room_id>:member ...   # note the invite_id
    sigil relay invite revoke <invite_id> --identity .sigil/<you>.identity.json --database-url "$SIGIL_DATABASE_URL"
    sigil relay invite list --database-url "$SIGIL_DATABASE_URL"
    ```
    - [ ] The link now fails, and `list` shows the invite as revoked.
12. With the guest's tab still open, revoke the guest identity.
    ```bash
    sigil relay identity revoke --provider github --login <guest-github-login> \
      --identity .sigil/<you>.identity.json --database-url "$SIGIL_DATABASE_URL"
    ```
    - [ ] The guest's open tab drops its live connection within a few seconds and the next action returns to the login page.
    - [ ] The guest cannot log back in without a new invite.
13. Log out on your phone.
    - [ ] The live connection closes and a reload shows the login page.

## Record

| Item | Result |
| :--- | :--- |
| Open item 1: GitHub accepted the tailnet hostname callback | |
| Fallback domain, if any | |
| Open item 4: `api.github.com` reachable, rate limit seen | |
| Proxy used and whether Origin, Host, and `Set-Cookie` passed through | |
| Anything that behaved differently from the steps above | |

## Known limits worth knowing before you share a link

- A targeted invite (`--human <human_id>`) that reactivates a previously revoked identity is consumed, but it adds no rooms. Add rooms afterward with `sigil human add-to-room`.
- Sessions expire after 7 days idle or 7 days absolute, whichever comes first.

## Google (after #434)

This proves Google sign-in on the live relay, ending with an invitee who has no GitHub account. Run it on the relay host, in order.

Values used below:

| What | Value |
| :--- | :--- |
| Public origin | `https://rooms.rewritelabs.io` |
| Authorized redirect URI | `https://rooms.rewritelabs.io/v1/auth/oauth/google/callback` |
| Scopes | `openid`, `email`, `profile` |
| Variables | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` |
| Public port on loopback | `8797` (`relay.public_port` in `.sigil/service.json`) |

### A. Create the Google OAuth client

In the [Google Auth Platform](https://console.developers.google.com/auth/overview) console, pick or create a project.

1. **Branding:** app name `Sigil rooms`, your support email, your contact email.
2. **Audience:** user type **External**. Publishing status **Testing** is enough for this test: Google does not require a test-user list when an app asks only for name, email and profile ([Manage App Audience](https://support.google.com/cloud/answer/15549945)). Do not pick Internal or Personal; both refuse other accounts.
3. **Data Access:** add only `openid`, `.../auth/userinfo.email` and `.../auth/userinfo.profile`.
4. **Clients, Create client:** application type **Web application**, name `sigil-rooms-relay`, no Authorized JavaScript origins, and the one Authorized redirect URI from the table, exactly (no trailing slash).
5. Copy the client ID and client secret now. Google may not show the secret again.

### B. Give the relay the two variables

1. Create `%USERPROFILE%\.sigil-secrets\google-oauth.env` with two lines, `GOOGLE_OAUTH_CLIENT_ID=...` and `GOOGLE_OAUTH_CLIENT_SECRET=...`. Never commit it or paste it into a chat or issue.
2. In `.sigil/service.json`, add that file's full path to `secrets.env_files`, and both names to `secrets.required`. The relay refuses to start if a listed file is missing, so create the file first.
3. Restart from an Administrator PowerShell in the live checkout:
   ```powershell
   node bin\sigil.mjs service stop
   Get-NetTCPConnection -State Listen -LocalPort 8791,8797 -ErrorAction SilentlyContinue
   ```
   If a port is still listening, the old process survived the stop: `Stop-Process -Id <OwningProcess> -Force`. Then:
   ```powershell
   node bin\sigil.mjs service start
   curl.exe http://127.0.0.1:8797/v1/auth/providers
   ```
   - Success: `{"providers":[{"name":"google","label":"Google"},{"name":"github","label":"GitHub"}],"passkeys":true}`.
   - Failure: only `github` means the relay did not load the file. No answer means the relay did not start; read its error log (`service status` prints the last error). `GOOGLE_OAUTH_CLIENT_SECRET is required when ...` means one line is missing or misnamed.

   Use the loopback URL. The public URL answers with the edge login, not the relay.

### C. Let the invitee through the edge login

Cloudflare Access sits in front of `rooms.rewritelabs.io`, so a person it does not admit never reaches Sigil's sign-in page. In Cloudflare Zero Trust, Access, Applications, open the rooms application:

1. Add an **Allow** policy that includes the invitee's email address.
2. Under its login methods, enable **One-time PIN** as well, and turn off instant redirect to a single provider. An invitee has no account in your Cloudflare team.

The invitee then signs in twice: the Cloudflare email code, then Google. Removing Access from the hostname would avoid that, but it exposes the relay's public listener to the internet with Sigil's sign-in as the only gate; that is a separate decision.

### D. Prove the client with your own account first

In a PowerShell in the live checkout:

```powershell
$env:SIGIL_DATABASE_URL = (Get-Content "$env:USERPROFILE\.sigil-secrets\sigil-database-url.txt" -Raw).Trim()
$id = "<path of relay.identities.room_human in .sigil\service.json>"
$origin = "https://rooms.rewritelabs.io"
```

1. `node bin\sigil.mjs relay invite create --self --provider google --email <your Google address> --identity $id --public-origin $origin` (the link lasts 10 minutes).
2. Open the link, choose **Continue with Google**, pick **a different** Google account first. Success: the sign-in page says "Sign-in was not completed" (`/login?error=denied`), and `node bin\sigil.mjs relay invite list` still shows the invite `open`.
3. Open the same link again and pick your own account. Success: you land in your rooms as the same person as with GitHub (same rooms, Create room visible).

### E. Invitee test (no GitHub account)

1. Open the room you want to share. Its id is the `room=` value in the address bar.
2. `node bin\sigil.mjs relay invite create --name <their name> --room <room_id>:member --identity $id --public-origin $origin`. The link is printed once, works once, and lasts 24 hours.
3. Send the invitee these steps:
   1. In a private window, open `https://rooms.rewritelabs.io`. Enter your email, then the code Cloudflare emails you. You now see a sign-in page.
   2. In the same window, paste the invite link. Choose **Continue with Google** and pick your account.
   3. Send a message in the room.

   They clear Cloudflare first because the invite token is in the link's `#` part, which a trip through another login page can drop.

Check each, and record it on #434:

- [ ] The invitee lands in the rooms list and sees only the invited room.
- [ ] No New room button and no roster controls for them.
- [ ] You see their message without a reload, and they see your reply.
- [ ] They sign out, sign in again with Google and no invite, and land in the same room.
- [ ] Opening the used link again says the invite is no longer valid.

| What the invitee sees | Cause |
| :--- | :--- |
| Cloudflare refuses them or sends no code | Their address is not in the Allow policy, or One-time PIN is off (step C) |
| Only **Continue with GitHub** | The relay has no Google variables (step B), or they opened an old tab |
| Google `redirect_uri_mismatch` | The redirect URI differs from the table (step A4) |
| Google `org_internal` or `client_user_mismatch` | Audience is not External (step A2) |
| "The sign-in service could not complete the sign-in" | Wrong client secret, or an unverified Google email; the relay logs `oauth.provider_failed` |
| "An invite link is required to sign in" | The invite link was not the last thing opened (step E3) |
| "That invite link is no longer valid" | Used, expired or revoked; create a new one |

### F. Take the guest out again

1. The guest opens `https://rooms.rewritelabs.io/v1/auth/me` while signed in and sends you the `human_id`.
2. `node bin\sigil.mjs relay identity revoke --provider google --human <human_id> --identity $id`. Success: `revoked google identity ...`, and their open tab drops. This removes the Google sign-in only. If they added a passkey or another provider, they can still sign in with it (a current CLI prints a warning).
3. To lock the person out completely: `node bin\sigil.mjs human suspend <human_id> --identity $id`.
4. Remove their address from the Cloudflare Access policy.


## Passkeys (after #434)

Run these on the real hostname with a phone and a computer. Passkeys need no setup: they work once the relay has migration 050 and the rebuilt web client.

1. Sign in with GitHub or Google, open Settings, "Sign-in methods", type a name such as "Laptop", and choose Add a passkey. Approve with the device's lock (fingerprint, face or PIN). Expect "Passkey added" and a "Passkey (Laptop)" row.
2. Sign out, then choose Sign in with a passkey on the sign-in page. Expect the device to offer that passkey with no user name typed, and to land in your rooms as the same person.
3. Repeat step 2 on the phone with a passkey synced from the same account (iCloud Keychain or Google Password Manager), or add one on the phone first. Expect the same.
4. Wait more than 5 minutes after signing in, open Settings, and choose Confirm with a passkey. Expect Add and Remove to unlock without leaving the page.
5. Remove the passkey in Settings while another browser is signed in with it. Expect that browser's session to end, and Sign in with a passkey to refuse that passkey afterwards.
6. Open an invite link. Expect only the provider buttons: an invite still goes through a provider.
