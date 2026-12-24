import { useEffect, useState } from 'react';
import { Mark, normalizeTheme, ThemeToggle } from '../auth/GateHeader';
import { DisplaySettings } from '../pages/DisplaySettings';
import { saveDensity, saveTextSize } from '../prefs';
import { BoardColumns } from '../boards/BoardColumns';
import { DecisionBlock } from '../boards/DecisionBlock';
import { Markdown } from '../boards/Markdown';
import { ApprovalCard } from '../rooms/ApprovalCard';
import { classifyRow, groupAgentStretches, NO_FOLD_GUARDS } from '../rooms/agentStretches';
import { FoldedRows } from '../rooms/CollapsedExchange';
import { RowView } from '../rooms/RowView';
import { SenderChip, senderName } from '../rooms/SenderChip';
import { ROW_TRUST_LABEL, type RowTrustException } from '../rooms/rowTrust';
import { RowTrustMark } from '../rooms/RowTrustMark';
import { continuations, groupKey } from '../rooms/senderGroups';
import './design.css';
import { agentStretch, asRow, boardCards, boardMembers, conversation, grantedHold, members, pendingHold, SAMPLE_NOW, stopEvents, unfoldedAgentStretch, VIEWER } from './samples';

// The design guide (#266): tokens, type scale, density and text size, and the real room cards
// mounted against fixed samples. Built only when VITE_ENABLE_DESIGN_ROUTE=true.

const TYPE_SCALE = [
  { cssVar: '--text-title', use: 'Page titles' },
  { cssVar: '--text-lg', use: 'Room title, section headings' },
  { cssVar: '--text-md', use: 'Message body (comfortable)' },
  { cssVar: '--text-sm', use: 'Metadata, compact body' },
  { cssVar: '--text-xs', use: 'Chips, trust marks, timestamps' },
];

const SWATCHES = [
  { cssVar: '--color-accent', use: 'Act here: active room, Send' },
  { cssVar: '--focus-ring', use: 'Keyboard focus' },
  { cssVar: '--trust-verified', use: 'Verified with a pinned key' },
  { cssVar: '--trust-attested', use: 'Relay attested' },
  { cssVar: '--trust-held', use: 'Held for approval' },
  { cssVar: '--color-bad', use: 'Failed' },
  { cssVar: '--color-paper-3', use: 'Own-row rule' },
];

const TRUST_STATES = Object.keys(ROW_TRUST_LABEL) as RowTrustException[];

function applyQueryOverrides() {
  const params = new URLSearchParams(window.location.search);
  const density = params.get('density');
  const text = params.get('text');
  if (density === 'compact' || density === 'comfortable') saveDensity(density);
  if (text === 'small' || text === 'default') saveTextSize(text);
  return normalizeTheme(params.get('theme') ?? 'dark');
}

