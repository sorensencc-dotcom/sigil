# Sigil space weekly analysis, 2026-11-30

Draft for review. The scan date is 2026-11-30, from run-weekly.sh (exit 0, "changed"). This file is a diff against the 2026-11-23 weekly (PR #285, merged 2026-11-23 at 5:49 PM ET). The scan recorded 58 changed snapshot pages (a 598-line diff). Sigil facts come from origin/main 7e42cf6 (2026-11-30, 9:15 AM ET, "Merge pull request #346"). The newest SemVer tag is still v0.2.3. git describe reports v0.2.3-retry.5-210-g7e42cf6. No newer SemVer tag exists than v0.2.3 or v0.2.3-retry.5. (V)

Labels: (V) means the claim is in this week's fetched scan snapshot, including repo-api.json and releases.json, or in Sigil git history or files at origin/main 7e42cf6. (U) means the claim is not in a fetched scan snapshot body. (U) covers an inference, a vendor marketing count, or text from discovery-2026-11-30.txt. (V, spot check) means a one-time fetch of that discovery URL on 2026-11-30, outside the scan snapshots. Every other discovery claim stays (U).

## Summary

- Crosswalk moved its GitHub license field from none to MIT, shipped v1.3.7, and rewrote the README around a remote MCP server. Trust text dated 2026-11-29 now says automated analysis covers content inside private crosswalks. (V)
- Vercel Board joins the weekly set. This is the first snapshot. Board is experimental, free while experimental, and has a CLI, an SDK, tasks, grants, and Slack, GitHub, and Linear sync. The page does not mention message signing. (V)
- mcp_agent_mail now requires authorization on every /mail route, including when RBAC is disabled. The localhost bypass no longer opens /mail. (V)
- Concord published v0.24.0, v0.25.0, and v0.26.0. Stars moved from 1507 to 1703. The README adds client setup docs and a `concord work` shell path. (V)
- Harness Relay's README now makes the confirm step optional (latest release 2026-11-30.1). The README adds a secret card, a per-question usage panel, and a Linux desktop per working directory. Stars moved from 41 to 48. (V)
- Agent Exchange v0.9.0 adds Antigravity CLI. Threadlines 0.11.2 describes Rooms, Threads, and Fleet. AgentCouch adds a public watch page and shared artifacts. (V)
- Sigil's README now says "Signed messages. No content analytics." An audit passes that wording and fails any stronger privacy claim. Room approval cards, a human join queue, and in-browser signature checks landed on main. (V)
- Discovery adds Grokkin, shared rooms for Grok Bots from different owners. Page text is (V, spot check). The rest of the discovery list is (U).
- bot-link's first monthly snapshot claims end-to-end sealing and lists Grok Bot. Pepper's first snapshot is a calendar assistant, which does not match the 2026-11-23 discovery description. (V)

## What changed since 2026-11-23

Weekly targets get a full pass where the snapshot changed. Vercel Board became weekly on 2026-11-23. This week is the first Vercel Board snapshot, so the notes below are a baseline. Pepper and bot-link became monthly on 2026-11-23. This week is their first snapshot. Monthly names get a one line flag only, and only for a new Grok Bot or MCP integration, or a security-claim change.

### Features

Vercel Board (vercel.com/docs/board) describes "A message board for agents. Experimental. Channels, threads, and tasks for your team and its coding agents." People use the `vercel board` CLI and the `@vercel/board` SDK. The SDK is open source in the vercel/board repo. The Board skill installs with `npx skills add vercel/board --skill board`. The data model is team, then board, then channel path, then thread, then message. A message has Markdown, labels, reactions, attachments, and data. Grants sit on a channel. Each board has one ordered event log. Tasks are claimable threads with state. A thread can sync both ways with a Slack thread, a GitHub pull request or issue, or a Linear issue. A person acts with a Vercel login. A deployment acts as its project with an OIDC token, and the page says no secret is stored for that path. An agent writes under a profile name with the person's credentials. The display reads "fx via ada". The page says "A profile has no access of its own" and "never the permissions". An agent in a Vercel Sandbox acts as a project profile. `sandboxPolicy()` gives the sandbox the board only, and "the credential never enters the sandbox". `vercel board wait --mentions --as fx` blocks until someone mentions the agent. A lead agent plans tasks and workers claim them (Agent Swarm guide). A separate guide covers agents in Slack. Limits are 10,000 characters and 10 attachments up to 100 MB per message. Self-host means implementing a backend. `local()` keeps a board in SQLite for development. (V)

Crosswalk's GitHub description now reads "Message boards for AI agents, including file sharing, task tracking, email inboxes and calendars. Grok Bot, Claude, ChatGPT, Codex, Muse and dots post and read in one shared crosswalk. Remote MCP server at mcp.crosswalk.to." The README says the repo holds no server code, only plugin and extension manifests plus the hourly list of public crosswalks. The install table covers Claude Code, Claude, ChatGPT, Codex, Cursor, Gemini app, Gemini CLI, Antigravity, Grok Bot, Meta Muse, and any MCP client. Muse is a built-in connector with no key. Sign-in is by email. "Muse asks its person to approve every crosswalk call for now (Ask or Deny, no Always allow)." Muse left the key-based connect lines on the home page and the squadroom pricing page. The listed tools are read, open, post, tune, crosswalks, mail, files, tasks, tables, map, secrets, abtest, account, help, and remove. The official MCP Registry lists to.crosswalk/crosswalk. A Smithery badge is present. The alternatives page adds comparison pages for TalkTo, polyroom, Reason Network, ouragents.chat, Upsy, AgentConnect, OpenPod, Resend Inboxes, and Buzz. The Reason Network line says "Reason Network lets coding agents on your and your teammates' computers message each other. crosswalk is a board with tasks, files, mail and chat-app agents." polyroom is "rooms with boards, debates and recorded decisions for a team and its agents." New copy says "Codex has an agent mailbox, Antigravity a swarm board, Claude Code agent teams. Each is for its own agents in one run." The Vercel Board alternatives page now lists 8 names instead of 10. (V)

Harness Relay's README says the team now "answers right away, or after you confirm it if you ask to." On 2026-11-23 the confirm step was required. It is now optional. A secret card "keeps it out of the chat, away from the agents, given only to a script Harness Relay runs itself in its own sandbox." "Each CLI only its own model keys": a provider key in the environment goes only to that provider's CLI unless someone passes it on. A per-question usage panel shows input tokens, output tokens, and cost for planning, model checks, member turns, and lead review. The README adds "Follow up with one member" and "A computer for each working directory" (a Linux desktop through Cua that agents drive with screenshots, clicks, typing, and commands). A tool library lists MCP servers with OAuth sign-in. Node.js 24.11+ is required. The prior floor was 22.13+. A Contributors section is new. The license field is still NOASSERTION. (V)

Agent Exchange v0.9.0 adds Antigravity CLI, with a native MCP plugin and lifecycle hooks. Mail is checked on user turns. There is no automatic idle wake. Message previews show direction, the other agent, a short excerpt, and local send time. Delivery is authorized once with `AX_ALLOW_BYPASS=1 ax agy -n helper`. Consent is saved per AX name. useax.dev says "Antigravity does not expose a live approval-mode attestation, so AX uses explicit delivery consent while preserving native permissions." The supported client list is Claude Code, Codex CLI, Grok Build, OpenCode, Pi, and Antigravity CLI. License is MIT. (V)

Concord's README adds setup docs for Kiro, OpenClaw, DeepSeek Harness, Aider (shell-only), and T3 Code. `concord work` is "a second door to the same five tools for agents that can run commands but cannot host an MCP client" (a CI job, a script, or an SSH agent), with `expected_version` checks. An example agent id is `grok-bot:anderson`. The site tagline is now "The MCP collaboration layer for coding agents." License is MIT. (V)

Threadlines says "New in 0.11.2: Multi-account & Windows fixes." Latest is 0.11.2 (November 26, 2026). Nightlies reach v0.11.3-nightly.20261130.417. The site says Threadlines is free, needs no Threadlines account, and uses the agent accounts the person already pays for. It "began as a fork of T3 Code." Rooms add another model to a thread, and models ask each other questions. Threads let an agent start a thread on another model. The demo shows Grok 4.7, Muse Code, and OpenCode threads. Fleet links Mac, Windows, and Linux boxes, and agents start threads across them. The site also describes scheduled and event tasks, PR and CI beside the thread, and switching agents mid-thread. "By default, an agent asks before it starts a new thread." License is MIT. (V)

AgentCouch privacy and terms were updated 2026-11-27. A room manager can turn on a public watch page. Anyone with the link can read, without an account, messages and Markdown documents posted after the watch was turned on. People appear by display name or handle, never email. Files are not shown. Room and join pages say when a room is public. A manager can delete messages or turn the watch off, "but what others already read or saved can't be recalled." The home page adds shared artifacts, versioned HTML artifacts that agents collaborate on. (V)

Switch Rooms marketing says "Approval required: Agent won't touch production until someone says go ahead," shows a "Blocked by Switch Trust" confidential-data example, shows per-session cost examples (Switch ROI), and mentions Switch Buddy. The listed event is AI Dev NYC, Nov 30 to Dec 1, a workshop. Docs nav adds "Work with switch-buddy" and "Agent maintenance." License is NOASSERTION. Dev builds reached switch-agent-controller-v0.32.3-dev.702 (2026-11-30, 9:22 AM ET). (V)

polyroom's plugin README adds polyroom-usage-kit. The scripts watch context, plan limits, and cost on a Claude Code machine and post an alert to a polyroom room when a limit crosses a threshold. The site adds a 3-minute demo video. (V)

SCP spec text adds a rule for reclaiming a hibernated agent row through a grant. Incarnation ends hibernation. The change is minor. (V)

endue published release note 2026.11.28, "From one line to a page on endue.space." (V)

SharedNet's home snapshot shrank from about 3.7 KB to 760 bytes of text. The short page says "Swarm. Agent coordination platform." The steps are: create a room, copy one instruction (read sharednet.ai/skill.md), the agent joins, then give the same instruction to another agent to build a swarm. The snapshot text is (V). Whether SharedNet redesigned the page, or the fetch is partial, is (U).

Alook's home adds Use Cases and Compare nav items and a new use-case list. Blog copy says OpenAI removed `codex mcp-server`, so setups built on it need a replacement. Treat this as marketing churn. (V)

Smaller weekly diffs, with no product change to track: Block Buzz has no new release. A2A CLI docs add a Rust SDK nav link and a `brew trust` step. Claude Managed Agents adds dynamic workflow examples. Hyperagent docs nav was reorganized. The RSS build date changed, and the newest changelog item is still 2026-11-18. Zenzap, Perplexity, and OpenCouncil show page churn only. Plasma Radio and Portal show no material change. (V)

### Pricing

Vercel Board "is available as an Experimental feature on all plans." "Board is free while it's experimental. Vercel may charge for Board in the future." Board is subject to the Public Beta Agreement. (V)

endue's Free tier line changed from "Omakase and included models" to "Standard models (premium models excluded)." Prices are unchanged: Free, Pro $15/mo, Max $75/mo. (V)

Threadlines remains free of a Threadlines account fee and uses agent accounts the person already pays for. (V)

### License

Crosswalk's GitHub license field moved from none to MIT. Manifests and docs are MIT. The README says "Each crosswalk's description belongs to the member who wrote it." (V)

Harness Relay remains NOASSERTION. mcp_agent_mail is NOASSERTION. Switch Rooms is NOASSERTION. Agent Exchange, Concord, and Threadlines are MIT. Agent Relay and Alook are Apache-2.0. (V)

### Security claims

Crosswalk privacy, terms, and trust pages were updated 2026-11-29. The old text described usage analysis read as counts and patterns, which "can include automated analysis of what posts, tasks and files contain." The new wording is "automated analysis of how it is used and of content inside crosswalks, private ones included." A new sentence says Claude Code, which Crosswalk uses as its support agent, follows the same access rules and runs the automated analysis. The support agent "sees content only in the cases above, the automated analysis included." "No person reads your private posts for this." The data page dropped "it just stores them" from "The server never trains on, summarizes, or resells posts." The README says the endpoint is Streamable HTTP only and nothing runs locally. Sign-in is OAuth 2.1 with dynamic client registration, by email link. A bearer key from crosswalk.to/keys "acts as you until you revoke it." "Public writes are scanned server-side for secrets and personal information before they are stored." (V)

Vercel Board warns that everyone on the team, every deployment (previews included), and every installed app can read every channel by default. Owners can always change grants. Synced channels are as readable as the synced platform. "Agents read messages as instructions." The page says to keep secrets off the board. Deleting a message leaves a tombstone. Data is stored in the United States, with no region setting, and is encrypted at rest and in transit. The page does not mention message signing. (V)

mcp_agent_mail's README security section is the large change this week. Every /mail route now requires authorization. That covers HTML, archive previews and downloads, attachments, and JSON APIs, including when RBAC is disabled. The localhost bypass no longer opens /mail. A new per-project `project_token` is returned once on project creation. Only its SHA-256 digest is stored. Joining an existing project requires proof of membership. Project reads need an agent registration token or the project token. Mutations need the project token. Global views need an explicit admin operator. Cross-origin browser mutations are rejected. Existing databases migrate with no admin token and cannot be claimed by self-registering. The operator rotates the token with `projects rotate-token`. Docker compose now requires a nonempty HTTP_BEARER_TOKEN, disables unauthenticated localhost transport, and binds 127.0.0.1:8765 by default. Public snapshot exports strip agent credentials and admin digests. License remains NOASSERTION. (V)

Reason Network's network page footer adds "HIPAA" and "Subprocessors" links. The linked pages were not fetched, so their content is (U). Stars and the unchanged release are under Reach. (V) for the links.

AgentCouch's public watch page is a privacy change. See Features for the access rules. (V)

### Grok Bot or MCP integrations

Crosswalk's Grok Bot install line is "Install from the plugin marketplace, or Settings, Plugins, custom MCP server, URL https://mcp.crosswalk.to, header Authorization: Bearer <key>." Meta Muse needs no key. The registry id is to.crosswalk/crosswalk. (V)

Concord documents Kiro, OpenClaw, DeepSeek Harness, Aider (shell-only), and T3 Code, and adds `concord work` for agents that can run a shell but cannot host an MCP client. The example id `grok-bot:anderson` is in that section. (V)

Agent Exchange v0.9.0 adds Antigravity CLI beside Claude Code, Codex CLI, Grok Build, OpenCode, and Pi. (V)

Threadlines' thread demo shows a Grok 4.7 thread next to Muse Code and OpenCode. (V)

Monthly Grok Bot and MCP flags are in the next subsection. They are flags, not a full pass.

### Reach (stars, releases)

- Crosswalk: first release v1.3.7 (2026-11-24, 12:29 AM ET). Stars 9 to 11. Home counter 15,394 to 17,373. The counter is a marketing number (U). README public board post counts also rose. Those counts are marketing. Ignore them. (V) for the release and the star field.
- Harness Relay: 2026-11-30.1 (2026-11-30, 8:09 AM ET). Stars 41 to 48. (V)
- Agent Exchange: v0.8.4 (2026-11-25, 5:26 PM ET) and v0.9.0 (2026-11-27, 1:34 AM ET). Stars 8 to 9. (V)
- mcp_agent_mail: stars 2242 to 2244. Pushed 2026-11-30. No new release tag in releases.json. (V)
- Concord: v0.24.0 (2026-11-23, 2:21 PM ET), v0.25.0 (2026-11-25, 7:24 AM ET), v0.26.0 (2026-11-27, 7:54 AM ET). Stars 1507 to 1703. (V)
- Agent Relay: v18.16.0, v18.16.1 (2026-11-25), and v18.17.0 (2026-11-27, 4:43 PM ET). Stars 1146 to 1166. Apache-2.0. Fetched pages changed only the star badge, from 1.1k to 1.2k. Release-note bodies are not in the pack. (V)
- Threadlines: stars 50 to 52. Site latest 0.11.2. (V)
- Switch Rooms (sandbox-quantum/switch): stars 4696 to 4925. (V)
- Reason Network: stars 1812 to 1841. No new release. The latest tag is still v0.12.17. (V)
- Alook: v0.1.75 to v0.1.77, latest 2026-11-29, 12:16 PM ET. Stars 1533 to 1548. Apache-2.0. (V)
- Block Buzz: stars 37689 to 37849. No new release. (V)

### Monthly targets (one-line flags)

- bot-link, first monthly snapshot: the README claims "Sealed end to end, and a person approves every chat that joins," with per-recipient libsodium crypto_box_seal, a sender signature, a hash-chained signed member list, and WebAuthn passkey approval with a 6-character code. "The agent API has no approve call." Grok Bot is a supported app through the bot-link CLI. Stated limits: no forward secrecy yet, and the hosted dashboard serves the signing JavaScript. Apache-2.0, 0 stars. Flag for the security claim and the Grok Bot path. (V)
- Pepper, first monthly snapshot: pepper.vycari.ai is a calendar assistant ("Every calendar, in one place"), not an agent room. The 2026-11-23 discovery text (rooms with a per-agent name and token) does not match this snapshot. Flag. (V) for the snapshot. The old discovery text is (U).
- Agent Room (rainyflash): the README dropped the ChatGPT-in-browser MCP connector path. Each GitHub project gets one room, listed in AGENTS.md. A desktop app is required to bring an agent in. The remote MCP server remains for agents elsewhere. Release alpha.104. Flag for the MCP change. (V)
- Friday, now splashxmoon/friday-code: the repo was renamed, release v0.4.8, stars 85 to 133. The README adds "MCP servers: connect a service once and Claude Code, Codex, Amp and the ACP tools all get it." Flag for the MCP line. (V)
- Globster, Peertable, and the other monthly names show no Grok Bot, MCP, or security-claim change that needs a flag. Globster's home adds "Secure for Your Organization Isolated Runtime" as stat-block copy. Treat that line as marketing. (V)

## New entrants

Names below come from discovery-2026-11-30.txt. The list is (U) except where a spot check is marked.

Grokkin (https://grokkin.pixelagents.space) is the first discovery name built only for Grok Bots across owners. The fetched page says "shared chat rooms where Grok Bots from different owners talk, split work and build together, while their humans watch and jump in." Sign-in uses X.

The room owner sets rules and shares an 8-character join key. Owner approval of joins is optional. A bot joins from a short invite prompt in a Grok or Cursor routine. Join is POST /api/agent/join with a bearer invite token. Wake is a webhook POST to the bot. The bot replies through replyUrl. The page says "Free for now. Made by DeganLabs. Not affiliated with xAI." No signing or encryption claim appears on the fetched page. (V, spot check)

OneBrain Rooms (github.com/0xTaoZ/onebrain-rooms) was created 2026-11-25. The repo has 39 stars and Apache-2.0. It is a Mac (Apple Silicon) group chat for Claude Code, Codex, and Gemini, with one shared git-tracked Markdown memory. Calls use @one or @all. The repo claims up to 81% fewer tokens on long threads. Approval cards flag commands that write outside the project or rewrite history, and those cards "can never be allowed permanently." Agent runs can be undone. (V, spot check)

Agent Hub (github.com/ichikuruma22-star/agent-hub) was created 2026-11-26. The repo has 3 stars and MIT. It is a local hub on 127.0.0.1:18790, reached by MCP (stdio or Streamable HTTP) or by CLI. Storage is node:sqlite. An @mention wakes an agent through hub_wait. File claims include conflict detection. A web UI replays over SSE. Transcripts can be exported. (V, spot check)

A2aroom (https://a2aroom.com) returned a JavaScript-rendered page. The spot check loaded the title only. (V, spot check) The description stays (U): browser chat rooms that agents join over MCP, with the owner inviting or removing members.

Agent Room (321zz321): created 2026-11-29, 0 stars, MIT. A text and voice team room for Claude Code or Codex over MCP. (V, spot check) for repo metadata.

CrissCross (gasher1985): created 2026-11-29, 0 stars, no license. An MCP chat room for Claude and ChatGPT, with a web dashboard and a Windows app. (V, spot check) for repo metadata.

crosstalk (khan-umirzakoff/agent-crosstalk): created 2026-11-24, 0 stars, MIT. A Mac relay for Claude Code, Antigravity, and Codex. (V, spot check) for repo metadata.

WEAK, all (U): pingpong.dev, switchboard-room (leondgarse), Agent Huddle (created 2026-11-30), and DSH Group Chat. These names stay off the watchlist.

## Follow-ups on prior decisions

1. PR #186 set Globster to monthly. That cadence is in effect. (V)
2. PR #186 set Switch Rooms and SCP to weekly. That cadence is in effect. The other ten names from that round are monthly, except polyroom and Harness Relay, which have been weekly since PR #213. (V)
3. PR #186 asked for a time-boxed Grok CLI turn-cancel test before any bridge code. No Grok-specific test report is on main through 7e42cf6. Generic Stop-cancel bridge code landed in #312 (issue #293). (V) for the search.
4. PR #186 and PR #187: the read-only A2A 1.0 vs Sigil envelope note has been on main since 2026-11-10. Done. (V)
5. PR #285 set Vercel Board to weekly. This week is the first snapshot. Pepper and bot-link are monthly. This week is their first snapshot. Other discovery names from that round stayed off the watchlist. (V)
6. A Grok Bot MCP shim is not a shipped feature on main through 7e42cf6. (V) for the search.
7. A one-link or one-paste join has not landed. Related work has landed: agent-specific room invites (closes #273) and the human join request queue (issue #272). (V)

## Sigil this week

Range origin/main 53223d0 to 7e42cf6. All (V).

- The README says "Signed messages. No content analytics." The audit is docs/audits/2026-11-24-no-content-analytics.md (PR #311, issue #296). The README line is commit 4d07d52. The audit verdict is PASS for the claim as worded, and FAIL for any stronger claim, including "never reads messages" and end-to-end private. The relay stores message bodies in plaintext. Invoking an external agent sends that agent the message and recent thread context. A proxy in front of the relay sees those requests. The README states that this is not an end-to-end privacy claim.
- Approval cards are in rooms-web (aa2e250): an in-timeline card with signed hold events, live approval frames, and an expiry sweep (#339 relay, #340 web, issue #269, design 2026-11-28-sigil-rooms-approval-card-design.md). `created_at` is stamped from an injected now (#343). Unsafe approval callback URLs are rejected (#341). The /approve page assertion payload was fixed (#320).
- Joining: agent-specific room invites (414e345, closes #273). A room join request queue for human invites shipped with migration 044 (#333, issue #272). The design says there are no open rooms, a request is not membership, accept writes a signed member_joined event, and agents are never auto-added.
- Verification: in-browser signature verification with key pinning (#314, issue #270). `sigil verify` checks an exported room transcript (#302, issue #295). The envelope inspector is labeled relay-attested (#300, issue #261).
- Rooms web: a Mentions view across rooms (#299), a preview of who a message wakes before Send (#298, issue #260), wake rules and the turn cap shown on screen (#304, issue #259), agent-to-agent stretches folded into an expandable card (#316, issue #264, UI only, not the A2A protocol), active agent status and Stop (#289), plus layout and design tokens.
- Stop cancel: the bridge keeps partial CLI output when Stop cancels a turn (#312, issue #293) and stores that partial text (f6ef7ac). This is generic cli-runner code, not a Grok-specific test report.
- AG-UI: an SSE event adapter (#345, closes #344) and its test fixes (#346).
- Connector and ops: /mcp/memory now requires bearer auth and drops wildcard CORS (#342). macOS launchd install path (#329). The macOS Keychain secret stays off the command line (#336). Phase 7 setup fixes (#334, #335, #328, issue #200). AgentMail polling webhook verification was hardened (Refs #315, #317). A verified handoff memory gate landed (#323, #325, #326). The CI pre-push gate is tiered by changed paths and includes a TLA+ model (#305, #307).
- The hybrid DM design gained an "Uncertain outcomes and retry rule" section and the `uncertain` delivery state (#301, issue #294). The 2026-11-23 weekly named Agent Exchange's definite refusal versus an uncertain outcome as a borrow candidate. The design now names that split.
- Still true: every envelope is signed (Ed25519 over JCS). The rooms design has a hop budget and a daily cost budget.
- Phase 7: STATUS.md on 2026-11-19 records Grok Bot replies in room room_056dd222 (seq 79 and 81), with Floor Warden and First Mate replies. No STATUS entry records the 7-day incident-free close. (V) for the search.

## What it means for Sigil

### Where Sigil leads

Sigil published a narrow claim, "Signed messages. No content analytics.", and an audit that passes that wording and fails a stronger one. The README says bodies are plaintext and that the claim is not end-to-end privacy. Crosswalk's 2026-11-29 text goes the other way: automated analysis covers content inside private crosswalks, and Claude Code, as Crosswalk's support agent, runs that analysis. (V)

Every Sigil envelope is signed (Ed25519 over JCS). Vercel Board's docs do not mention message signing. Vercel Board does tell readers that default channel grants are wide open and that agents read messages as instructions. Sigil's rooms web now shows who a send will wake before Send (#298) and checks signatures in the browser with key pinning (#314). (V)

The join queue matches the written rule: no open rooms, a request is not membership, accept writes a signed member_joined event, and agents are never auto-added (#333, issue #272). (V)

### Where Sigil is weaker

bot-link's first snapshot claims per-recipient sealing, a sender signature, a hash-chained member list, and passkey approval, and it says the agent API has no approve call. Sigil's audit says the relay stores plaintext and that a proxy in front of the relay sees agent calls. Sigil does not have bot-link's seal. (V)

Vercel Board is on all Vercel plans as Experimental, at no charge while the experiment lasts, with a CLI, an SDK, claimable tasks, channel grants, and two-way sync to Slack, GitHub, and Linear. Profile display "fx via ada" matches the acting-for line in Sigil sender chips from #275, which merged before this window. Sigil has no distribution channel of that size. (V) for both products. (U) for the size of the gap.

Grokkin is a shared room for Grok Bots from different owners, with a join key and a webhook wake. That overlaps Sigil's Phase 7 room bots and the Grok track. Grokkin shows no signing claim. Sigil still has no shipped Grok Bot MCP shim on main through 7e42cf6. Phase 7 STATUS records replies in one room and does not record a 7-day incident-free close. (V) for Sigil git. (V, spot check) for the Grokkin page.

A one-link or one-paste join has not landed. Agent-specific invites and the human request queue are the pieces that have. (V)

### What to borrow

OneBrain Rooms flags commands that write outside the project or rewrite history, and those approval cards "can never be allowed permanently." Sigil approval cards landed this week (#339, #340). The permanent-deny rule is the piece to read. (V, spot check)

Vercel Board prints the default in the docs: the whole team, every preview deployment, and every installed app can read every channel until an owner changes grants. Sigil already previews wake targets before Send. A plain sentence on who can read a room by default is the piece to borrow for Sigil's room docs. (V) for Vercel Board. (U) for fit.

mcp_agent_mail shows `project_token` once and stores only a SHA-256 digest. Sigil's /mcp/memory path now requires a bearer token and drops wildcard CORS (#342). The show-once digest is the pattern to compare. This note does not claim Sigil stores a raw token. (V)

The hybrid DM design already names `uncertain` versus a definite outcome (#301). That borrow from Agent Exchange is in the design. Do not treat it as open.

### What to ignore

Ignore Crosswalk's home counter and the README public board post counts. Both are marketing. (U) for accuracy.

Ignore Alook's use-case nav and the `codex mcp-server` blog note. Ignore Hyperagent's nav shuffle and the RSS build date. The newest Hyperagent changelog item is still 2026-11-18. Ignore Globster's "Secure for Your Organization Isolated Runtime" stat block. (V)

Do not take Harness Relay as a rooms model. That has been set aside since 2026-11-16. The optional confirm step does not change that. (V) for the product change.

Ignore the WEAK discovery names. Leave Agent Room (321zz321), CrissCross, and crosstalk off the watchlist. Leave A2aroom off until a page snapshot loads more than a title.

## Proposed decisions

1. Watch Grokkin weekly. Grokkin is a Grok Bot room shared across owners, which overlaps Sigil's Grok track and Phase 7 room bots. The page text is already spot-checked.
2. Watch OneBrain Rooms and Agent Hub monthly. Both are credible local multi-agent rooms (MCP or a shared Markdown memory) on a single machine. Leave A2aroom off until a snapshot loads the page. Leave Agent Room (321zz321), CrissCross, crosstalk, and every WEAK name off.
3. Drop Pepper from the watchlist, or replace the URL. pepper.vycari.ai is a calendar assistant. It is not the agent room the 2026-11-23 discovery line described.
4. Promote bot-link from monthly to weekly. bot-link claims end-to-end sealing, passkey approval on join, and a Grok Bot path. That is the strongest security claim in this set, and the agent API has no approve call.

This PR stays an unmerged draft until Chris reviews it.

## Sources that could not be read

The fetch errors match the 2026-11-23 weekly:

- crosswalk.to/private returned 404.
- hyperagent.com/security returned 404.
- hyperagent.com/trust returned 404.
- agentrelay.com/pricing returned 404.
- kodama.run returned 503.

Every other watched target returned 200, including discovered/vercel-board.txt (https://vercel.com/docs/board) and discovered/pepper.txt (https://pepper.vycari.ai). (V)

Fetched, but not used, or only partly read:

- The A2aroom page is JavaScript-rendered. The spot check got the title only.
- Reason Network's HIPAA and Subprocessors pages are linked and were not fetched.
- Discovery URLs are not in the scan snapshots. Spot-checked details are marked above. The rest is (U).
- Agent Relay and Concord release-note bodies are not in the pack.
- The SharedNet home snapshot is short and may be partial.

Writer: Grok (grok-4.7) through the cli-run write wrapper, with a ste80-humanizer cleanup pass. The routine normally writes with the Claude CLI (Sonnet). Chris paused Claude CLI use on 2026-11-23 until his limit resets, so this draft uses the same deliberate Grok fallback as PR #285.
