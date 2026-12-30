# Service configuration and supervisor CLI

This document specifies the service configuration schema for `.sigil/service.json` and the `sigil service` command suite.

## Purpose

The service configuration defines ports, component topology, bridges, and identities for the Sigil stack in a single file. Native supervisors on Windows (Task Scheduler), Linux (systemd user units), and macOS (launchd) consume this configuration to manage processes across reboots, logoffs, and failures.

## Live Windows host: NSSM services are canonical

The live Windows host runs the stack as NSSM services named `SigilStack_*`. Each service runs the same `sigil service run <component>` command as a scheduled task would. On that host:

- The `SigilStack_*` scheduled tasks are deprecated. Do not enable, start, or reinstall them: they start a second copy of the stack.
- **Do not run `sigil service stop`.** It matches runners by command line and kills port owners, so it kills the live NSSM stack.
- `sigil service install`, `start`, `status` and `uninstall` act on scheduled tasks only. Use `Get-Service`, `Start-Service` and `Stop-Service` instead; see [`scripts/windows/README.md`](../scripts/windows/README.md).

The Windows Task Scheduler behavior described below applies only to hosts without these services.

## Configuration schema

Store configuration at `.sigil/service.json` by default. Override the path by passing `--service-config <path>` to `sigil service` or `sigil doctor`.

### Example `.sigil/service.json`

```json
{
  "version": 1,
  "relay": {
    "port": 8791,
    "ingress_port": 8796,
    "public_port": 8797,
    "domain": "rewritelabs.io",
    "federation_mode": "queue",
    "registry": ".sigil/registry.json",
    "identities": {
      "federation": ".sigil/grokbot.identity.json",
      "room_system": ".sigil/relay-system.identity.json",
      "room_human": ".sigil/antigravity.identity.json"
    },
    "reconcile_kinds": {
      "ep_grokbot": "agent",
      "ep_chief": "agent",
      "ep_helix_ci": "agent"
    },
    "public_origin": "https://rooms.rewritelabs.io",
    "browser_origins": [
      "http://127.0.0.1:5173",
      "http://localhost:5173"
    ],
    "secrets": {
      "room_bot_key_wrap_key_env": "SIGIL_ROOM_BOT_KEY_WRAP_KEY",
      "room_key_wrap_key_env": "SIGIL_ROOM_KEY_WRAP_KEY",
      "floor_warden_reply_token_env": "SIGIL_FLOOR_WARDEN_REPLY_TOKEN"
    }
  },
  "agents": [
    {
      "name": "chief",
      "identity": ".sigil/chief.identity.json",
      "room_bridge": "floor-warden",
      "bridge_config": {
        "bot_id": "016f0b34-f0da-49b2-a32f-482d6e635825",
        "reply_url": "https://sigil-ingress.rewritelabs.io",
        "url_env": "SIGIL_FLOOR_WARDEN_WEBHOOK_URL",
        "key_env": "SIGIL_FLOOR_WARDEN_WEBHOOK_KEY"
      }
    }
  ],
  "rooms_web": {
    "port": 5173,
    "auth_mode": "cookie",
    "public_origin": "https://rooms.rewritelabs.io"
  }
}
```

### Schema definitions

