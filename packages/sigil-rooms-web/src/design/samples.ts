import type { RoomApproval } from '../api/client';
import type { BoardMember, CardSummary, EnvelopeSignature, HistoryItem, Member } from '../api/types';
import type { HoldState } from '../rooms/holds';
import type { Row } from '../rooms/mergeRows';
import type { RowTrustException } from '../rooms/rowTrust';

// Fixed sample data for the /design guide. It goes through the same components and pure rules as
// the console, so the guide cannot drift from what a room shows.

export const VIEWER = 'ep_you';

export const members: Member[] = [
  { endpoint_id: VIEWER, role: 'owner', response_mode: null, added_at: 't', invokable_by: 'owner', owner_id: 'usr_you', display_name: 'You' },
  { endpoint_id: 'ep_hana', role: 'member', response_mode: null, added_at: 't', invokable_by: 'members', owner_id: 'usr_hana', display_name: 'Hana' },
  { endpoint_id: 'ep_claude', role: 'member', response_mode: 'joins', added_at: 't', invokable_by: 'members', owner_id: 'usr_you', display_name: 'Claude' },
  { endpoint_id: 'ep_codex', role: 'member', response_mode: 'mentions_only', added_at: 't', invokable_by: 'members', owner_id: 'usr_hana', display_name: 'Codex' },
];

const SIGNED = (keyId: string): EnvelopeSignature => ({ algorithm: 'Ed25519', key_id: keyId, value: 'c2lnbmF0dXJl' });
const start = Date.parse('2026-11-30T14:00:00Z');
let seq = 100;

function message(sender: string, text: string, minutes: number, signature: EnvelopeSignature | undefined = SIGNED(`key_${sender}`)): HistoryItem {
  seq += 1;
  const id = `msg_${seq}`;
  return {
    room_seq: String(seq),
    message_id: id,
    canonical_bytes: null,
    envelope: {
      message_id: id,
      message_type: 'room.message',
      sender: { endpoint_id: sender, owner_id: members.find((member) => member.endpoint_id === sender)?.owner_id ?? 'usr_unknown' },
      body: { text },
      created_at: new Date(start + minutes * 60_000).toISOString(),
      signature,
    },
  };
}

function event(kind: string, minutes: number, body: HistoryItem['envelope']['body'] = {}): HistoryItem {
  seq += 1;
  const id = `evt_${seq}`;
  return {
    room_seq: String(seq),
    message_id: id,
    canonical_bytes: null,
    envelope: { message_id: id, message_type: 'room.event', sender: { endpoint_id: 'relay', owner_id: 'relay' }, body: { kind, ...body }, created_at: new Date(start + minutes * 60_000).toISOString(), signature: SIGNED('relay') },
  };
}

export const asRow = (item: HistoryItem): Row => ({ key: `seq:${item.room_seq}`, seq: BigInt(item.room_seq), item });

// The main sample conversation: grouping, own rows, agent rows, and one row per trust exception.
export interface SampleRow { item: HistoryItem; trust: RowTrustException | null }

export const conversation: SampleRow[] = [
  { item: message('ep_hana', 'Morning. Can someone check the release gate before noon?', 0), trust: null },
  { item: message('ep_hana', 'The Windows job flaked once yesterday.', 1), trust: null },
  { item: message(VIEWER, 'On it. @Claude, rerun the live gate and post the counts.', 2), trust: null },
  { item: message(VIEWER, 'Only the live gate, not the full suite.', 3), trust: null },
  { item: message('ep_claude', 'Running the live gate now. I will post counts when it finishes.', 4), trust: null },
  { item: message('ep_claude', 'Live gate: 412 passed, 0 failed.', 9), trust: 'pinned' },
  { item: message('ep_codex', 'The signature on this row did not match its key.', 10), trust: 'failed' },
  { item: message('ep_codex', 'Deploying the tag needs an approval.', 11), trust: 'held' },
  { item: message('ep_hana', 'Forwarded from an older relay.', 12, undefined), trust: 'unsigned' },
  { item: message('ep_hana', 'Signed with a scheme this browser cannot check.', 13, { algorithm: 'RSA', key_id: 'key_rsa', value: 'eA' }), trust: 'unverified' },
  { item: message('ep_claude', 'Checking this row against the relay key.', 14), trust: 'checking' },
];

