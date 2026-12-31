# Rooms web live walkthrough

- Date: 2026-11-22
- Answers: open question Q2 in [the redesign plan](2026-11-22-sigil-rooms-web-redesign-plan.md) (PR 250), "does the running client differ from main?", and grounds its "tired" diagnosis.
- Method: a throwaway dev stack built from `origin/main` `b466cfa`, driven in the built-in browser at 1440x900 and 375x812. Screenshots are in [`2026-11-22-rooms-web-live-walkthrough/`](2026-11-22-rooms-web-live-walkthrough/). They were captured downscaled, so read them for layout, not pixel detail.

## Verdict

1. **The running client on `127.0.0.1:5173` is stale.** It serves a build from 2026-10-30 that predates PR #166 and parts of PR #141. The relay behind it answers on port 8791, not 8765, which is why the plan's check found nothing on 8765.
2. **The "tired" diagnosis is partly right.** The cause is chrome repetition and one-size cards, not a muddled type scale. The type scale is already small (four sizes).
3. **The Grok-style centered column does not exist on main.** Cards are capped at 44rem but sit left of center, so the pane looks lopsided.
4. **Four state gaps the plan assumed are confirmed in the UI:** raw endpoint ids as senders, system events as one gray line, enum tags as the roster, and no feedback from Stop.
5. **Router, hold, and cap events were not reproduced.** See [limits](#limits-of-this-walkthrough).

## What ran

| Item | Value |
|---|---|
| Live stack (Chris's machine) | Relay on `127.0.0.1:8791`, rooms-web on `127.0.0.1:5173`, cookie auth through GitHub OAuth, Postgres. Started by the `SigilStack_*` scheduled tasks. |
| Walkthrough stack | `sigil relay up --port 7777` (in memory, no Postgres), `sigil-rooms-web --port 5199` built from the worktree, token auth. |
| Identity | Throwaway `usr_walk@local` human and one agent, generated with `sigil init` in a scratch folder. No real credential entered. The live stack was only read (its public `index.html` and assets). |
| Seed | Four rooms, 17 messages in `sigil-redesign`, one agent member in `joins` mode, one `@` mention to that agent. |

The walkthrough did not sign in to the live client. It uses GitHub OAuth for Chris's real account, and the task allowed a dev or test identity only.

## Running client versus main

The live `index.html` references `index-UMcvt_tv.js` and `index-CrPTvtD9.css`. Those files in `C:\dev\sigil-repo\packages\sigil-rooms-web\dist` are dated 2026-10-30 00:55. A fresh build of `origin/main` produces `index-BCuUwV-l.js` and `index-WJov5bbu.css`.

The JavaScript bundles have the same length (295054 bytes). The CSS differs by several rules, all from the narrow-viewport work (the table lists the main ones):

| Rule | Live (stale) | Main |
|---|---|---|
| `.timeline li` width | `max-width: 85%` | `width: min(85%, 44rem)` |
| `.room-header` height | `min-height: 64px` | `min-height: 56px`, tighter gap |
| `.sidebar` overflow | `overflow-y: auto` | `overflow: hidden auto`, with a `minmax(0, 1fr)` list grid |
| Mobile padding | none | tighter `.timeline`, `.composer`, `.room-header`, and card padding |

**Effect.** On a wide window the live client lets each card grow to 85% of the pane, so rows stretch across the screen. Main caps them at 704 px. If the "tired" feeling came from looking at the live client, part of it is this stale CSS.

**Fix.** Rebuild and restart: run `npm run build` in `packages/sigil-rooms-web` of `C:\dev\sigil-repo`, then restart rooms-web so the process serves the new `dist`. On the live Windows host that is the NSSM service (`Restart-Service SigilStack_rooms-web` from an elevated PowerShell); do not run `sigil service stop` there or start the deprecated `SigilStack_*` scheduled tasks (see `scripts/windows/README.md`). Elsewhere, use `sigil service stop` and `sigil service start`. The running process serves `dist` as built, so a merge to main does not reach the running client by itself. Do this before judging the redesign against the live UI.

**Docs drift.** `AGENTS.md` lists the relay at port 8765. The running relay is on 8791 (stream 8792, ingress 8796, public 8797), from `.sigil/service.json`.

## Findings by screen

Measurements come from the browser's computed styles on the worktree build.

### Room list and New room form

![Room list at desktop width](2026-11-22-rooms-web-live-walkthrough/desktop-room-list.jpg)

- Sidebar rows are a star and a name. No avatar, preview, time, unread count, or working dot.
- The New room form is a bare name field and Create button at the top of the sidebar. There is no purpose field (plan Q9). See [`desktop-new-room-form.jpg`](2026-11-22-rooms-web-live-walkthrough/desktop-new-room-form.jpg).
- There is no pinned shelf and no search.

### Room with history

![Room with the event row](2026-11-22-rooms-web-live-walkthrough/desktop-room-event-row.jpg)

| Measure | Value | Reading |
|---|---|---|
| Card width | 704 px (44rem) | The plan's target column width already exists. |
| Card position | left edge 400 px in a pane that starts at 272 px and is 1168 px wide | Cards are `justify-self: start`, so the column sits about 104 px left of the pane center, with 336 px empty on the right. |
| Card radius | 10 px | The plan's Grok reference is about 20 px. |
| Card padding | 16 px | In the Grok range (16 to 20 px). |
| Body text | 16 px, line height 24 px (1.5) | Close to the reference (16 to 17 px, taller line height). |
| Font sizes in use | 13, 14, 16, 20 px | Four sizes. The plan's concern that sizes "compete" is not borne out. |
| Surfaces | Card `oklch(0.21)` on page `oklch(0.17)`, plus a 0.8 px border on every card | Layered, but each card is also outlined. |

- Each message is three stacked lines of chrome (sender id plus time, body, a Reply link) for one line of text. Short messages look mostly empty. This repetition is the strongest source of the "tired" feel.
- Sender is the raw endpoint id (`ep_web@local`). Humans and agents look the same.
- Long lines wrap cleanly. See [`desktop-room-wrapping.jpg`](2026-11-22-rooms-web-live-walkthrough/desktop-room-wrapping.jpg).
- The room opens scrolled to the newest message. There is no New divider, no day divider, and no Jump to latest control.
- Timestamps use the mono face and the sender uses 13 px bold, which fits the plan's "mono marks machine fact" idea.

### Composer and mention picker

![Mention picker](2026-11-22-rooms-web-live-walkthrough/desktop-mention-picker.jpg)

- The composer is a full-width text area with a separate Send button. It is not a pill.
- Typing `@ep_c` opens a list holding one row, the bare endpoint id. It shows no response mode, no "will wake" cue, and no owner.
- There is no "Posting as" line.

### Roster

![Roster strip](2026-11-22-rooms-web-live-walkthrough/desktop-roster.jpg)

- Roster opens as a strip under the header, not a side panel. Each member shows enum tags: `owner`, `member`, `joins`, and `invokable by: owner`. These match the plan's "raw enums as the only roster UI" failure mode.
- On mobile the strip takes about a third of the viewport. See [`mobile-roster.jpg`](2026-11-22-rooms-web-live-walkthrough/mobile-roster.jpg).

### Threads

![Thread panel](2026-11-22-rooms-web-live-walkthrough/desktop-thread.jpg)

- The thread panel opens on the right and squeezes the timeline and composer. It has its own second composer. Cards shrink to about 610 px. The panel works but costs the main column its width.

### Events, Stop, and the working state

- Posting `@ep_claude@local summarize the plan` with no working agent produced a running invocation, then a `invocation_failed: CLI_START_FAILED` row. The row is one small gray centered line of raw text (`invocation_failed: CLI_START_FAILED`) with no sender, time, or explanation. The plan's SystemEventRow would replace this.
- While the invocation was `running`, the UI showed no "working" cue. `GET /v1/rooms/:id/invocations` returned a `running` item at the same time, which confirms the status line is purely client work.
- **Stop is always visible and always red, even with nothing running.** Clicking it with no work queued gave no toast, no state change, and no event. See [`desktop-stop-idle.jpg`](2026-11-22-rooms-web-live-walkthrough/desktop-stop-idle.jpg). The plan's three scope labels need a visible result as well.

### Settings

![Settings](2026-11-22-rooms-web-live-walkthrough/desktop-settings.jpg)

- Settings shows only Contacts. On this dev relay it printed `Rooms are unavailable (DATABASE_UNAVAILABLE)`, because contacts need Postgres and the dev relay is in memory. This is a stack artifact, not a client defect. The error text is raw, which is a smaller finding.

### Mobile (375 px)

| Screen | Observation |
|---|---|
| [Empty state](2026-11-22-rooms-web-live-walkthrough/mobile-empty.jpg) | The top bar overflows. The theme toggle and Sign out sit past the right edge of the 375 px viewport, and `Live` touches the edge. Whether the bar scrolls sideways was not tested. |
| [Rooms drawer](2026-11-22-rooms-web-live-walkthrough/mobile-drawer-new-room.jpg) | The hamburger opens a drawer with the New room form and the list. It works. Create is disabled until a name is typed. |
| [Room](2026-11-22-rooms-web-live-walkthrough/mobile-room.jpg) | Cards fill the width and read well. The header, Roster, and Stop all fit. |
| [Roster](2026-11-22-rooms-web-live-walkthrough/mobile-roster.jpg) | The strip takes about a third of the screen and wraps the `invokable by` tag onto a second line. |

Page scroll width equals viewport width, so there is no page-level horizontal overflow. The off-screen controls belong to the top bar.

## Comparison with the plan

| Plan claim | Live result |
|---|---|
| Type scale causes the "tired" feel (section 5, item 2). | **Not supported.** Four sizes, one 16 px body. Repeated per-card chrome and raw ids are the likelier cause. Keep the density tokens; deprioritize the type-scale rework. |
| Grok reference: centered 44rem column. | **Gap.** Width is already 44rem but left-aligned. Centering is a one-line layout change. The 20 px radius, the pill composer, and the borderless surfaces are not present. |
| Two-tier sidebar with previews. | **Gap confirmed.** Rows are star plus name only. |
| Sender chips and avatars. | **Gap confirmed.** Raw endpoint ids for every sender. |
| Status line from `/invocations`. | **Confirmed feasible.** A `running` invocation exists with no UI cue. |
| SystemEventRow. | **Gap confirmed.** `invocation_failed` shows as raw text. |
| Roster as sentences. | **Gap confirmed.** Enum tags only. |
| Stop labels. | **Extend.** Stop needs an idle state and a result message, not only labels. |
| Purpose in create-room. | **Gap confirmed.** No field. |
| Mobile drawer works (PR #166). | **Confirmed on main**, but the topbar clips controls, which the plan does not list. Add it. |

## Additions for the plan

1. Rebuild and restart the live client before using it as a visual baseline.
2. Center the timeline column. Treat it as a small P0 item separate from the Grok-style rework.
3. Fix the mobile top bar so the theme toggle and Sign out stay reachable (collapse them into the drawer or a menu).
4. Give Stop an idle state (disabled or hidden) and a confirmation line.
5. Fold Reply into a row menu. It repeats on every card and adds a chrome line to each one.
6. Correct the relay port in `AGENTS.md` (8791, not 8765).

## Limits of this walkthrough

- **Router, hold, and cap events were not reproduced.** Reproducing them needs a working agent bridge. The `claude` bridge spawns a fixed CLI command, so a stub could not stand in, and running the real CLI would spend usage. The `agent_cap_reached`, `router_decision`, and `room_halted` rows therefore remain unseen. The one event seen is `invocation_failed`.
- **No agent reply was rendered.** Agent-authored rows, the agent versus human distinction, and thread folding are unseen. Only human rows and one failure event were on screen.
- **The live client was not signed in to.** Live differences come from its served assets, not from walking its screens.
- **Light theme, the New room submit path, and invites** were not walked.
- Screenshots are downscaled captures from the built-in browser.

## Statechart check

A TLA+ model of the invocation lifecycle checks four rules, each written as what you should see on screen. Source and configs are in [statechart/](2026-11-22-rooms-web-live-walkthrough/statechart/). TLC explored 16 states for today's client and 18 for the plan's status line.

| Rule | Today | With the plan's status line |
|---|---|---|
| WorkingVisible: a running agent shows a working cue | Breaks | Holds |
| StopFeedback: pressing Stop shows a result | Breaks | Holds |
| FailureExplained: a failure shows a plain sentence | Breaks | **Breaks** |
| CapOffered: a capped room shows Continue | Breaks | **Breaks** |

Bug paths on the plan's design:

- FailureExplained: mention the agent, the agent starts, the agent fails to start, you press Stop with nothing running. The "nothing to stop" note replaces the failure sentence.
- CapOffered: two mention-and-start rounds, the agent uses its last turn, you press Stop with nothing running. The note replaces the Continue offer.

**Plan change.** The "nothing to stop" message must be a transient toast. The failure line and the cap banner stay on screen until the state changes.

Only the idle Stop press and the failed invocation were seen live. The raw cap row and raw stopped row are inferred from the same raw-event path. The model leaves out threads, roster permissions, the router's choice, `room_halted`, and a reply that lands after Stop.

<details><summary>Mermaid source: today's client</summary>

~~~mermaid
---
title: "Rooms client: what the screen shows while an agent works"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: Breaks CapOffered or FailureExplained or StopFeedback or WorkingVisible
    lg1: Path to the CapOffered or FailureExplained or StopFeedback or WorkingVisible bug
  }
  class lg0 breaks
  class lg1 bugPath
  s0: Idle
  s1: Idle, Stop pressed, screen unchanged
  s2: Mention sent, agent not started
  s3: Agent running, screen shows nothing
  s4: Stopped, raw event line
  s5: Failed, raw code line
  s6: Replied
  s7: Failed, raw code line, Stop pressed
  s8: Replied, Stop pressed, screen unchanged
  s9: Capped, raw event line
  [*] --> s0
  s0 --> s1: you press Stop [nothing is running]
  s0 --> s2: you mention the agent
  s1 --> s2: you mention the agent
  s2 --> s3: the agent starts
  s2 --> s4: you press Stop [work is running]
  s3 --> s4: you press Stop [work is running]
  s3 --> s5: the agent fails to start
  s3 --> s6: the agent replies
  s4 --> s2: you mention the agent
  s5 --> s2: you mention the agent
  s5 --> s7: you press Stop [nothing is running]
  s6 --> s2: you mention the agent
  s6 --> s8: you press Stop [nothing is running]
  s7 --> s2: you mention the agent
  s8 --> s2: you mention the agent
  s3 --> s9: the agent uses its last turn
  s9 --> s0: you press Continue
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s0 bugPath
  class s1 breaks
  class s1 bugPath
  class s2 bugPath
  class s3 breaks
  class s3 bugPath
  class s4 breaks
  class s5 breaks
  class s5 bugPath
  class s6 bugPath
  class s7 breaks
  class s8 breaks
  class s9 breaks
  class s9 bugPath

~~~

</details>

<details><summary>Mermaid source: with the plan's status line</summary>

~~~mermaid
---
title: "Rooms client: what the screen shows while an agent works"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: Breaks CapOffered or FailureExplained
    lg1: Path to the CapOffered or FailureExplained bug
  }
  class lg0 breaks
  class lg1 bugPath
  s0: Idle
  s1: Mention sent, agent not started
  s2: Idle, Stop pressed, screen unchanged
  s3: Stopped, result shown
  s4: Agent running, working cue shown
  s5: Failed, plain sentence
  s6: Replied
  s7: Stopped, Stop note replaced the message
  s8: Failed, Stop note replaced the message
  s9: Replied, Stop pressed, screen unchanged
  s10: Capped, Continue offered
  s11: Capped, Stop note replaced the message
  [*] --> s0
  s0 --> s1: you mention the agent
  s0 --> s2: you press Stop [nothing is running]
  s1 --> s3: you press Stop [work is running]
  s1 --> s4: the agent starts
  s2 --> s1: you mention the agent
  s3 --> s1: you mention the agent
  s3 --> s7: you press Stop [nothing is running]
  s4 --> s3: you press Stop [work is running]
  s4 --> s5: the agent fails to start
  s4 --> s6: the agent replies
  s5 --> s1: you mention the agent
  s5 --> s8: you press Stop [nothing is running]
  s6 --> s1: you mention the agent
  s6 --> s9: you press Stop [nothing is running]
  s7 --> s1: you mention the agent
  s8 --> s1: you mention the agent
  s9 --> s1: you mention the agent
  s4 --> s10: the agent uses its last turn
  s10 --> s0: you press Continue
  s10 --> s11: you press Stop [nothing is running]
  s11 --> s0: you press Continue
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s0 bugPath
  class s1 bugPath
  class s4 bugPath
  class s5 bugPath
  class s6 bugPath
  class s8 breaks
  class s8 bugPath
  class s10 bugPath
  class s11 breaks
  class s11 bugPath

~~~

</details>
