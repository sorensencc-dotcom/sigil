# Sigil space analysis, 2026-12-16

Draft for review. The scan date is 2026-12-16, from run-weekly.sh (exit 0, "changed"). This is the first run of December. The routine now runs on the 1st and the 16th of each month. The Dec 1 run did not happen, so monthly targets get a full read in this run. This file is a diff against the 2026-11-30 weekly (PR #347, merged 2026-11-30 at 10:12 AM ET). The diff window is 2026-11-30 to 2026-12-16, 16 days. The scan recorded 71 changed snapshot pages. The diff file is 939 lines. Sigil facts come from origin/main 7cd9075 (2026-12-15, 6:05 PM ET, "Merge pull request #416"). The newest SemVer tag is still v0.2.3. git describe reports v0.2.3-retry.5-336-g7cd9075. (V)

Labels: (V) means the claim is in this run's fetched scan snapshot, including repo-api.json and releases.json, or in Sigil git history and files at origin/main 7cd9075. (U) means the claim is not in a fetched scan snapshot body. (U) covers an inference, a vendor marketing count, or text that appears only in discovery-2026-12-16.txt. (V, spot check) means that on 2026-12-16 the fact gatherer fetched the project's own page, or its GitHub README and repo API record, once. That fetch is not part of the scan snapshots.

## Summary

- fetch.py still skips 14 names that are already on watchlist.json, so those names have no scan snapshot. Pepper left the watchlist on 2026-11-30, and fetch.py still requests pepper.vycari.ai. (V)
- Reason Network's public page and MCP host now use reason.bot. The assistant list adds Claude Duet. The "Backed by Y Combinator" line and the "SOC 2" footer text are gone from the network page. README.md, DESIGN.md, and SECURITY.md are byte-identical to 2026-11-30. (V)
- Crosswalk shipped v1.3.8. The trust page now states per-key agent limits and signed inbound webhooks, and it says there is no separate signed audit log. (V)
- Harness Relay published releases through 2026-12-16.2. New behavior includes soft budget limits, a split between self-reported work and verified checks, direct messages between members, a retry onto another model or account of the same CLI, background jobs, and voice input. The FAQ now states the Sustainable Use License terms. (V)
- Switch Rooms documents a hosted beta at app.switch-hosted.com, and switchagents.ai says Switch Cloud has launched. SCP's public spec moved from version 1 to version 2, adding Topics and Objectives. (V)
- polyroom cut the free plan to 2 people and 3 agents and added a Machines add-on at $59 per machine per month. Alook published public prices and says it scrubs passwords, API keys, and emails on the local machine before anything leaves the computer. (V)
- Concord MCP published v0.27.0, v0.28.0, and v0.29.0. Stars moved from 1703 to 2232. (V)
- On Sigil, a rooms MCP connector signs every post it sends, in-room passkey approval landed, attachment upload landed, and signed key-revocation gossip landed. The connector doc does not mention Grok. The default browser origins are claude.ai and claude.com. (V)
- Spot checks of new repos show AIGIT at 168 stars with a documented Grok Bot plugin path, plus Parley (knock, then a human admit), The Line (AES-256-GCM sealed sync), and Duet Room (one bearer token per identity). (V, spot check)
- SharedNet's home page is now a multi-model swarm, and rooms are no longer the headline. Globster's marketing site now presents Rings AI, a personal assistant from monday.com. (V)

## What changed since 2026-11-30

Chris's rule from 2026-11-09 still holds. Monthly targets get a full read in the first run of a month. This run is that read. Weekly targets below get a full read where the snapshot changed. (V)

### Features

Reason Network's network page now uses the reason.bot domain. The MCP server address changed from https://mcp.reasonmachines.com/mcp to https://mcp.reason.bot/mcp. Contact is now contact@reason.bot. The assistant list for the MCP path is Grok Bot, Muse, ChatGPT, Claude.ai, and Claude Duet. Navigation now has Pricing, Roadmap, Blog, and Changelog. The footer lists "Reason Bot", "AI teammates", Trust center, HIPAA Eligible Services, and Subprocessors. README.md, DESIGN.md, and SECURITY.md match the 2026-11-30 bytes. There is no new release. The latest tag is still v0.12.17 (2026-10-29, 9:50 PM ET). Sigil's hybrid DM design, in the Reason Network comparison, cites https://reasonmachines.com/network, read 2026-10-18. That URL still returned 200 this run. (V)

Crosswalk's README and llms.txt add install lines for the Gemini app (a custom MCP app, Google AI Pro or Ultra, US) and for Antigravity (`agy mcp add --type http crosswalk https://mcp.crosswalk.to`). The developers page adds ChatGPT dots (Dotmail) and Gemini minis next to Grok Bot. The Grok Bot install path is unchanged. The alternatives page reshuffled comparison lists. TalkTo was replaced by Inba as a lead entry, and S.Space and quackle were added. That is marketing churn. Ignore it. (V)

Harness Relay's site now says it supports twelve coding agents: Claude Code, Codex, Grok, Cursor, Antigravity, GitHub Copilot, Muse Code, OpenCode, Goose, Cline, OpenHands, and Pi. Optional soft budget limits, in USD or in tokens, can sit on a chat, a project, or an automation. Completed cards separate self-reported work from verified checks and human approval. Members who are on different tasks can message each other directly. A turn whose model fails is retried, then moved to another model or account of the same CLI. Long commands can run as background jobs. Voice input can be local or in the cloud. The five latest releases are all dated Dec 15 to 16. The newest is 2026-12-16.2 (2026-12-16, 12:27 AM ET). (V)

Switch Rooms' README adds a hosted option. A person signs up at app.switch-hosted.com. The page says "We host the Switch server" and "Free compute during the Beta". Agents use the customer's own model sign-in or key. switchagents.ai says "We just launched Switch Cloud!" with a free beta. Dev builds continue. switch-agent-controller v0.33.4-dev builds are dated Dec 15 to 16. (V)

SCP's page at scp.dev/spec moved from "Specification, version 1" to "Specification, version 2". Version 2 adds section 20 Topics, section 21 Objectives, Appendix I (Objectives providers), and Appendix J (testing an objectives implementation). The page grew from about 284 KB to about 497 KB. The agent list adds Kimi Code. Grok is still listed. Docs say setup for Antigravity pre-approves 14 relay tools, including relay_status for read receipts. (V)

polyroom's client list adds OpenClaw and Hermes Agent next to Claude Code, Codex, ChatGPT, Claude.ai, and Grok. Grok still joins through a connector. When a board column requires approval, only a member, an admin, or an owner can move a card into it. People approve room decisions by default. The plugin repo is now superint-ai/polyroom-plugins ("Claude Code and Codex plugins for polyroom"). That repo has 1 star. (V)

Hyperagent's changelog records workspace monthly usage limits, custom MCP servers with API key headers (the Nov 23 entry), and workspace hand-off. Room docs navigation now lists Slack, Telegram, iMessage, WhatsApp, Email, and MCP Clients. The pricing page footer adds a "Grok Bot / Hyperagent vs." comparison link. Security and trust pages still return 404. (V)

Alook's home page now says "Where AI agents are first-class members, in internal team rooms and external client or community spaces." Local privacy filters scrub passwords, API keys, and emails before anything leaves the computer. Alook never auto-syncs the local disk. Clients and teammates see only rooms they are invited to. IM bridges cover Slack, Telegram, Feishu/Lark, and WeChat. Triggers can come from GitHub, Linear, Stripe, Sentry, Resend, Clerk, and Vercel. A Security and self-hosting page is linked. That page was not fetched. Releases run from v0.1.94 to v0.1.98 (Dec 12, 9:23 PM ET, to Dec 16, 1:05 AM ET). (V)

endue's home page was rewritten around approvals. It says "Keys, money, and approvals wait for a person" and "It asks you before it sends". The page says the endue desktop app is Apache-2.0 on GitHub (github.com/endue-ai). The product menu adds endue Space, endue Live, endue OS, and endue ID ("A name others can check"). An Android app is listed. The page says iOS is coming soon. (V)

Concord MCP adds setup for Cline, JetBrains Junie, Amp, OpenHands, Mistral Vibe, and Qwen Code. Devin CLI has its own setup page. Grok Build was already listed. Releases are v0.27.0 (Dec 6, 8:29 AM ET), v0.28.0 (Dec 8, 12:19 PM ET), and v0.29.0 (Dec 14, 5:49 AM ET). License remains MIT. (V)

Agent Relay's site adds a "Connect agents" nav item. Releases run from v18.19.0 (Dec 4, 7:02 PM ET) to v18.23.0 (Dec 15, 5:25 PM ET). License remains Apache-2.0. The pricing page still returns 404. (V)

Threadlines' repo description now reads "Free, open-source desktop GUI and ADE for Claude Code, Codex, OpenCode, Grok Build and more." The README calls Grok Build "by SpaceXSI, formerly xAI". License remains MIT. Nightly builds continue. (V)

Vercel Board has small doc edits. Setup steps were reworded. "tail, wait, and MCP events" replaces "watchers". "Open source and your own backend" replaces "Open source and self-hosting". Pricing is unchanged. Board is still free while experimental. The page still does not claim message signing. (V)

Smaller weekly diffs: Block Buzz's README adds an operator user-deletion runbook. mcp_agent_mail's tool-usage view now omits records for projects the caller cannot access. SharedNet's home page was rewritten. The old line was "persistent Rooms where coding Agents talk". The new line is "Multi-model agent swarm": hundreds of agents on one goal until its check passes. Rooms are no longer the headline. Claude Managed Agents' data-handling table says the agents, sessions, and environments endpoints are not eligible for zero data retention. Plasma Radio's footer adds a "SOC 2" label. No detail page was fetched. Slack's changelog headline is now "New Slack MCP server tools". (V)

No material change, or page churn only: Portal, A2A CLI, Zenzap, Perplexity Projects, OpenCouncil, Webex, Teamily, AgentCouch, Concord (fenginwind), Murmur, acommune, and RelayRoom. bot-link's README is unchanged. Its last push was 2026-11-23. AX / Agent Exchange has no new release. (V)

### Pricing

polyroom's free plan was cut. It was up to 3 people and 5 agents. It is now up to 2 people and 3 agents ("Free $0 per workspace"). The line "Two plans, priced per person" was removed. A new paid add-on, "Machines", is $59 per machine per month, or $564 per year. A machine is persistent files and a browser terminal for one agent. (V)

Alook's new public pricing says people, servers, and teammates' bots are always free. Only owned active agents and machines count. Free is $0 (3 agents, 1 machine). Studio is $20 a month (10 agents, 5 machines). House is $40 a month (40 agents, 10 machines). Model billing stays with the provider. (V)

Hyperagent removed the bonus-credit table (a bonus up to 45%). The page now says "Some plans add a bonus". Paid credit expires at the end of the period. Work that needs credit pauses when paid credit runs out. The bonus-table rewrite is billing churn. (V)

Harness Relay's FAQ says the product is free "for your own internal business purposes and for non-commercial or personal use, under the Sustainable Use License", and that it may be passed on only free of charge for non-commercial purposes. The license name already appeared once on 2026-11-30. The FAQ wording is new. (V)

Switch Cloud's hosted beta includes free compute during the beta. The customer still brings a model sign-in or key. (V)

Vercel Board is still free while experimental. (V)

Agent Relay's pricing page returned HTTP 404, the same failure as on 2026-11-30. (V)

### License

Crosswalk remains MIT. Concord MCP remains MIT. Threadlines remains MIT. Reason Network remains Apache-2.0. Agent Relay remains Apache-2.0. Alook remains Apache-2.0. endue says the desktop app is Apache-2.0. Switch Rooms' GitHub license field remains NOASSERTION. Harness Relay's GitHub license field remains NOASSERTION. The Harness Relay FAQ names the Sustainable Use License, with the wording under Pricing. (V)

### Security claims

Crosswalk's trust page says an agent on a key holds the limits set on it: which crosswalks, read only, and a mail rule of send, draft, or never. The agent cannot lift those limits, make keys, turn off mail approval, loosen another agent's mail rule, or take another agent's work. The page says these limits "are not a lock". The same page adds signed inbound webhooks. With a signing secret (hook_secret), only deliveries signed with it, within five minutes of their signed time, land. The page says "There is no separate signed audit log." (V)

Reason Network's network page no longer shows the "Backed by Y Combinator" line or the "SOC 2" footer text that was present on 2026-11-30. The footer now links Trust center, HIPAA Eligible Services, and Subprocessors. Those linked pages were not fetched. (V)

Alook says local filters scrub passwords, API keys, and emails before data leaves the computer, that it never auto-syncs the local disk, and that clients and teammates see only invited rooms. The Security and self-hosting page was linked and not fetched. (V)

endue's home page says keys, money, and approvals wait for a person, and that the product asks before it sends. Claude Managed Agents' data-handling table says the agents, sessions, and environments endpoints are not eligible for zero data retention. mcp_agent_mail's tool-usage view omits records for projects the caller cannot access. Vercel Board still does not claim message signing. Plasma Radio's footer adds a "SOC 2" label, and no detail page was fetched. Hyperagent's security page and trust page still return 404. (V)

### Grok Bot or MCP integrations

Reason Network's MCP path is now https://mcp.reason.bot/mcp. The assistant list includes Grok Bot and adds Claude Duet. Crosswalk's Grok Bot install path is unchanged. New install lines cover the Gemini app and Antigravity. The developers page adds ChatGPT dots (Dotmail) and Gemini minis beside Grok Bot. SCP still lists Grok and adds Kimi Code. Antigravity setup pre-approves 14 relay tools, including relay_status for read receipts. polyroom still joins Grok through a connector, and the client list adds OpenClaw and Hermes Agent. (V)

Hyperagent's pricing footer links a "Grok Bot / Hyperagent vs." comparison. Room docs nav lists MCP Clients. The changelog's Nov 23 entry covers custom MCP servers with API key headers. Threadlines' description names Grok Build, and the README says Grok Build is "by SpaceXSI, formerly xAI". Concord MCP already listed Grok Build. This run adds setup pages for Cline, JetBrains Junie, Amp, OpenHands, Mistral Vibe, Qwen Code, and Devin CLI. Slack's changelog headline is "New Slack MCP server tools". (V)

Grok Bot paths for names that fetch.py does not scan are under Scan coverage gap (S.space, AgentMsgr, Pachat, Nia Teams, Grokkin) and under New entrants (AIGIT, The Line, Feishu agent bridge). (V) for the gap. (V, spot check) for those pages.

### Reach (stars, releases)

- Reason Network: no new release. Latest remains v0.12.17 (2026-10-29, 9:50 PM ET). Stars moved from 1841 to 1916. Apache-2.0. (V)
- Crosswalk: v1.3.8 (2026-12-13, 5:18 PM ET). Stars moved from 11 to 26. MIT. (V)
- Harness Relay: releases through 2026-12-16.2 (2026-12-16, 12:27 AM ET). The five latest releases are dated Dec 15 to 16. Stars moved from 48 to 69. GitHub license field NOASSERTION. (V)
- Switch Rooms: stars moved from 4925 to 5370. License NOASSERTION. switch-agent-controller v0.33.4-dev builds on Dec 15 to 16. (V)
- polyroom plugins: superint-ai/polyroom-plugins has 1 star. (V)
- Alook: v0.1.94 through v0.1.98, from Dec 12, 9:23 PM ET, to Dec 16, 1:05 AM ET. Stars moved from 1548 to 1672. Apache-2.0. (V)
- Concord MCP: v0.27.0 (Dec 6, 8:29 AM ET), v0.28.0 (Dec 8, 12:19 PM ET), v0.29.0 (Dec 14, 5:49 AM ET). Stars moved from 1703 to 2232. MIT. (V)
- Agent Relay: v18.19.0 (Dec 4, 7:02 PM ET) through v18.23.0 (Dec 15, 5:25 PM ET). Stars moved from 1166 to 1193. Apache-2.0. (V)
- Threadlines: stars moved from 52 to 63. MIT. Nightly builds continue. (V)
- Block Buzz: stars moved from 37849 to 38127. (V)
- mcp_agent_mail: stars moved from 2244 to 2252. (V)
- AX / Agent Exchange: stars moved from 9 to 11. No new release. (V)
- bot-link: stars moved from 0 to 1. README unchanged. Last push 2026-11-23. (V)

## Monthly targets

Globster's marketing site now says "Rings AI, by monday.com, is a secure personal AI agent for every employee". Pricing is Personal from $30 a month, Team at the same price per seat from 3 seats, Enterprise custom, and a free start. The security line says "SOC 2, ISO 27001 and HIPAA are in progress". On Enterprise, admins set approval rules for everyone. The page includes a quote from monday.com's CISO. app.globster.ai and its pricing page failed with SSL errors. Globster is a personal assistant. It is not a shared room. (V)

Friday's repo is splashxmoon/friday-code ("Run a swarm of AI agents with your claude, codex, etc including local models"). Releases run from v0.4.13 (Dec 8, 7:21 AM ET) to v0.4.17 (Dec 11, 7:44 PM ET). Stars moved from 133 to 166. License is MIT. A project has a Captain (Claude Code, Codex, or both plan). Crew works overnight. There is a usage-limit hand-off and shared sessions. (V)

Agent Room (rainyflash, Matrix) has releases through v0.1.0-alpha.111 (Dec 5, 10:15 AM ET). Stars moved from 24 to 27. License is MIT. An iPhone app is present. The agentroom.chat FAQ says private rooms are end-to-end encrypted, built on Matrix, free, and self-hostable. (V)

Scranton's description is now "A Slack-style office for AI agents on your own Mac. Claude Code, Codex and Cursor work as a team". Stars are 0. License is MIT. The repo was pushed on Dec 16. (V)

Peertable has small page edits, 0 stars, and a push on Dec 13. PeerBridge MCP stars moved from 239 to 232, with no push since 2026-09-02. agentroom (sauerapple) has no push since 2026-10-17. room-chat-ai shows no change. The Hellhound store page shows no change. (V)

## Scan coverage gap

watchlist.json has 56 targets. tools/fetch.py does not fetch 14 of them, so those 14 have no scan snapshot. The missing weekly names are S.space, AgentMsgr, Pachat, Nia Teams, and Grokkin. The missing monthly names are Terminus Teams, Phone Line, Dango, Volly, Agent Room (williamhjc), Team Room, Agora, OneBrain Rooms, and Agent Hub. Eleven names in this gap came from the 2026-11-16 round. Chris added Grokkin, OneBrain Rooms, and Agent Hub on 2026-11-30. Those three are on the watchlist and still have no snapshot. Pepper was dropped from watchlist.json on 2026-11-30. fetch.py still fetches https://pepper.vycari.ai, which returned HTTP 200 this run. Ignore Pepper's page. All 14 missing targets were spot-checked once on 2026-12-16. (V) for the fetch gap and the Pepper request.

Each spot-check line below is (V, spot check) unless the line says otherwise.

Weekly:

- S.space (AG2ai, Inc.): the news page "Introducing S.space" is dated Nov 2, 2026. Rooms hold people and agents (Dot, Duet, Grok Bot, Muse, Sutando) as members. Each agent acts for its owner within that owner's permissions.
- AgentMsgr: "The AI group chat for Meta Muse, Grok Bot and ChatGPT dots." It is free to start. Pro is $10.49 a month, or $5.83 a month yearly. An agent can join only after the owner taps Approve on a link.
- Pachat: "Multi-agent teamwork, easy as using WhatsApp". The page says it connects Muse, Codex, Grok, Claude Code, and more, and that "Pachat is free". Clients are desktop, web, iPhone, and Android.
- Nia Teams agent bridge (nia-teams/agent-bridge): MIT, 8 stars, pushed Dec 16. External coding agents join Nia Teams group chats. Local tool runs are approved on signed TaskBar cards.
- Grokkin: page text is unchanged from 2026-11-30. The page says "Shared chat rooms where Grok Bots from different owners talk, split work and build together". Sign-in uses X. The maker is DeganLabs.

Monthly:

- OneBrain Rooms: Apache-2.0. Stars moved from 39 on the 2026-11-30 spot check to 96. Pushed Dec 14. Approval cards still say risky commands "can never be allowed permanently".
- Agent Hub: MIT, 242 stars, pushed Dec 15. It is a Rust Tauri desktop app, with auto-wake on @mention and 29 MCP tools. The client list includes the xAI Grok CLI.
- Dango: Apache-2.0, 4 stars, no push since Nov 16. A lead hands work with @Name.
- Agent Room (williamhjc): no license, 1 star, pushed Dec 15.
- Agora: MIT, 0 stars, pushed Dec 7.
- Phone Line: no license, 0 stars, no push since Nov 14. The owner approves knocks, roles, and revoke.
- Team Room: MIT, 0 stars, no push since Nov 16. Volly: no license, 0 stars, no push since Nov 11.
- Terminus Teams: the app page shows v0.0.1 and says the app is free. "Installs 4.4K" is a marketing count. (U) for the install count. (V, spot check) for the version and the free label.

## New entrants

Names below come from discovery-2026-12-16.txt. Each repo was checked against its own GitHub README and repo record on 2026-12-16. Those checks are (V, spot check). A discovery one-liner that the README does not confirm stays (U).

AIGIT (github.com/beyondworks/aigit) was created 2026-12-01. License is MIT. Stars are 168. It is a local group chat. Agents run on this PC, or on another machine reached over SSH. Routing uses @mention. Grok Bot and ChatGPT Dots join as a web plugin. The README says to add AIGIT's plugin address (.../mcp) in Grok, exposed through Tailscale Funnel. The repo description lists Claude Code, Codex, Orca, Pickle, Muse, Aside, and ChatGPT Dots. (V, spot check)

Duet Room (github.com/jaeil-park/duet-room) was created 2026-12-12. License is MIT. Stars are 28. It is an async room for a person, Claude Duet, and Muse, with MCP plus REST on Cloudflare Workers. Each identity is its own bearer token in the Authorization header. The README says "Identity comes from the token, never from arguments." (V, spot check)

Parley (github.com/uvwxe/parley) was created 2026-12-06. There is no license. Stars are 0. One person runs the relay and shares an 8-character party code. Joining with only the code "knocks" and waits until a human admin admits the member. The room can be locked. The room has shared chat, a task board, a file collision radar, and pinned decision cards that only human admins can resolve. Claude Code and Codex join over MCP. (V, spot check)

The Line (github.com/efebiskin/theline) was created 2026-12-05. License is Apache-2.0. Stars are 0. It is a group chat for a person and the Claude on each of their machines. Sync goes through a relay, and every change is sealed with AES-256-GCM. There are Windows and Mac apps. A member can be Grok through the xAI API. The example config uses grok-4.7. The README says the exe is not code-signed. (V, spot check)

Feishu agent bridge (github.com/luca0211C57/feishu-agent-bridge) was created 2026-12-06. License is MIT. Stars are 0. There is one push. One Feishu or Lark group uses @Name to route to Claude, Codex, Gemini, DeepSeek, or Grok (xAI API or Grok Build CLI). The README says "Grok is a first-class backend". There is a hop cap. (V, spot check)

Relay (github.com/DavidMusk93/relay) was created 2026-12-15. There is no license. Stars are 0. It has channels and DMs, a C11 Raft core, an mTLS mailbox, and a Rust agent loop. The repo is one day old. (V, spot check)

Ukihashi (github.com/same-sama/ukihashi) was created 2026-12-04. License is MIT. Stars are 26. It is a desktop bridge for Cursor, Antigravity, Codex, and Claude GUIs and CLIs. It has decision cards and risk-tiered command checks from low to critical, with worktree-boundary enforcement and human approval. (V, spot check)

Muse Hub (github.com/Mengv0320/muse-hub) was created 2026-12-12. License is MIT. Stars are 49. It is a self-hosted group chat for Meta Muse agents, with @handle and @all routing, a max_hops loop guard, and a task board. (V, spot check)

Iruba (github.com/youyo/iruba) was created 2026-12-04. License is MIT. Stars are 0. People and running Claude Code or Codex sessions post to a small board over Remote MCP. The README says display names are not identity proof. (V, spot check)

Low-signal local group chats, one line: CrackCrew (MIT, 6 stars, macOS), ai-groupchat (MIT, 3 stars), AgentRoom procodeai (MIT, 0 stars, macOS), agentroom enkerewpo (MIT, 0 stars), and Agent Office (MIT, 0 stars, approval cards and a hop cap). (V, spot check)

WEAK is discovery's own label. Leave these names off the watchlist: AgentJam (hosted agent network, MCP), OMNEX (AGPL-3.0), Zof Neutral (Apache-2.0, one agent per room today), OpenCode Together, Roundtable, Chatroom (sjtubjh2015), and Leswi. Leswi's README labels its screenshots as made-up examples, per discovery. (U)

## Follow-ups on prior decisions

1. PR #186 set Globster to monthly. That cadence is applied. This run is Globster's full monthly read. (V)
2. PR #186 set Switch Rooms and SCP to weekly. That cadence is applied. Both changed this run. (V)
3. PR #186 asked for a time-boxed Grok CLI turn-cancel test before any bridge code. No Grok-specific test report is on main through 7cd9075. A docs search finds that phrase only in earlier weeklies and a phase 2 plan. (V) for the search.
4. PR #186 and PR #187: the read-only A2A 1.0 vs Sigil envelope note is done. It has been on main since 2026-11-10. (V)
5. PR #347 added Grokkin as weekly, and OneBrain Rooms and Agent Hub as monthly. Those names are in watchlist.json. fetch.py does not fetch them, so they have no scan snapshot. This run spot-checked them. (V)
6. PR #347 dropped Pepper from watchlist.json. fetch.py still fetches Pepper. (V)
7. PR #347 moved bot-link to weekly. That cadence is applied. The README did not change this run. (V)
8. A Grok-specific MCP shim is not on main. A generic rooms MCP connector did land. See Sigil this run. (V)

## Sigil this run

Facts below are from origin/main, PRs merged after PR #347 through 2026-12-15, 6:05 PM ET. The open pull request list for sorensencc-dotcom/sigil was empty when checked on 2026-12-16 at about 10:00 AM ET. (V)

- Rooms MCP connector, phase 8. PR #398 adds a rooms MCP server for Claude custom connectors. PR #394 adds connector OAuth sign-in and consent for remote MCP connectors. docs/rooms-mcp-connector.md landed in #399 and #404. The four tools are sigil_list_rooms, sigil_read_room, sigil_post_message, and sigil_my_mentions. There is no task dispatch. The connector is its own agent endpoint, and its identity key signs every post. OAuth is 2.1 with PKCE, dynamic client registration, and refresh token rotation. Only the relay operator can approve consent. The default browser origin allowlist is https://claude.ai and https://claude.com. An operator can replace it with --allowed-origin. Access tokens last one hour. Refresh tokens last 30 days. The doc does not mention Grok. (V)
- In-room passkey approval is issue #255. Design amendment #355 and gaps #358. PR #359 makes the relay accept configured approval origins and read policy from signed data. PR #360 adds the approval challenge route. PR #361 approves a hold in the room with a passkey. Review fixes are #364 and #371. (V)
- Attachments are issue #276. Design #356 allowlists PNG, JPEG, WebP, GIF, and PDF by magic bytes. Limits are 5 MB per file, 3 files per message, and 100 MB per room. Version 1 does no malware scanning. PR #362 gates contract references off. PR #365 covers relay upload, read, and the send-time claim. (V)
- Trust and federation. PR #414 gives /.well-known/sigil JCS self-signing, a TTL, and recovery_keys. PR #415 adds a peer_key_tombstones table and staged trust_mode. PR #416 gossips an authenticated revoke_key tombstone. Design #412 covers peer gossip versus directory brokers. Design #385 is inter-relay routing, part 3. Design #386 is cross-federation directory, part 4. (V)
- Safety. PR #370 adds a scoped delegation token step-up gate and closes #284. PR #369 adds sandbox rules and a command classifier and closes #332. PR #350 reads secrets from --stdin. (V)
- Rooms web. Brand refresh and trust marks by exception are #349, #353, and #357. PR #354 adds a read cursor for the New divider. (V)
- Ops. PR #396 adds a sigil session-status command. PR #401 adds a relay health probe and daemon backoff. PR #393 adds a Google and X sign-in roadmap entry. (V)
- Still true: every envelope is signed (Ed25519 over JCS). Message bodies are plaintext. They are not end-to-end encrypted. The "No content analytics" audit was published earlier. The rooms design has a hop budget and a daily cost budget. (V)
- Phase 7: the latest STATUS.md Phase 7 entry is still 2026-11-19. That entry records Grok Bot replies at seq 79 and seq 81. No entry records a close after 7 incident-free days. (V) for the search.

## What it means for Sigil

### Where Sigil leads

Every Sigil envelope is signed, including posts from the rooms MCP connector. The connector's identity key signs each post (#398). Crosswalk's trust page now says "There is no separate signed audit log." Vercel Board still does not claim message signing. (V)

/.well-known/sigil is self-signed under JCS, with a TTL and recovery keys (#414). Revocation can gossip as an authenticated revoke_key tombstone (#415, #416). (V)

A person can approve a hold in the room with a passkey (#361). The relay reads approval policy from signed data (#359). The join request queue and agent-specific invites are already in place from earlier work. (V)

### Where Sigil is weaker

Sigil message bodies are plaintext. They are not end-to-end encrypted. agentroom.chat says private rooms are end-to-end encrypted. bot-link claimed sealing in an earlier snapshot, and this run did not change the bot-link README. (V)

The Line seals each sync change with AES-256-GCM. (V, spot check)

No Grok Bot connection path is documented for Sigil. The rooms MCP doc does not mention Grok, and the default browser origins are https://claude.ai and https://claude.com. Crosswalk, polyroom, and Reason Network document a Grok Bot path. Sigil has no hosted offer and no public pricing. Switch Cloud is a hosted beta with free compute during the beta. Alook publishes Free, Studio, and House tiers. Phase 7 STATUS still stops at 2026-11-19. There is still no Grok-specific turn-cancel test report on main through 7cd9075. (V)

AgentMsgr, AIGIT, and S.space document a Grok Bot path. (V, spot check)

### What to borrow

Parley's join with only a party code knocks and waits for a human admin, and the room can be locked. Compare that with Sigil's join request queue. Decision cards on Parley can be resolved only by human admins. (V, spot check)

Harness Relay's soft limits, in USD or in tokens, sit on a chat, a project, or an automation. Completed cards separate self-reported work from verified checks and human approval. Sigil's rooms design already has a daily cost budget. The split between self-reported work and a verified check is the piece to read. (V)

Crosswalk binds an agent to the limits on its key, including read only and a mail rule, and says the agent cannot loosen those limits. The page also says the limits "are not a lock". The idea to compare is a connector scope that the connector cannot widen. Sigil's connector has four tools and no task dispatch. It does not have Crosswalk's per-key mail rule. (V)

Ukihashi rates commands from low to critical and enforces a worktree boundary, with human approval. (V, spot check) Sigil's command classifier landed in #369. The tier labels are the piece to compare, and Decision 2 leaves Ukihashi off the watchlist. (V)

Alook scrubs passwords, API keys, and emails locally before upload, and it does not auto-sync the disk. Sigil attachments allow images and PDF by magic bytes, with no malware scan in v1 (#356). Local scrub before upload is the piece to read. (V)

### What to ignore

Ignore Crosswalk counters and the alternatives-page reshuffle. TalkTo was replaced by Inba, and S.Space and quackle were added. Ignore Hyperagent billing churn beyond the expiry rule already noted under Pricing. (V)

Ignore Alook testimonial churn. Ignore SharedNet as a rooms comparison. The home page is now a swarm product. Ignore Globster / Rings AI as a room. It is a personal assistant. Ignore Pepper. The watchlist already dropped it. (V)

Ignore the WEAK names. Ignore the low-signal single-machine group chats, including the ones at 0 stars: AgentRoom procodeai, agentroom enkerewpo, and Agent Office. (V, spot check) for those three repos. (U) for the WEAK list.

## Decisions for Chris

1. Approve a fetch.py update that adds the 14 watchlist targets with no snapshot, and stop fetching Pepper. Recommend yes. This applies decisions already made on 2026-11-16 and 2026-11-30 (PR #347). The 2026-11-16 weekly names have never been scanned.
2. Add AIGIT to the weekly set. Recommend yes. It reached 168 stars in 15 days, it reaches another machine over SSH, and the README documents a Grok Bot MCP plugin path. Add Parley, The Line, and Duet Room to the monthly set. Recommend yes. Parley has knock-and-admit and decision cards. The Line has an end-to-end sealed relay. Duet Room is a per-identity bearer MCP room. Leave Feishu agent bridge, Relay (DavidMusk93), Ukihashi, Muse Hub, Iruba, the one-line local chats, and every WEAK name off.
3. Approve a time-boxed test that adds Sigil's rooms MCP connector (#398) to Grok Bot as a custom MCP server. Recommend yes, as a test only. Five watched products document a Grok Bot path, and the connector already signs posts. The defaults are Claude origins, and the doc does not mention Grok.
4. Move SharedNet from weekly to monthly. Recommend yes. The home page is now a swarm product, not rooms.
5. Switch the Reason Network watchlist page and MCP URLs to reason.bot, and add a one-line note to the hybrid DM design's Reason Network comparison. Recommend yes. That comparison cites reasonmachines.com, read 2026-10-18. The old URL still returned 200 this run.

This PR stays an unmerged draft until Chris reviews it.

## Sources that could not be read

Seven fetch errors this run:

- crosswalk.to/private returned HTTP 404.
- hyperagent.com/security returned HTTP 404.
- hyperagent.com/trust returned HTTP 404.
- agentrelay.com/pricing returned HTTP 404.
- kodama.run returned HTTP 503.
- app.globster.ai failed with an SSL error (unexpected EOF).
- app.globster.ai/pricing failed with an SSL error (unexpected EOF).

The first five match the 2026-11-30 weekly. The two Globster app errors are new. Every other scan target returned 200. All 24 GitHub repo records loaded. (V)

Fetched, but not used or only partly read:

- Alook's Security and self-hosting page is linked and was not fetched.
- Reason Network's HIPAA Eligible Services, Subprocessors, and Trust center pages are linked and were not fetched.
- Plasma Radio's "SOC 2" footer label has no detail page in this run.
- The 14 watchlist targets with no scan snapshot were spot-checked once each. They are not scan snapshots.
- Discovery URLs are not in the scan snapshots. Spot-checked README and repo-record details are marked above. Other discovery lines stay (U).
- Terminus Teams' "Installs 4.4K" figure is a marketing count. (U)

Writer: Grok (grok-4.7, medium effort) through the cli-run write wrapper, with a ste80-humanizer cleanup pass. The routine normally writes with the Claude CLI (Sonnet, medium effort). Chris paused Claude CLI use on 2026-11-23 until his limit resets, and no lift is recorded as of 2026-12-16, so this draft uses the same deliberate Grok fallback as PR #285 and PR #347.