export function DesignPage() {
  const [theme, setTheme] = useState(applyQueryOverrides);
  useEffect(() => { document.documentElement.setAttribute('data-theme', theme); }, [theme]);
  const continued = continuations(conversation.map(({ item, trust }) => groupKey(item, members, trust)));
  const parts = groupAgentStretches(agentStretch.map(asRow), (row) => classifyRow(row, members), NO_FOLD_GUARDS);
  const unfoldedParts = groupAgentStretches(unfoldedAgentStretch.map(asRow), (row) => classifyRow(row, members), NO_FOLD_GUARDS);
  const nameOf = (id: string, displayName?: string) => senderName(id, displayName, members);
  return (
    <main className="design-page">
      <header className="design-header">
        <h1 className="wordmark">
          <Mark />
          <span>Sigil <span className="wordmark__sub">design guide</span></span>
        </h1>
        <ThemeToggle theme={theme} onThemeChange={(next) => setTheme(normalizeTheme(next))} />
        <p className="endorsement">by Rewrite Labs</p>
      </header>

      <section aria-labelledby="design-brand" className="design-section">
        <h2 id="design-brand">Seal</h2>
        <div className="design-marks">
          <Mark size={16} /><Mark size={28} /><Mark size={48} />
          <img src="/favicon.svg" width={16} height={16} alt="Favicon at 16px" />
        </div>
      </section>

      <section aria-labelledby="design-type" className="design-section">
        <h2 id="design-type">Type scale</h2>
        <ul className="design-type">
          {TYPE_SCALE.map(({ cssVar, use }) => (
            <li key={cssVar}>
              <span style={{ fontSize: `var(${cssVar})` }}>{use}</span>
              <code>{cssVar}</code>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="design-color" className="design-section">
        <h2 id="design-color">Color roles</h2>
        <ul className="design-swatches">
          {SWATCHES.map(({ cssVar, use }) => (
            <li key={cssVar}>
              <span className="design-swatch" style={{ background: `var(${cssVar})` }} aria-hidden="true" />
              <span>{use}</span>
              <code>{cssVar}</code>
            </li>
          ))}
        </ul>
      </section>

      <DisplaySettings />

      <section aria-labelledby="design-trust" className="design-section">
        <h2 id="design-trust">Trust marks</h2>
        <p>Ordinary relay-attested rows carry no mark. These states always do.</p>
        <div className="design-trust">
          {TRUST_STATES.map((state) => <RowTrustMark key={state} state={state} />)}
        </div>
      </section>

      <section aria-labelledby="design-senders" className="design-section">
        <h2 id="design-senders">Sender chips</h2>
        <div className="design-senders">
          {members.map((member) => (
            <SenderChip key={member.endpoint_id} endpointId={member.endpoint_id} ownerId={member.owner_id} name={nameOf(member.endpoint_id, member.display_name)} members={members} viewer={VIEWER} />
          ))}
          <SenderChip endpointId="ep_stranger" ownerId="usr_x" name="ep_stranger" members={members} viewer={VIEWER} />
        </div>
      </section>

      <section aria-labelledby="design-room" className="design-section timeline">
        <h2 id="design-room">Room</h2>
        <ul>
          {conversation.map(({ item, trust }) => (
            <RowView key={item.message_id} row={asRow(item)} sender={VIEWER} members={members} trust={trust} continued={continued.has(item.message_id)} onReply={() => {}} />
          ))}
          <FoldedRows
            parts={parts}
            nameOf={(row) => row.item ? nameOf(row.item.envelope.sender.endpoint_id) : ''}
            renderEntry={(row) => <RowView key={row.key} row={row} sender={VIEWER} members={members} />}
          />
          <FoldedRows
            parts={unfoldedParts}
            nameOf={(row) => row.item ? nameOf(row.item.envelope.sender.endpoint_id) : ''}
            renderEntry={(row) => <RowView key={row.key} row={row} sender={VIEWER} members={members} onContinue={() => {}} />}
          />
          <ApprovalCard state={pendingHold} senderName="Codex" now={SAMPLE_NOW} />
          <ApprovalCard state={grantedHold} senderName="Codex" now={SAMPLE_NOW} />
          {stopEvents.map((item) => (
            <RowView key={item.message_id} row={asRow(item)} sender={VIEWER} members={members} onContinue={() => {}} />
          ))}
        </ul>
      </section>

      <section aria-labelledby="design-boards" className="design-section">
        <h2 id="design-boards">Boards</h2>
        <BoardColumns cards={boardCards} openId={boardCards[0]!.card_id} onOpen={() => {}} members={boardMembers} nameFor={nameOf} now={new Date(SAMPLE_NOW)} />
        <div className="design-decisions">
          <DecisionBlock card={boardCards[1]!} readOnlyReason={null} pending={false} onPick={() => {}} />
          <DecisionBlock card={boardCards[1]!} readOnlyReason="Only the board owner can decide." pending={false} onPick={() => {}} />
          <Markdown text={'### Plan\n\n- [x] Read the **spec**\n- [ ] Open the [pull request](https://github.com/example/repo/pull/1)\n\n> Keep it small.\n\n```\nnpm test\n```'} />
        </div>
      </section>
    </main>
  );
}