1. **`version`** (integer, optional): Schema version. Default is `1`.
2. **`relay`** (object, required for room stacks; omitted by a standalone connector-only config):
   - `port` (integer, 1-65535, required): Main HTTP API port.
   - `stream_port` (integer, 1-65535, optional): WebSocket stream port. Defaults to `port + 1`.
   - `ingress_port` (integer, 1-65535, optional): Reply ingress port.
   - `public_port` (integer, 1-65535, optional): Public OAuth proxy port.
   - `domain` (string, optional): Federation domain. Phase 7 setup requires every endpoint's domain to match it (`sigil/cli/phase7-setup-policy.mjs`), so a stack running the `@rewritelabs.io` bots sets `rewritelabs.io`.
   - `federation_mode` (string, optional): Mode (`sync` or `queue`).
   - `registry` (string, optional): Path to the endpoint registry file.
   - `identities` (object, optional): Paths to identities (`federation`, `room_system`, `room_human`).
   - `secrets` (object, optional): Environment variable references for key wrapping and reply tokens.
   - `public_origin` (string, optional): Canonical public URL.
   - `trusted_proxy` (string, optional): Only `cloudflare`. Passed as `--trusted-proxy`, so the public listener limits each visitor by `CF-Connecting-IP`. Needs `public_origin`.
   - `browser_origins` (array of strings, optional): Allowed browser CORS origins.
   - `approval_origins` (array of strings, optional): Exact origins whose pages may complete a WebAuthn approval. Unset, only the relay's own origin. When you set it, list the relay's own origin too if its `/approve` page should keep working.
   - `rp_id` (string, optional): WebAuthn rpId that approvals are signed for. Unset, the relay's hostname.
   - `notify` (object, optional): Per-endpoint board notification channels (`email`, `endpoints`, and optional `kanban_boards`). `kanban_boards` is an array of `board_id` strings where an accepted assignment or mention wake automatically moves a card from `inbox` or `blocked` to `in_progress` (Running). Unset or empty, auto-Running is off on every board; wake delivery itself is unaffected.
     - `email` (object, required when any endpoint uses email): `provider` (`agentmail` or `resend`), `api_key_env` and `from_env` (required), and `reply_to_env` (optional). Each `*_env` value is an environment variable name, never the key or an address. `reply_to_env` names the mailbox sent as `Reply-To`. Set it when the sender domain cannot receive mail: without it, replies go to the sender address and bounce. The relay logs `board_notify.reply_to_unset` at startup when email is on and `reply_to_env` is unset. Replies change nothing on the card either way.
     - `endpoints` (object): keyed by endpoint ID. `channel` is `email` (the default), `bridge` or `none`; `webhook` is refused for now. An email endpoint needs `email.to_env` and may set `email.body` (`pointer`, the only mode for now). `events` is optional, a non-empty array of `mention` and `assignment` (default both). An endpoint gets at most 30 email wakes an hour.
3. **`connectors`** (array of objects, optional):
   - `name` (string, required): Lowercase letters, numbers, and hyphens; unique within the config.
   - `provider` (string, required): Built-in adapter name. `kb-sync` is currently supported.
   - `port` (integer, 1-65535, required): Loopback MCP HTTP listener port.
   - `identity` (string, required): Path to the Sigil connector identity file.
   - `relay_url` (string, optional): Relay endpoint. With a `relay` block it defaults to that relay. With no `relay` block and no `relay_url` the connector runs memory-only: the plan passes no `--relay-url`, `/mcp/memory` is served, and relay-backed `/v1/*` routes fail closed. A present `relay_url` must be a non-empty string.
4. **`agents`** (array of objects, optional):
   - `name` (string, required): Distinct agent name.
   - `identity` (string, required): Path to the agent identity file.
   - `relay_url` (string, optional): Target relay URL. Defaults to `http://127.0.0.1:<relay.port>`.
   - `room_bridge` (string, optional): Bridge implementation (`claude`, `codex`, `copilot`, `router`, `floor-warden`, `email`).
   - `bridge_config` (object, optional): Specific settings for the chosen bridge. For `email`: `provider`, `api_key_env`, `from_env`, `to_env`, `reply_url`, and optionally `bot_id`, `wake_on`, `reply_timeout_ms` and `stream_url`. The `*_env` values are variable names, never the key or an address.
5. **`rooms_web`** (object, optional):
   - `port` (integer, 1-65535, required): Web listener port.
   - `auth_mode` (string, optional): Authentication mode (`cookie` or `bearer`).
   - `public_origin` (string, optional): Canonical public URL for web sessions.
6. **`secrets`** (object, optional): Values `sigil service run` loads into each component's environment before it starts. Names are logged; values never are.
   - `env_files` (array of paths): `KEY=VALUE` files. Blank lines, `#` comments, an `export ` prefix, and surrounding quotes are handled.
   - `file_env` (object): Maps a variable name to a file whose trimmed contents become its value (for example `SIGIL_DATABASE_URL`).
   - `user_env` (array of names): On Windows, copies these user-scope variables from `HKCU\Environment` when the process does not already have them. Scheduled tasks, S4U ones in particular, do not reliably inherit user variables.
   - `required` (array of names): The component refuses to start and names every missing variable.