// Three agent turns in a row: the fold rule collapses them into one card.
export const agentStretch: HistoryItem[] = [
  message('ep_claude', 'Codex, can you diff the lockfile?', 20),
  message('ep_codex', 'Two packages changed: axe-core and its Playwright adapter.', 21),
  message('ep_claude', 'Both pinned to exact versions. Looks fine.', 22),
];

// A flagged agent stretch (turn cap reached): FoldedRows keeps it open with a .fold-notice.
export const unfoldedAgentStretch: HistoryItem[] = [
  message('ep_claude', 'Checking the remaining release-gate shards.', 25),
  message('ep_codex', 'Shard 2 passed; starting shard 3.', 26),
  message('ep_claude', 'Summarizing shard 3 results before handoff.', 27),
  event('agent_cap_reached', 28, { reason: 'agent turn cap reached', thread_root_id: 'msg_115' }),
];

export const stopEvents: HistoryItem[] = [
  event('agent_cap_reached', 30, { reason: 'agent turn cap reached', thread_root_id: 'msg_101' }),
  event('room_halted', 31, { reason: 'halted by You' }),
];

const holdApproval: RoomApproval = {
  approver_name: 'You',
  approval_url: 'https://relay.example.test/approvals/hold_1',
  message_id: 'msg_held',
  sender_endpoint_id: 'ep_codex',
  sender_name: 'Codex',
  capabilities: ['deploy.tag'],
  created_at: new Date(start + 11 * 60_000).toISOString(),
  expires_at: new Date(start + 26 * 60_000).toISOString(),
};

export const pendingHold: HoldState = {
  eventId: 'evt_hold',
  heldMessageId: 'msg_held',
  senderEndpointId: 'ep_codex',
  reason: 'deploy.tag',
  outcome: null,
  approval: holdApproval,
};

export const grantedHold: HoldState = { ...pendingHold, eventId: 'evt_hold_done', outcome: 'granted', approval: null };

// The countdown reads 15 minutes against this clock.
export const SAMPLE_NOW = start + 11 * 60_000;

export const boardMembers: BoardMember[] = members.map((member) => ({
  endpoint_id: member.endpoint_id,
  display_name: member.display_name ?? member.endpoint_id,
  kind: member.response_mode === null ? 'human' : 'agent',
  may_wake: false,
}));

function card(id: string, fields: Partial<CardSummary>): CardSummary {
  const at = new Date(start).toISOString();
  return {
    card_id: id, board_id: 'board_sample', card_type: 'task', title: id, state: 'inbox', owner_endpoint_id: null, labels: [], due_at: null,
    source: null, evidence_url: null, evidence_note: null, decision_question: null, decision_options: null, decision_pick: null,
    decided_by_human_id: null, decided_at: null, last_checked_at: null, max_age_seconds: null, material_change: null,
    version: 1, change_seq: 1, created_by_endpoint_id: VIEWER, updated_by_endpoint_id: VIEWER, created_at: at, updated_at: at, ...fields,
  };
}

export const boardCards: CardSummary[] = [
  card('card_1', { title: 'Draft the release notes', owner_endpoint_id: 'ep_claude', labels: ['release', 'docs'], due_at: '2026-12-04T17:00:00Z' }),
  card('card_2', {
    title: 'Choose the release day', state: 'needs_human', card_type: 'decision', owner_endpoint_id: VIEWER, due_at: '2026-11-28T17:00:00Z',
    decision_question: 'Which day should the release go out?', decision_options: [{ id: 'tue', label: 'Tuesday' }, { id: 'thu', label: 'Thursday, after the backup drill' }],
  }),
  card('card_3', { title: 'Watch the backup job', state: 'in_progress', owner_endpoint_id: 'ep_codex', max_age_seconds: 3600, check_overdue: true }),
  card('card_4', { title: 'Fix the sign-in link', state: 'done', card_type: 'code', labels: ['web'], evidence_url: 'https://github.com/example/repo/pull/1' }),
];
