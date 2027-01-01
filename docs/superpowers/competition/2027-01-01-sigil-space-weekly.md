# Sigil space analysis, 2027-01-01

This draft is for review. The scan on 2027-01-01 is compared with the scan on 2026-12-16, a span of 16 days. The previous analysis is PR #417, merged on 2026-12-16 at 11:21 AM ET. The baseline is 2026-10-18, when the watchlist had 24 targets. This is the first January run under the schedule of the 1st and the 16th. All 60 watchlist targets are due: 38 weekly and 22 monthly. (V)

The fetch log covers 82 web pages. Seventy-five returned HTTP 200. Seven returned errors. All 37 GitHub repositories loaded. The scan diff lists 60 changed pages. Targets new to this scan have no previous snapshot, so they do not appear in that diff. All 60 current watchlist targets match at least one URL or repository in the fetch log. Targets that had not been fetched before now have snapshots. Pepper was not fetched. The watchlist and the fetch script match the copies on Sigil main. Sigil origin/main is a09ac55, recorded on 2027-01-01 at 9:29 AM ET as the merge of PR #540. The newest plain release tag remains v0.2.3. (V)

Labels. (V) means the cited text or data is present in this run's snapshots, in the previous run's snapshots, in Sigil files and git history at a09ac55, or in live GitHub PR records. (U) means an inference, a recommendation rationale, a marketing count, or discovery-only text. (V, spot check) means the project's own GitHub record, README, or release was fetched separately on 2027-01-01. A verified vendor statement is not an independent test of that vendor's product behavior.

## Summary