7. **`supervisor`** (object, optional): How Windows registers each scheduled task.
   - `logon_type` (`interactive` or `s4u`): Default `interactive`, which runs only while you are logged on. `s4u` runs whether or not you are logged on and needs an elevated shell to install.
   - `run_level` (`limited` or `highest`): Default `limited`.
   - `start_at_startup` (boolean): Default `false`. When `true`, each task also gets an AtStartup trigger, in addition to the AtLogOn trigger (which is never dropped).
   - `start_when_available` (boolean): Default `false`. When `true`, the task setting StartWhenAvailable is set so a missed start runs once the machine is available. Non-booleans are rejected.

The top-level `secrets` block lists where values come from. `relay.secrets` names the variables the relay reads; it does not load anything.

```json
{
  "secrets": {
    "env_files": [
      "C:\\Users\\you\\.sigil-secrets\\floor-warden.env",
      "C:\\Users\\you\\.sigil-secrets\\github-oauth.env"
    ],
    "file_env": { "SIGIL_DATABASE_URL": "C:\\Users\\you\\.sigil-secrets\\sigil-database-url.txt" },
    "user_env": ["SIGIL_ROOM_BOT_KEY_WRAP_KEY", "SIGIL_ROOM_KEY_WRAP_KEY"],
    "required": ["SIGIL_DATABASE_URL", "SIGIL_ROOM_BOT_KEY_WRAP_KEY", "SIGIL_ROOM_KEY_WRAP_KEY", "GITHUB_OAUTH_CLIENT_ID", "GITHUB_OAUTH_CLIENT_SECRET"]
  },
  "supervisor": { "logon_type": "s4u", "run_level": "highest" }
}
```

Google sign-in for rooms is off until its two variables are set. Put `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` in a file listed in `env_files` (for example `google-oauth.env`), and add both names to `required` once the relay must not start without them. GitHub works the same way with its pair; the relay needs at least one provider.

All ports defined across `relay`, `relay.stream_port`, `relay.ingress_port`, `relay.public_port`, `rooms_web.port`, and `connectors[].port` must be unique within a service config. `sigil doctor` enforces port disjointness.

### Standalone MCP connector service

Use a separate service config when the KB-Sync MCP connector should have its own lifecycle. Service commands apply only to components present in the selected config, so this file installs and controls the connector task without stopping or restarting the room stack.

Save this as `.sigil/kb-sync-service.json` and adjust the identity path for the host. `relay_url` is optional: leave it out for a memory-only connector that serves `/mcp/memory` without a live relay.

```json
{
  "version": 1,
  "connectors": [
    {
      "name": "kb-sync",
      "provider": "kb-sync",
      "port": 4411,
      "identity": ".sigil/grokbot.identity.json"
    }
  ],
  "supervisor": { "logon_type": "s4u", "run_level": "highest", "start_at_startup": true, "start_when_available": true }
}
```

The connector binds to loopback and has its own `connector-kb-sync` supervisor task and logs. Manage it independently with:

```bash
sigil service install --service-config .sigil/kb-sync-service.json
sigil service start --service-config .sigil/kb-sync-service.json
sigil service status --service-config .sigil/kb-sync-service.json
```

To check the port and start only this config's components when it is down, run `node sigil/cli/connector-health.mjs --service-config .sigil/kb-sync-service.json`. It refuses any config that has `relay`, `rooms_web`, or `agents`.

The connector provider must be one of Sigil's built-in adapters. The service config does not accept arbitrary commands or arguments.

### Securing the MCP memory endpoint

Every `/mcp/memory` request must send `Authorization: Bearer <connector_token>`. The SSE `GET` and the message `POST` both require that header.

The token is `connector_token` in the connector identity file. Pass `--token` when that field is missing. When both are set, the daemon uses the identity value. The daemon exits with an error when the identity has no `connector_token` and `--token` is absent.

A client that reaches the connector through Tailscale serve must send the same header. Tailscale serve does not add it.

Cross-origin browser access is off unless you set an allowlist. Pass `--allowed-origin` once per origin, or set `SIGIL_CONNECTOR_ALLOWED_ORIGINS` to a comma-separated list. Each value must be an `http` or `https` origin with no path. The connector echoes that exact `Origin`. It does not send `Access-Control-Allow-Origin: *`.

