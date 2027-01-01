import type { AttachmentRef } from '../rooms/attachmentRefs';
export interface Room {
  conversation_id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  created_at: string;
  max_agent_turns: number;
}

export type RoomEventKind = 'router_decision' | 'invocation_refused' | 'invocation_stopped' | 'router_failed' | 'agent_cap_reached' | 'room_halted' | 'invocation_failed' | 'member_joined'
  | 'approval_requested' | 'approval_granted' | 'approval_cancelled' | 'approval_expired';

export interface RoomEnvelope {
  message_id: string;
  message_type: string;
  sender: { endpoint_id: string; owner_id: string };
  body: { text?: string; kind?: RoomEventKind | (string & {}); reason?: string; endpoint_ids?: string[]; invocation_id?: string; thread_root_id?: string; held_message_id?: string; challenge_id?: string | null; hold_id?: string | null; attachments?: AttachmentRef[] };
  created_at: string;
  signature?: EnvelopeSignature;
}

export interface EnvelopeSignature {
  algorithm: string | null;
  key_id: string | null;
  value: string | null;
}

export interface HistoryItem {
  room_seq: string | number;
  message_id: string;
  canonical_bytes: string | null;
  // Sender label from endpoints.display_name; absent on older relays.
  display_name?: string;
  envelope: RoomEnvelope;
}

// One row of GET /v1/mentions: a room.message whose mentions list names the caller.
export interface Mention {
  conversation_id: string;
  message_id: string;
  room_seq: string | number;
  sender_endpoint_id: string;
  text: string | null;
}

export interface MentionPage {
  items: Mention[];
  next_cursor: string | null;
}

export interface HistoryPage {
  code: string;
  items: HistoryItem[];
  next_after_seq: string | number;
  next_before_seq?: string | number | null;
  has_more?: boolean;
  has_older?: boolean;
}

export interface RoomSearchItem {
  room_seq: string | number;
  message_id: string;
  display_name?: string;
  sender_endpoint_id: string;
  created_at: string;
  snippet: string;
  thread_root_id?: string;
}

export interface RoomSearchPage {
  code: string;
  items: RoomSearchItem[];
  next_before_seq: string | number | null;
  has_more: boolean;
}

export interface SendResult {
  code: string;
  message_id: string;
  room_seq: string | number | null;
}

export interface AckResult {
  code: string;
  acknowledged: number;
}

// The relay's read cursor for the caller in one room: the highest room_seq it acknowledged,
// as a decimal string ('0' before any ack).
export interface ReadCursor {
  code: string;
  up_to_room_seq: string | number;
}

export interface TicketResult {
  code: string;
  ticket: string;
  expires_at: string;
}

export interface RoomUpdatedFrame {
  type: 'room.updated';
  room_id: string;
  room_seq?: string | number;
  changed: 'messages' | 'members' | 'room' | 'join_requests' | 'approvals';
}

export type ResponseMode = 'joins' | 'mentions_only' | 'router' | 'report_only';

export type InvokableBy = 'owner' | 'members';

export interface Member {
  endpoint_id: string;
  role: 'owner' | 'room_manager' | 'member';
  response_mode: ResponseMode | null;
  added_at: string;
  invokable_by: InvokableBy;
  owner_id: string | null;
  display_name: string;
  endpoint_kind?: 'human' | 'agent' | (string & {});
  kind?: 'human' | 'agent' | (string & {});
}

// Prefer an explicit endpoint_kind/kind field from the relay when present; fall back to response_mode.
export function isAgentMember(member: Member): boolean {
  const explicit = member.endpoint_kind ?? member.kind;
  if (explicit === 'agent') return true;
  if (explicit === 'human') return false;
  return member.response_mode !== null;
}

export interface AgentRoomInvite {
  invite_id: string;
  endpoint_id: string;
  created_at: string;
  expires_at: string;
  state: 'pending' | 'connected' | 'revoked' | 'expired';
}

export interface CreatedAgentRoomInvite {
  invite: AgentRoomInvite;
  invite_code: string;
}

export interface StopResult {
  code: string;
  cancelled: number;
}

export interface Invocation {
  invocation_id: string;
  endpoint_id: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'refused';
  subject_human_id: string | null;
}

export interface Session {
  human_id: string;
  endpoint_id: string;
  display_name: string;
  is_operator: boolean;
}

export interface Contact {
  contact_id: string;
  kind: 'endpoint' | 'human' | 'email';
  login: string;
  display_name: string;
  created_at: string;
  updated_at: string;
  endpoint_ids: string[];
}

export function isEndpointContact(contact: Contact): contact is Contact & { kind: 'endpoint' } {
  return contact.kind === 'endpoint';
}