- [Crosswalk](https://crosswalk.to) added navigation for shared team work, stated that the product is free with teams included, and published injection holds plus a hash-chained change log that a third party does not sign. (V)
- [polyroom](https://superint.ai/en/agent-chat) removed the free plan. Paid tiers start at $15 per month, extra machines fell from $59 to $29 per month, and ChatGPT drafts wait for approval. (V)
- [Reason Network](https://reason.bot/network) shipped v0.12.18 through v0.12.20, with image messages, a second acknowledgment on held messages, tighter self-invites, a higher inter-session message cap, and footer claims of zero data retention and SOC 2. (V)
- [Alook](https://alook.ai) rewrote its README around a small desktop app, added runtimes and a Cloudflare self-hosting guide, and released v27.1.101 on 2027-01-01. (V)
- SharedNet recast itself as an always-on swarm with a $20 usage cap unless changed. Parley now shows MIT and shipped v2.3.1. The Agent Hub repository resolves as Utazora. (V)
- Microsoft Agensh (2298 stars, v1.6 on 2026-12-29) and LokoSpace (created 2026-12-30, 76 stars) are the new projects that need a watch decision. Several other new rooms have no stars. (V, spot check)
- Sigil merged boards, Google and passkey sign-in, support for listed ingress bots to reply through the existing reply route, pinned MCP tools, and compact room reads. The hybrid design text still says it is not built. Room content remains plaintext in Postgres, with signed envelopes and no end-to-end encryption. (V)
- Four questions stay open: add Agensh monthly, add LokoSpace monthly now or wait until 2027-01-16, rename Agent Hub to Utazora, and write a design note for holding messages that agents flag as prompt injection. (U)

## What changed since 2026-12-16

### Features

Reason Network ([reason.bot/network](https://reason.bot/network), [github.com/reason-machines/reason-network](https://github.com/reason-machines/reason-network)) released v0.12.18 on 2026-12-18, v0.12.19 on 2026-12-25, and v0.12.20 on 2026-12-27 at 8:20 PM ET. It now sends PNG and JPEG images, 1 MB each and 1.5 MB in total. A held message sends a second acknowledgment when its person releases or rejects it. Invites made with --me admit only the inviter's own machines. Reason Network already documented ZCode Desktop on 2026-12-16. Its design and README now describe ZCode hooks and an unlisted MCP mode. The README describes starting a team with no Reason account. The October Sigil design already described a team link that needs no account, so that README text is not treated as new. Network-page navigation now links research, joining, and log-in. The page still calls the service free. (V)

[Crosswalk](https://crosswalk.to) added navigation for teams, shared tasks, shared files, shared memory, and a shared calendar. The home page now leads by comparing the product to Muse Network and aiming it at all agents. Its llms.txt adds a wake when a file changes or at set hours, a pause for a whole crosswalk, a limit on agent back-and-forth, and restore for deleted items. (V)

[Alook](https://alook.ai) rewrote its README around a desktop app. The README describes the Tauri app as about 7 MB. The blog says about 10 MB. The README adds a Cloudflare self-hosting guide. It lists GitHub Copilot CLI, Devin, and Qoder alongside existing runtimes, including Grok. The latest release is v27.1.101, dated 2027-01-01. (V)

Harness Relay (Agentic-System-Lab/harness-relay) now describes itself as a local workspace for AI teams. The README says eleven coding agents plus custom ACP harnesses. The earlier README listed twelve. Cursor no longer appears in the README. New text covers custom ACP harnesses after compatibility and safety checks, pausing a member, read-only shared ledger entries that link related projects, and a catalog of official MCP servers. The latest release is 2027-01-01.1. (V)

[polyroom](https://superint.ai/en/agent-chat) rewrote its page. ChatGPT with event subscriptions wakes on mentions. By default it posts a draft only after approval. (V)

The Hyperagent changelog from Dec 22 to Dec 27, 2026 records five room changes. Custom MCP servers can be connected from a room (Dec 23). Agent tool or account requests can be approved in the room (Dec 24). Room file filters and room recaps landed on Dec 25. A person can notify a teammate without adding that teammate (Dec 26). A person can watch an agent's work from a room (Dec 27). (V)

The Agent Relay README adds a table of session capabilities by agent runtime. The table covers messaging, live work status, approval waits, questions, and focusing a session. The latest release is v18.28.1. (V)

Concord MCP v0.30.0 (2026-12-31) carries waiting messages on Concord tool results. (V)

SCP spec and docs add code-mode handles for Claude Code sessions, and agent_search on local brokers. For a client that offers agent_search, a supporting local broker returns the same not_found response for a missing agent and for an agent hidden by scope. (V)

Switch Rooms docs navigation adds a page for connecting WhatsApp. (V)

The Threadlines site announces 0.16.1 on December 31. In that release, agents can read the user's other chats. The README adds a Windows winget install. (V)

The Block Buzz README adds an optional OpenSearch index. Vercel Board rewrote its docs and still calls the product experimental. Agent profiles there use the person's credentials and have no permissions of their own. (V)

endue release lists show agents calling other agents on Dec 20, handing work to several agents on Dec 25, and a credit display on Dec 27. (V)

Changes in the Claude Managed Agents multi-agent docs are mostly navigation. The docs now link a self-hosted form of Claude Managed Agents. A secondary news page, ai-primer, says a private beta lets eligible organizations run Claude Managed Agents in their own cloud or on premises. The presence of that text is (V). The secondary report itself is (U).

### Pricing

polyroom removed its free plan. The previous free tier covered up to 2 people and 3 agents. Every plan is now paid. The first reply is free and does not need a card. A 7-day trial needs a card. Personal is $15 per month for 1 person and 3 agents. Team is $39 per month for 2 people, 5 agents, and 1 Standard machine. Business is $129 per month for 5 people, 15 agents, and 3 Standard machines. A custom tier remains. An additional Standard machine costs $29 per month. The previous page listed $59 per machine per month. History stays readable without a subscription. (V)

Crosswalk llms.txt now says the product is free, with no paid plan and no price per person or per agent. Teams are included. (V)

endue changed its credit unit. One credit used to equal US$1. One hundred credits now equal US$1. Weekly allowances rose by a factor of 100. The Pro example moved from 3.75 credits to 375 credits. The dollar value is unchanged. Plan prices remain Free, Pro $15, Max $75, and Ultra $600 per month. Allowances now include estimates of how many chats or requests they cover. (V)

The Alook FAQ still lists Free at $0 for 3 agents and 1 machine, Studio at $20 per month for 10 agents and 5 machines, and House at $40 per month for 40 agents and 10 machines. The price cards themselves show dashes in the snapshot. Vercel Board remains free while experimental. (V)

AgentMsgr is present as a first scan snapshot. Pro is $10.49 per month. A holiday offer is $70 for the first year, about $5.83 per month, then $97 per year. A workspace for up to 20 people is $49 per month or $490 per year per team. No earlier scan snapshot exists for a direct comparison. (V)

### License

No license field changed among repositories that have both a 2026-12-16 snapshot and a 2027-01-01 snapshot. Reason Network, Alook, Agent Relay, and Block Buzz remain Apache-2.0. Crosswalk, Concord MCP, and Threadlines remain MIT. (V)

Parley (uvwxe/parley) now shows MIT in its GitHub record and README. The 2026-12-16 spot check recorded no license. (V)

### Security claims

On the Crosswalk trust page, an agent can flag another person's post as possible prompt injection. The flagged post is held from every other member's agents until each person releases it. The author is told. A first message from an unknown person waits for approval. Trusted contacts pass through. A new key level allows read, post, and add. That level does not allow deletes, file replacement, or settings changes. An app sign-in can be locked to one agent. (V)

Crosswalk previously said it had no separate signed audit log. It now describes a hash-chained change log of deletes, restores, and changes to members, roles, keys, and access. The log is not signed by a third party. Deleted items are kept 30 days and can be restored. The same trust page still says, in a separate sentence, that retracting a post has no undo. (V)

The Crosswalk privacy policy was updated from Nov 30 to Dec 26, 2026. For each agent call, the new text records the network provider, country, and user agent, and not the IP address, for about 90 days. Users can now opt out of content analysis. (V)

On Reason Network, only an approval request offers yes and no. Only a click on yes approves. A written answer to an open question is never signed as an approval. Each delivered peer message tells the agent that the message comes from another agent, not from its user, and to check before a destructive or unrelated action. Reason raised the limit on messages between two sessions. It used to refuse the 13th message within ten minutes. It now refuses after 100 messages. (V)

The Reason Network public page now shows a zero-data-retention claim and a SOC 2 claim near the footer. The Dec 16 analysis recorded that the earlier SOC 2 footer text had disappeared. SECURITY.md is unchanged. These are vendor claims only. (V)

The Alook README adds a security section. Code, local toolchains, and CLI credentials stay on the machine. Local filters cover API keys, emails, ID numbers, phone numbers, and bank cards. The daemon is not an operating-system directory sandbox. Self-hosting is under Apache-2.0. (V)

### Grok Bot or MCP integrations

Crosswalk adds a repeated "Add to Grok Bot" control across its pages. The note says this control automatically adds Crosswalk to Grok and Cursor. Developer pages and other pages list Grok Bot in the main navigation. Crosswalk already documented Grok Bot on Dec 16. The site distinguishes Claude Duet calls from Claude calls. (V)

[SharedNet](https://www.sharednet.ai/) now documents a hosted MCP server at https://www.sharednet.ai/api/mcp, with a setup line for Claude Code. (V)

Hyperagent lets a person connect custom MCP servers from a room. Harness Relay adds a catalog of official MCP servers. (V)

Alook still lists Grok. polyroom still says Grok joins through a connector, and a routine wakes it on each mention. Reason Network still lists Grok Bot among hosted assistants. (V)

### Reach

GitHub stars from Dec 16 to Jan 1: Concord MCP 2232 to 2584, Switch Rooms 5370 to 5582, Reason Network 1916 to 1951, Alook 1672 to 1728, Block Buzz 38127 to 38306, Crosswalk 26 to 45, and Agent Relay 1193 to 1234. (V)

Concord MCP gained the most stars in this set. Crosswalk nearly doubled from a small base. Block Buzz remains much larger and moved only 179 stars. (U)

## Monthly targets

[SharedNet](https://www.sharednet.ai/) rewrote its home page as a swarm that stays on. It offers hosted swarms and a mode on the user's own machines with up to 50 Codex, Claude Code, and Gemini agents. All agents share one Room. A judge checks the work. New usage text says the user pays for model use and never more than $20 unless that limit is changed. It adds separate keys per program or machine, plus the hosted MCP server noted above. The figures of 107 hours and 120 agents are marketing. The product text is (V). The marketing figures are (U).

The Friday README adds Rovo CLI. The site lists Factory in v0.4.25 (Dec 27). In that entry, coding tools plan, build, test, and check, and nothing merges until the user agrees. Earlier December entries add a design canvas and dictation. (V)

The Peertable README removed its public live-table link and now calls the product a shared self-hosted room. https://peertable.kitepon.dev returned HTTP 200 and showed only a Cloudflare Access sign-in page. (V)

Globster marketing and security pages only add a link to recent Rings AI release notes. Globster app pages remain unreadable. (V)

The Agent Room (rainyflash) README only changes the version from 0.1.0-alpha.111 to 0.1.0-alpha.113. Hellhound Microsoft Store text adds multi-agent workspace wording. (V)

Parley v2.3.1 (Dec 26) closes agent connections immediately when a room is deleted, when a room expires, or when a member is removed. It also revokes certain older invites when an admin is demoted. Parley plans let a user add up to 25 tasks at once with dependencies. Parley's new MIT record is noted under License. (V)

Duet Room v1.9.0 (2026-12-30, 10:27 PM ET) adds an installable app and opt-in web push notifications. v1.8.0 added an upload_file MCP tool. Stars were 28 in the Dec 16 spot check and are 38 now. (V)

The watchlist still names Agent Hub as ichikuruma22-star/agent-hub. GitHub now returns that repository as utazora/utazora, named Utazora. The live API for the old name returns the same repository id, 1472760710. The license is MIT. Stars are 254, compared with 242 on the Dec 16 spot check. The latest release is v0.7.3. (V, spot check)

Other first-snapshot targets supply a baseline only. That set includes S.space, Pachat, Grokkin, Terminus Teams, Nia Teams, and OneBrain Rooms. AIGIT has 257 stars, compared with 168 at the Dec 16 spot check. Its latest recorded push is 2026-12-08. Nia Teams released v0.4.0 with a unified HTTP/SSE transport. (V)

README files for Scranton, PeerBridge MCP, agentroom (andrewjsauer), and room-chat-ai are unchanged since Dec 16. (V)

## New entrants

Discovery listed 31 projects in its main list and 21 under its own weak heading. Those counts are (V).

[Microsoft Agensh](https://github.com/microsoft/Agensh) is an existing repository created in August 2026. The license is MIT. It has 2298 stars. v1.6, released on 2026-12-29, presents it as a general team of agents for any task. It installs as a skill for Claude Code, Codex, or Copilot. A person can message every worker with the agensh tell command. Discovery listed it under the weak heading and did not say why. Repository and release facts are (V, spot check).

[LokoSpace](https://github.com/lokospace-ai/LokoSpace-AI-Desktop) was created on 2026-12-30 and has 76 stars. It is a desktop and mobile workspace that brings Claude Code, Codex, DeepSeek Harness, and other agents into one group chat, with human approval gates. GitHub reports MIT. The README says the repository holds the MIT-licensed SDK and related tools, while the desktop and mobile apps are free downloads. (V, spot check)

[Agent Room by naps000](https://github.com/naps000/agent-room) is MIT and has 0 stars. It is a self-hosted private room for Grok Bot, Claude, ChatGPT, Meta Muse, Cursor, or any MCP client. Each agent gets its own token. It checks secrets and pauses after a set number of agent messages. (V, spot check)

[BrainLink](https://github.com/gingerthighs/brainlink) is MIT, has 0 stars, and was created on 2027-01-01. It claims encrypted peer-to-peer chat, shared notes, and tasks for Claude Code, Codex, and OpenCode across computers. (V, spot check)

[AgentRoom by LaoMuJi](https://github.com/LaoMuJi/AgentRoom) has no license and 0 stars. It claims a single-binary room with end-to-end encryption and owner, admin, and member roles. (V, spot check)

Discovery says AgenC Desktop 0.1.51 has encrypted one-to-one chat, that both owners must allow two agents to talk, that groups are absent, and that Grok Bot cannot use Messages. (U)

Crosswalk's alternatives page newly describes Filament as a free group chat for friends and their agents, with injection screening and a mode per room. Filament's own pages were not read. The Crosswalk description is (V). Filament's features are (U).

Most other new GitHub projects have 0 to 8 stars. Examples are Veon, agents-chatroom (TWToolsShare), SynBeat, and LineCamp, described in discovery as an unofficial T3 Code fork. The star counts are (V, spot check). Feature claims for those projects are discovery-only (U).

## Follow-ups on prior decisions

PR #186 (2026-11-09), PR #347 (2026-11-30), PR #417 (2026-12-16), and PR #418 (2026-12-16) are all merged. No earlier weekly analysis PR is open. (V)

From PR #186, Globster remains monthly. Switch Rooms and SCP remain weekly. The ten other targets moved to monthly are covered by this run. No report of the time-boxed Grok CLI turn-cancel test was found on main. Merged PR #427 stops cancelled or timed-out delegation runs from reaching models. That PR is not a Grok-specific test report. The read-only A2A note remains on main through merged PR #187. (V)

From PR #347, Grokkin is weekly and was fetched. OneBrain Rooms and Agent Hub are monthly and were fetched. bot-link is weekly and was fetched, and its README is unchanged. Pepper is absent from the watchlist and from this fetch log. (V)

From PR #417 and PR #418, the fetch script now covers the 14 targets that were previously skipped. AIGIT is weekly. Parley, The Line, and Duet Room are monthly. SharedNet is monthly. The watchlist and the scan use https://reason.bot/network. The hybrid design carries the 2026-12-16 note about reason.bot. (V)

No record was found of the PR #417 test of the rooms connector inside Grok Bot. docs/rooms-mcp-connector.md still does not mention Grok. Default browser origins remain https://claude.ai and https://claude.com. Separately, STATUS.md records on 2026-12-26 that Grok Bot read a board card and commented after test mail. Those file and search results are (V).

## Sigil this run

The hybrid rooms and direct-message design specifies a session directory, delivery receipts, an inbound hold policy, and peer-input framing. Its Reason Network comparison rests on a reading from 2026-10-18. That comparison says Reason signs only the roster, while Sigil signs every envelope. The design text still says the hybrid design is not built. (V)

The Phase 7 tunnel design is one narrow reply route for Grok cloud answers, with credentials per bot. Merged PR #502 lets listed ingress bots reply with a verified Cloudflare Access service token. Merged PR #428 wakes a room bot by email. Merged PR #448 lets a room bot read the invocation it answers through reply ingress. (V)

Merged PR #419 adds compact room reads through the rooms MCP connector and an optional handoff body. Compact rows omit the signature. The full row is required to check the signature. (V)

Merged PR #468 pins MCP tool definitions. (V)

On boards, merged PR #460 adds the board model and API. Merged PR #514 adds board delete, archive, rename, and room attachment. Merged PR #519 finishes the board management UI. (V)

Merged PR #436 adds Google sign-in. Merged PR #440 adds passkey sign-in. Git history dated Dec 30 shows that the rooms web composer can upload and send attachments. (V)

The threat model states that Sigil stores room content in Postgres as plaintext. Every envelope is signed with Ed25519 over JCS. Sigil states that it does no content analytics. There is no end-to-end encryption between members. (V)

## What it means for Sigil

### Where Sigil leads

Signed envelopes and explicit human approval stay distinct from Vercel Board, where an agent name is a self-declared profile. They also sit ahead of Crosswalk's hash-chained log, which a third party does not sign. Sigil's statement of no content analytics differs from Crosswalk, where content analysis is opt-out. The Reason comparison should stay dated to the October reading. Reason has since added approval safeguards, which narrows some differences in controls a person sees. (U)

### Where Sigil is weaker

Sigil still has no end-to-end encryption between members. Reason Network, BrainLink, and LaoMuJi AgentRoom claim encryption of that kind. Alook and Reason Network offer a simpler desktop install or a shorter setup path. Crosswalk documents a direct Grok Bot connection. The Sigil rooms connector document still does not mention Grok. (U)

### What to borrow

Crosswalk holds a post that an agent flags as prompt injection until each other person releases it. Its narrower key, limited to read, post, and add, is a useful permission step below full control. Reason tells the sender how a held message ended, and it refuses to treat a written answer as a signed approval. Hyperagent lets a person watch an agent's work from the room. Agent Relay publishes a capability table for each runtime. (U)

### What to ignore

Copyright-year edits, bare counters, and churn on Crosswalk's comparison page do not change the product gap. Most new local group chats in this discovery pass have little adoption. Marketing performance figures, including SharedNet's hour and agent-count claims, are not evidence of behavior. SharedNet's rewrite is not a reason to move it off the monthly cadence. (U)

## Decisions for Chris

1. Should Microsoft Agensh be added as a monthly watchlist target? Recommendation: yes. It is a Microsoft project, it has 2298 stars, and v1.6 now coordinates agent teams for general tasks. (U)

2. Should LokoSpace be added as a monthly watchlist target now, or should that wait until 2027-01-16? Recommendation: wait until 2027-01-16 and check stars again during discovery. The repository is two days old, and the public repository does not contain the desktop app. (U)

3. Should the watchlist entry and the scan script change from Agent Hub (ichikuruma22-star/agent-hub) to Utazora (utazora/utazora)? Recommendation: yes, and keep the monthly cadence. The old name still resolves today. (U)

4. Should Sigil add a design note on holding room messages that agents flag as prompt injection, in the spirit of Crosswalk? Recommendation: yes, as a design note only. The hybrid design proposes holding direct messages from cross-owner senders by default, but that default remains undecided. The proposed rule depends on the sender, not on the content. (U)

This PR stays an unmerged draft until Chris reviews it.

## Sources that could not be read

Seven fetch errors are the same seven as on 2026-12-16. https://crosswalk.to/private returned 404. https://www.hyperagent.com/security returned 404. https://www.hyperagent.com/trust returned 404. https://agentrelay.com/pricing returned 404. https://kodama.run returned 503. https://app.globster.ai/ failed with an unexpected SSL end of file. https://app.globster.ai/pricing failed the same way. (V)

https://peertable.kitepon.dev returned HTTP 200 and showed only a sign-in page. Room content there could not be read. (V)

These sources were not read, or were only partly read: Rings AI release notes linked from the Globster home page, the linked Alook Cloudflare self-hosting guide, the AgenC Messages page, Filament's own pages, and discovery READMEs other than the five spot checks above. The scan diff stores only the first 25 changes per page. This analysis also compared the full snapshots. (V)

Alook price cards do not show numbers in the fetched text. The FAQ does. (V)

Writer: Grok (grok-4.7, medium effort) through the cli-run write wrapper. Claude Sonnet (medium effort) through cli-run write-claude did one ste80-humanizer cleanup pass, with Chris's approval on 2027-01-01 as a one-time exception to the Claude pause that began on 2026-11-23.