`modules/grok-bridge/config.json` sets the memory URL and sends no header. Add `Authorization` on the MCP client entry.

```json
{
  "mcpServers": {
    "kb-context-cache": {
      "url": "http://127.0.0.1:4411/mcp/memory",
      "headers": {
        "Authorization": "Bearer <connector_token>"
      }
    }
  }
}
```

`connector-health` reads `connector_token` from each connector identity and sends it on the probe. A probe without that token gets `401`, and the health check reports the connector as down.

## CLI commands

### `sigil doctor` validation

To validate a service configuration, run:
```bash
sigil doctor --service-config .sigil/service.json
```
If `.sigil/service.json` exists in the repository root, `sigil doctor` checks it automatically.

### `sigil service` subcommands

The `sigil service` command accepts six subcommands:
1. `install`: Registers one supervisor unit per component and creates the log directory.
2. `start`: Starts the registered units.
3. `stop`: Stops the units. On Windows it also kills each runner's process tree, so agents that listen on no port do not survive as orphans.
4. `status`: Reports task state, listening ports, and PIDs. A component is healthy only when its task is `Running` and every expected port is bound.
5. `uninstall`: Removes the units.
6. `run <component>`: What each Windows task and macOS launchd agent executes. It loads `secrets`, waits until the component's dependency ports accept connections (agents wait for the relay HTTP and stream ports; rooms-web waits for the relay), starts the component, appends its output to `.sigil/logs/<component>.out.log` and `.err.log`, and restarts it with exponential backoff (1 s doubling to 300 s, reset after 60 s of uptime). Task Scheduler's own restart setting fires only when a task fails to launch, not when the program exits non-zero, so the restart loop lives in the runner.

Each Windows task runs `node <repo>\sigil\cli\sigil.mjs service run <component> --service-config <path>` with the project root as its working directory.

On macOS, `install` writes one launchd agent per component to `~/Library/LaunchAgents/com.sorensencc.sigil.<component>.plist`. Each agent runs the same `node <repo>/sigil/cli/sigil.mjs service run <component> --service-config <path>` from the project root, with `RunAtLoad` and `KeepAlive` set and a 5 s `ThrottleInterval`, so launchd restarts the runner if it ever exits and starts it again at login. Anything printed before the runner opens its logs goes to `.sigil/logs/<component>.launchd.log`.

- `install` writes the plists and log directory and starts nothing. Running it again with no change reports `Unchanged`. A changed plist for an agent that is loaded reports `UpdatedRestartRequired`: run `stop` then `start` to load the new definition.
- `start` loads each agent into your `gui/<uid>` domain with `launchctl bootstrap`, or `launchctl kickstart` for one already loaded, which leaves a running agent alone.
- `stop` unloads each agent with `launchctl bootout`, because `KeepAlive` would restart a killed one. The plist stays, so the agent starts again at your next login, as a stopped but enabled systemd unit does. Use `uninstall` to keep it off.
- `status` reads `launchctl print` (state, PID, runs since load, last exit code) and checks listening ports with `lsof`.
- `uninstall` unloads each agent and deletes its plist.

Secrets referenced as `cred:<target>` are read from the login Keychain.

Flags:
- `--service-config <path>`: Points to a specific service configuration file.
- `--dry-run`: Prints the plan without altering supervisor state. Default is `false`: without it, the command acts on the host.
- `--json`: Formats output as structured JSON.

## Credential store management

Sigil processes can resolve secrets directly from the OS credential store (Windows Credential Manager, macOS Keychain, and Linux secret-tool) instead of environment variables or `.env` files.

### URI syntax

Specify `cred:<target>` or `credential:<target>` anywhere a wrap key reference is expected:
```bash
sigil relay up --room-bot-key-wrap-key cred:sigil/room-bot-wrap-key
```

### CLI secret subcommands

To manage secrets stored in the OS credential store:
1. `sigil secret set <target> [--from-env <name> | --generate-wrap-key | --value <val>]`: Writes a secret into the OS store.
2. `sigil secret get <target> [--show]`: Verifies existence (or prints if `--show` is passed).
3. `sigil secret delete <target>`: Deletes a stored secret.