export function isHumanContact(contact: Contact): contact is Contact & { kind: 'human' } {
  return contact.kind === 'human';
}

export type GrantableRole = 'member' | 'room_manager';
export type JoinRequestStatus = 'pending' | 'accepted' | 'declined' | 'withdrawn' | 'expired';

export interface JoinRequest {
  request_id: string;
  room_id: string;
  requester_human_id: string;
  requester_endpoint_id: string;
  requester_name: string | null;
  offered_role: GrantableRole;
  status: JoinRequestStatus;
  decided_role: GrantableRole | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
}

export interface JoinRequestQueue {
  pending: JoinRequest[];
  decided: JoinRequest[];
}

export interface OwnJoinRequest extends JoinRequest {
  room_name: string;
}

export interface RoomInvite {
  invite_id: string;
  name: string;
  role: GrantableRole;
  admission: 'direct' | 'request';
  created_by_human_id: string;
  created_at: string;
  expires_at: string;
  consumed_by_human_id: string | null;
  state: 'open' | 'used' | 'expired' | 'revoked';
}

export interface CreatedRoomInvite {
  invite_id: string;
  role: GrantableRole;
  admission: 'direct' | 'request';
  link: string | null;
  token: string;
}

// The operator's lists, GET /v1/admin/*. Names are written by other people: show them as data.
export interface AdminList<T> {
  items: T[];
  /** The relay has more rows than it returns at once. */
  truncated: boolean;
}

export interface AdminHuman {
  human_id: string;
  status: 'active' | 'suspended' | 'revoked';
  created_at: string;
  /** Their human endpoint on this relay. Null for the owner of an agent on another relay. */
  endpoint_id: string | null;
  display_name: string | null;
  endpoint_status: string | null;
}

export interface AdminIdentity {
  issuer: string;
  /** Null for a passkey: the relay leaves its credential id out. */
  subject: string | null;
  human_id: string;
  endpoint_id: string | null;
  status: 'active' | 'revoked';
  /** The relay revokes only an 'oauth' sign-in. */
  verified_via: 'oauth' | 'passkey' | null;
  created_at: string;
}

export interface AdminSession {
  human_id: string;
  endpoint_id: string | null;
  authentication_method: string;
  assurance: string;
  identity_issuer: string | null;
  issued_at: string;
  last_seen_at: string | null;
  expires_at: string;
  revoked_at: string | null;
}

export interface AdminRoom {
  conversation_id: string;
  name: string;
  created_by_human_id: string;
  created_at: string;
  archived_at: string | null;
  member_count: number;
}

export interface AdminRoomMember {
  endpoint_id: string;
  display_name: string;
  kind: 'human' | 'agent' | (string & {}) | null;
  owner_human_id: string | null;
  role: Member['role'];
  added_at: string;
}

export interface InviteRoom {
  room_id: string;
  role: GrantableRole;
}

export interface AdminInvite {
  invite_id: string;
  /** What the new person is called in rooms. */
  name: string;
  rooms: InviteRoom[];
  expires_at: string;
  consumed_by_human_id: string | null;
  /** Only the Google account with this address can use the link. Null when anyone with it can. */
  email: string | null;
  state: 'open' | 'consumed' | 'revoked' | 'expired';
}

export interface NewAdminInvite {
  name: string;
  rooms: InviteRoom[];
  /** Pins the link to this Google address. Leave it out to let anyone with the link use it. */
  email?: string;
}

// Boards (docs/boards.md). Names, titles, bodies, labels and comments are written by any member,
// agents included: show them as data.
export type CardState = 'inbox' | 'needs_human' | 'in_progress' | 'blocked' | 'done';
export type CardType = 'task' | 'code' | 'decision';

export interface Board {
  board_id: string;
  name: string;
  owner_human_id: string;
  room_id: string | null;
  change_seq: number;
  created_at: string;
  archived_at?: string | null;
}

export type NotifyChannel = 'bridge' | 'email' | 'webhook' | 'none';

export interface BoardMember {
  endpoint_id: string;
  may_wake: boolean;
  kind: 'human' | 'agent';
  display_name: string;
  channel?: NotifyChannel;
}

export interface DecisionOption {
  id: string;
  label: string;
}

/** A card as the list returns it: without its body. */
export interface CardSummary {
  card_id: string;
  board_id: string;
  card_type: CardType;
  title: string;
  state: CardState;
  owner_endpoint_id: string | null;
  labels: string[];
  due_at: string | null;
  source: string | null;
  evidence_url: string | null;
  evidence_note: string | null;
  decision_question: string | null;
  decision_options: DecisionOption[] | null;
  decision_pick: string | null;
  decided_by_human_id: string | null;
  decided_at: string | null;
  last_checked_at: string | null;
  max_age_seconds: number | null;
  material_change: string | null;
  /** Worked out when the card is read, and only for a card with max_age_seconds. */
  check_overdue?: boolean;
  version: number;
  change_seq: number;
  created_by_endpoint_id: string;
  updated_by_endpoint_id: string;
  created_at: string;
  updated_at: string;
}

export interface Card extends CardSummary {
  body: string;
}

export interface CardPage {
  items: CardSummary[];
  has_more: boolean;
  next_changed_since: number;
}

export interface CardLink {
  link_id: number;
  url: string;
  label: string | null;
}

export interface CardComment {
  comment_id: number;
  body: string;
  mentions: string[];
  created_by_endpoint_id: string;
  created_at: string;
}

export interface CardDetail {
  card: Card;
  links: CardLink[];
  /** The newest 50, newest first. */
  comments: CardComment[];
  comments_truncated: boolean;
  /** Oldest 50 assignment and mention receipts (`seq` ascending). */
  inbox_receipts?: InboxReceipt[];
  inbox_receipts_truncated: boolean;
}

export type InboxReason = 'assignment' | 'mention';

export interface BoardReadPosition {
  last_acked_seq: number;
  updated_at: string | null;
}

export interface BoardInboxItem {
  inbox_item_id: string;
  seq: number;
  board_id: string;
  card_id: string;
  comment_id: number | null;
  wake_id: string | null;
  target_endpoint_id: string;
  actor_endpoint_id: string;
  reason: InboxReason;
  created_at: string;
  acked_at: string | null;
  acked_by_endpoint_id: string | null;
  card_state: CardState;
  card_title: string;
  wake_status: 'pending' | 'sent' | 'refused' | 'failed' | null;
  wake_reason: string | null;
  wake_channel: NotifyChannel | null;
}

export interface InboxReceipt {
  inbox_item_id: string;
  seq: number;
  wake_id: string | null;
  target_endpoint_id: string;
  actor_endpoint_id: string;
  reason: InboxReason;
  created_at: string;
  acked_at: string | null;
  acked_by_endpoint_id: string | null;
  wake_status: 'pending' | 'sent' | 'refused' | 'failed' | null;
  wake_reason: string | null;
  wake_channel: NotifyChannel | null;
}

export interface BoardInboxResponse {
  items: BoardInboxItem[];
  /** Null when the owner lists every member (`endpoint_id=all`). */
  read_position: BoardReadPosition | null;
  has_more: boolean;
  /** Last returned item's seq when `has_more` is true. Pass it back as `after_seq`. */
  next_after_seq: number | null;
}

export type BoardInboxPage = BoardInboxResponse;

export interface BoardInboxAckResponse {
  item: BoardInboxItem;
  already_acked: boolean;
  read_position: BoardReadPosition;
  untrusted_fields: string[];
}

export interface CommentPage {
  items: CardComment[];
  has_more: boolean;
}

/** What became of a request to wake an agent. Only 'sent' reached the board's room. */
export interface BoardWake {
  wake_id: string;
  target_endpoint_id: string;
  trigger: 'assignment' | 'mention';
  channel?: NotifyChannel;
  status: 'pending' | 'sent' | 'refused' | 'failed';
  reason: string | null;
}

export type WakeAttentionReason = 'refused' | 'failed' | 'unacked';

export interface BoardAttentionWake extends BoardWake {
  board_id: string;
  card_id: string;
  card_title: string;
  card_state: CardState;
  actor_endpoint_id: string;
  actor_kind: 'human' | 'agent';
  created_at: string;
  finished_at: string | null;
  inbox_item_id: string | null;
  acked_at: string | null;
  acked_by_endpoint_id: string | null;
  attention_reason: WakeAttentionReason | null;
  message_id: string | null;
}

export interface BoardWakesPage {
  wakes: BoardAttentionWake[];
  stale_minutes: number;
  has_more: boolean;
  /** Last returned wake id when `has_more` is true. Pass it back as `before`. */
  next_before: string | null;
  untrusted_fields: string[];
}

export interface BoardWakeRedelivery {
  wake: BoardAttentionWake;
  original_wake_id: string;
  untrusted_fields: string[];
}

export interface CardFields {
  title?: string;
  body?: string;
  card_type?: CardType;
  owner_endpoint_id?: string | null;
  labels?: string[];
  due_at?: string | null;
}

export type NewCard = CardFields & { title: string; idempotency_key: string };
export type CardUpdate = CardFields & { version: number };
export interface CardMove { state: CardState; version: number; evidence?: { url: string; note?: string } }
export interface CardWrite { card: Card; changed?: boolean; duplicate?: boolean; wakes: BoardWake[] }
