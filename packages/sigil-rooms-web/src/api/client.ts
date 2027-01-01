import type { AttachmentRef } from '../rooms/attachmentRefs';
import type { RelayKey } from '../verify/verifyRow';
import type { Board, BoardInboxAckResponse, BoardInboxPage, BoardMember, BoardReadPosition, BoardWake, BoardWakesPage, CardDetail, CardMove, CardPage, CardUpdate, CardWrite, CommentPage, DecisionOption, NewCard } from './types';
import type { AdminHuman, AdminIdentity, AdminInvite, AdminList, AdminRoom, AdminRoomMember, AdminSession, NewAdminInvite } from './types';
import type { AckResult, ReadCursor,AgentRoomInvite, Contact, CreatedAgentRoomInvite, CreatedRoomInvite, GrantableRole, JoinRequest, JoinRequestQueue, OwnJoinRequest, RoomInvite, Session, HistoryPage, Invocation, InvokableBy, Member, MentionPage, ResponseMode, Room, RoomSearchPage, SendResult, StopResult, TicketResult } from './types';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;
  constructor(code: string, status: number, message: string, requestId?: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.requestId = requestId;
  }
}

export interface ClientOptions {
  /** 'cookie' sends the session cookie (same-origin, relative URLs, CSRF header) and never a bearer token. */
  mode?: 'token' | 'cookie';
  baseUrl: string;
  getToken?: () => string | null;
  onUnauthorized?: () => void;
  fetchImpl?: typeof fetch;
}

// One pending hold on a room envelope (#269). The held body is never sent. challenge_id and
// approval_url are null for everyone but the approving human. The other fields are optional so a
// client still renders against a relay that predates them.
export interface RoomApproval {
  approver_name: string;
  approval_url: string | null;
  challenge_id?: string | null;
  hold_id?: string | null;
  message_id?: string;
  sender_endpoint_id?: string;
  sender_name?: string;
  capabilities?: string[];
  created_at?: string | null;
  expires_at?: string | null;
}

// The approver's WebAuthn challenge for one held envelope (#255). The relay answers 404 to anyone
// but the approving human.
export interface ApprovalChallenge {
  challenge_id: string;
  webauthn_challenge: string;
  rp_id: string | null;
  expires_at: string | null;
}

// The four fields the relay reads from a signed assertion. Origin, rpId and user verification come
// from the signed bytes, never from the request body.
export interface ApprovalAssertion {
  credential_id: string;
  client_data_json: string;
  authenticator_data: string;
  signature: string;
}

// Boards (docs/boards.md). The relay decides every rule; the client only carries the request.
export interface BoardApi {
  listBoards(): Promise<Board[]>;
  createBoard(input: { name: string; room_id?: string | null }): Promise<{ board: Board }>;
  readBoard(boardId: string): Promise<{ board: Board; members: BoardMember[] }>;
  updateBoard(boardId: string, input: { name?: string; room_id?: string | null }): Promise<{ board: Board }>;
  archiveBoard(boardId: string): Promise<{ board: Board }>;
  deleteBoard(boardId: string): Promise<{ deleted: boolean; board_id: string }>;
  putBoardMember(boardId: string, input: { endpoint_id: string; may_wake: boolean }): Promise<{ members: BoardMember[] }>;
  removeBoardMember(boardId: string, memberId: string): Promise<{ members: BoardMember[] }>;
  listCards(boardId: string, changedSince?: number): Promise<CardPage>;
  readCard(boardId: string, cardId: string): Promise<CardDetail>;
  listComments(boardId: string, cardId: string, before?: number): Promise<CommentPage>;
  createCard(boardId: string, card: NewCard): Promise<CardWrite>;
  moveCard(boardId: string, cardId: string, move: CardMove): Promise<CardWrite>;
  updateCard(boardId: string, cardId: string, update: CardUpdate): Promise<CardWrite>;
  commentCard(boardId: string, cardId: string, body: string, mentions: string[]): Promise<{ wakes: BoardWake[] }>;
  proposeDecision(boardId: string, cardId: string, proposal: { question: string; options: DecisionOption[]; version: number }): Promise<CardWrite>;
  // Human only. The relay takes this from the board owner's own browser session and nothing else.
  pickDecision(boardId: string, cardId: string, optionId: string, version: number): Promise<CardWrite>;
  listBoardInbox(boardId: string, query?: { include_acked?: boolean; card_id?: string; reason?: 'assignment' | 'mention'; endpoint_id?: string; limit?: number; after_seq?: number }): Promise<BoardInboxPage>;
  ackBoardInboxItem(boardId: string, itemId: string): Promise<BoardInboxAckResponse>;
  ackBoardInboxThrough(boardId: string, seq: number): Promise<{ acked_count: number; read_position: BoardReadPosition }>;
  listBoardWakes(boardId: string, query?: { attention?: boolean; status?: BoardWake['status']; card_id?: string; stale_minutes?: number; limit?: number; before_wake_id?: string }): Promise<BoardWakesPage>;
  /** The relay answers with the new wake's outcome only, not the attention row. */
  redeliverBoardWake(boardId: string, wakeId: string): Promise<{ wake: BoardWake; original_wake_id: string }>;
}

// The operator's lists and writes (README, "Sign in with Google or GitHub"). Cookie mode only. The relay
// refuses everyone else, and refuses a write with PASSKEY_REQUIRED unless a passkey signed this session
// in less than five minutes ago.
export interface AdminApi {
  adminHumans(): Promise<AdminList<AdminHuman>>;
  adminIdentities(): Promise<AdminList<AdminIdentity>>;
  adminSessions(): Promise<AdminList<AdminSession>>;
  adminRooms(): Promise<AdminList<AdminRoom>>;
  adminRoomMembers(roomId: string): Promise<AdminList<AdminRoomMember>>;
  adminInvites(): Promise<AdminList<AdminInvite>>;
  createAdminInvite(invite: NewAdminInvite): Promise<{ invite_id: string; token: string }>;
  /** `revoked` is false when the invite was already used or revoked: nothing changed. */
  revokeAdminInvite(inviteId: string): Promise<{ revoked: boolean }>;
  revokeAdminIdentity(issuer: string, subject: string): Promise<void>;
  suspendHuman(humanId: string): Promise<void>;
  unsuspendHuman(humanId: string): Promise<void>;
  /** Ends every session the person has. Answers with how many. */
  endHumanSessions(humanId: string): Promise<number>;
  removeRoomMember(roomId: string, endpointId: string): Promise<void>;
}

export interface ApiClient extends BoardApi, AdminApi {
  listRooms(): Promise<Room[]>;
  createRoom(name: string, description?: string): Promise<Room>;
  history(roomId: string, afterSeq: string, limit?: number): Promise<HistoryPage>;
  historyBefore(roomId: string, beforeSeq: string | 'latest', limit?: number): Promise<HistoryPage>;
  searchHistory(roomId: string, query: string, beforeSeq?: string | null, limit?: number): Promise<RoomSearchPage>;
  sendMessage(roomId: string, text: string, idempotencyKey: string, threadRootId?: string, mentions?: string[], attachments?: AttachmentRef[]): Promise<SendResult>;
  uploadAttachment?(roomId: string, file: Blob, contentType?: string): Promise<AttachmentRef>;
  // Frees the quota an unsent upload holds.
  discardAttachment?(roomId: string, attachmentId: string): Promise<void>;
  continueThread(roomId: string, threadRootId: string): Promise<SendResult>;
  listMembers(roomId: string): Promise<Member[]>;
  // Attachment bytes (#276). The caller checks them against the signed reference. Optional so
  // older test doubles still type-check.
  getAttachment?(roomId: string, attachmentId: string): Promise<ArrayBuffer>;
  listApprovals(roomId: string): Promise<RoomApproval[]>;
  // In-room approve (#255). Optional so older test doubles still type-check.
  // challengeId names the hold the card shows: one message can be held more than once.
  approvalChallenge?(roomId: string, messageId: string, challengeId: string): Promise<ApprovalChallenge>;
  submitApprovalAssertion?(challengeId: string, assertion: ApprovalAssertion): Promise<void>;
  listAgentRoomInvites(roomId: string): Promise<AgentRoomInvite[]>;
  createAgentRoomInvite(roomId: string, endpointId: string): Promise<CreatedAgentRoomInvite>;
  revokeAgentRoomInvite(roomId: string, inviteId: string): Promise<void>;
  // Human invites and the join request queue (#272). Optional so older test doubles still type-check.
  listRoomInvites?(roomId: string): Promise<RoomInvite[]>;
  createRoomInvite?(roomId: string, name: string, role: GrantableRole): Promise<CreatedRoomInvite>;
  revokeRoomInvite?(roomId: string, inviteId: string): Promise<void>;
  listJoinRequests?(roomId: string): Promise<JoinRequestQueue>;
  decideJoinRequest?(roomId: string, requestId: string, decision: 'accept' | 'decline', role?: GrantableRole): Promise<JoinRequest>;
  listOwnJoinRequests?(): Promise<OwnJoinRequest[]>;
  withdrawJoinRequest?(requestId: string): Promise<void>;
  listInvocations(roomId: string): Promise<Invocation[]>;
  renameRoom(roomId: string, name: string): Promise<Room>;
  setResponseMode(roomId: string, endpointId: string, mode: ResponseMode): Promise<Member>;
  setInvokableBy(roomId: string, endpointId: string, mode: InvokableBy): Promise<Member>;
  stopRoom(roomId: string): Promise<StopResult>;
  ack(roomId: string, upToRoomSeq: string): Promise<AckResult>;
  readCursor(roomId: string): Promise<ReadCursor>;
  listMentions(cursor?: string): Promise<MentionPage>;
  roomKeys(roomId: string, endpointId: string): Promise<RelayKey[]>;
  wsTicket(): Promise<TicketResult>;
  me(): Promise<Session>;
  listContacts(): Promise<Contact[]>;
  createContact(login: string, displayName: string): Promise<Contact>;
  updateContact(contactId: string, displayName: string): Promise<Contact>;
  deleteContact(contactId: string): Promise<void>;
  logout(): Promise<void>;
}

// How long the in-room approval waits for the relay to answer the signed assertion.
export const APPROVAL_SUBMIT_TIMEOUT_MS = 30_000;

export function createClient({ mode = 'token', baseUrl, getToken, onUnauthorized, fetchImpl = (...args) => fetch(...args) }: ClientOptions): ApiClient {
  async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let response: Response;
    let text: string;
    try {
      if (mode === 'cookie') {
        // The session cookie is HttpOnly and travels on its own; the CSRF header is required on every non-GET.
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (method !== 'GET') headers['X-Sigil-CSRF'] = '1';
        response = await fetchImpl(path, {
          method,
          credentials: 'same-origin',
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        });
      } else {
        const token = getToken?.() ?? null;
        if (!token) throw new ApiError('UNAUTHENTICATED', 401, 'No token');
        // Only authorization and content-type: the relay's CORS allows exactly those.
        response = await fetchImpl(`${baseUrl}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        });
      }
      text = await response.text();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('NETWORK', 0, mode === 'cookie' ? "Can't reach the server." : `Can't reach relay at ${baseUrl}. Check --browser-origin.`);
    }
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (!response.ok) {
      if (response.status === 401) onUnauthorized?.();
      throw new ApiError(parsed?.code ?? `HTTP_${response.status}`, response.status, parsed?.message ?? response.statusText, parsed?.request_id);
    }
    return parsed as T;
  }

  const boardPath = (boardId: string) => `/v1/boards/${encodeURIComponent(boardId)}`;
  const cardPath = (boardId: string, cardId: string) => `${boardPath(boardId)}/cards/${encodeURIComponent(cardId)}`;

  // Attachment bytes. Same credentials as request(), but the body is binary.
  async function requestBytes(path: string): Promise<ArrayBuffer> {
    let response: Response;
    try {
      if (mode === 'cookie') {
        response = await fetchImpl(path, { method: 'GET', credentials: 'same-origin' });
      } else {
        const token = getToken?.() ?? null;
        if (!token) throw new ApiError('UNAUTHENTICATED', 401, 'No token');
        response = await fetchImpl(`${baseUrl}${path}`, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
      }
      if (response.ok) return await response.arrayBuffer();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('NETWORK', 0, "Can't reach the relay.");
    }
    if (response.status === 401) onUnauthorized?.();
    throw new ApiError(`HTTP_${response.status}`, response.status, response.statusText);
  }

  return {
    async getAttachment(roomId, attachmentId) {
      return requestBytes(`/v1/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(attachmentId)}`);
    },
    async discardAttachment(roomId, attachmentId) {
      await request<void>('DELETE', `/v1/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(attachmentId)}`);
    },
    async uploadAttachment(roomId, file, contentType) {
      const path = `/v1/rooms/${encodeURIComponent(roomId)}/attachments`;
      const type = contentType || file.type || 'application/octet-stream';
      let response: Response;
      let text: string;
      try {
        if (mode === 'cookie') {
          response = await fetchImpl(path, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': type, 'X-Sigil-CSRF': '1' },
            body: file,
          });
        } else {
          const token = getToken?.() ?? null;
          if (!token) throw new ApiError('UNAUTHENTICATED', 401, 'No token');
          response = await fetchImpl(`${baseUrl}${path}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': type },
            body: file,
          });
        }
        text = await response.text();
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError('NETWORK', 0, mode === 'cookie' ? "Can't reach the server." : `Can't reach relay at ${baseUrl}. Check --browser-origin.`);
      }
      let parsed: any = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      if (!response.ok) {
        if (response.status === 401) onUnauthorized?.();
        throw new ApiError(parsed?.code ?? `HTTP_${response.status}`, response.status, parsed?.message ?? response.statusText, parsed?.request_id);
      }
      // The answer also carries `code`; the relay rejects a signed reference with any extra field.
      const { attachment_id, media_type, bytes, sha256 } = parsed as AttachmentRef;
      return { attachment_id, media_type, bytes, sha256 };
    },
    async listBoards() {
      return (await request<{ items: Board[] }>('GET', '/v1/boards')).items;
    },
    createBoard(input) {
      return request('POST', '/v1/boards', input);
    },
    readBoard(boardId) {
      return request('GET', boardPath(boardId));
    },
    updateBoard(boardId, input) {
      return request('POST', `${boardPath(boardId)}/update`, input);
    },
    archiveBoard(boardId) {
      return request('POST', `${boardPath(boardId)}/archive`, {});
    },
    deleteBoard(boardId) {
      return request('DELETE', boardPath(boardId));
    },
    putBoardMember(boardId, input) {
      return request('POST', `${boardPath(boardId)}/members`, input);
    },
    removeBoardMember(boardId, memberId) {
      return request('POST', `${boardPath(boardId)}/members/${encodeURIComponent(memberId)}/remove`, {});
    },
    listCards(boardId, changedSince = 0) {
      return request('GET', `${boardPath(boardId)}/cards?limit=100&changed_since=${changedSince}`);
    },
    readCard(boardId, cardId) {
      return request('GET', cardPath(boardId, cardId));
    },
    listComments(boardId, cardId, before) {
      return request('GET', `${cardPath(boardId, cardId)}/comments${before === undefined ? '' : `?before=${before}`}`);
    },
    createCard(boardId, card) {
      return request('POST', `${boardPath(boardId)}/cards`, card);
    },
    moveCard(boardId, cardId, move) {
      return request('POST', `${cardPath(boardId, cardId)}/move`, move);
    },
    updateCard(boardId, cardId, update) {
      return request('POST', `${cardPath(boardId, cardId)}/update`, update);
    },
    commentCard(boardId, cardId, body, mentions) {
      return request('POST', `${cardPath(boardId, cardId)}/comments`, { body, mentions });
    },
    proposeDecision(boardId, cardId, proposal) {
      return request('POST', `${cardPath(boardId, cardId)}/decision`, proposal);
    },
    pickDecision(boardId, cardId, optionId, version) {
      return request('POST', `${cardPath(boardId, cardId)}/decision/pick`, { option_id: optionId, version });
    },
    listBoardInbox(boardId, query = {}) {
      const params = new URLSearchParams();
      if (query.include_acked) params.set('include_acked', 'true');
      if (query.card_id) params.set('card_id', query.card_id);
      if (query.reason) params.set('reason', query.reason);
      if (query.endpoint_id) params.set('endpoint_id', query.endpoint_id);
      if (query.limit) params.set('limit', String(query.limit));
      if (query.after_seq) params.set('after_seq', String(query.after_seq));
      const search = params.toString();
      return request('GET', `${boardPath(boardId)}/inbox${search ? `?${search}` : ''}`);
    },
    ackBoardInboxItem(boardId, itemId) {
      return request('POST', `${boardPath(boardId)}/inbox/${encodeURIComponent(itemId)}/ack`, {});
    },
    ackBoardInboxThrough(boardId, seq) {
      return request('POST', `${boardPath(boardId)}/inbox/ack-through`, { seq });
    },
    listBoardWakes(boardId, query = {}) {
      const params = new URLSearchParams();
      if (query.attention) params.set('attention', 'true');
      if (query.status) params.set('status', query.status);
      if (query.card_id) params.set('card_id', query.card_id);
      if (query.stale_minutes) params.set('stale_minutes', String(query.stale_minutes));
      if (query.limit) params.set('limit', String(query.limit));
      if (query.before_wake_id) params.set('before_wake_id', query.before_wake_id);
      const search = params.toString();
      return request('GET', `${boardPath(boardId)}/wakes${search ? `?${search}` : ''}`);
    },
    redeliverBoardWake(boardId, wakeId) {
      return request('POST', `${boardPath(boardId)}/wakes/${encodeURIComponent(wakeId)}/redeliver`, {});
    },
    adminHumans() {
      return request('GET', '/v1/admin/humans');
    },
    adminIdentities() {
      return request('GET', '/v1/admin/identities');
    },
    adminSessions() {
      return request('GET', '/v1/admin/sessions');
    },
    adminRooms() {
      return request('GET', '/v1/admin/rooms');
    },
    adminRoomMembers(roomId) {
      return request('GET', `/v1/admin/rooms/members?room_id=${encodeURIComponent(roomId)}`);
    },
    adminInvites() {
      return request('GET', '/v1/admin/invites');
    },
    createAdminInvite({ name, rooms, email }) {
      // A blank address still goes out as a pin, so the relay refuses it. It never turns into an open link.
      return request('POST', '/v1/admin/invites', { name, rooms, ...(email !== undefined ? { email, provider: 'google' } : {}) });
    },
    revokeAdminInvite(inviteId) {
      return request('POST', '/v1/admin/invites/revoke', { invite_id: inviteId });
    },
    async revokeAdminIdentity(issuer, subject) {
      await request<unknown>('POST', '/v1/admin/identities/revoke', { issuer, subject });
    },
    async suspendHuman(humanId) {
      await request<unknown>('POST', '/v1/admin/humans/suspend', { human_id: humanId });
    },
    async unsuspendHuman(humanId) {
      await request<unknown>('POST', '/v1/admin/humans/unsuspend', { human_id: humanId });
    },
    async endHumanSessions(humanId) {
      return (await request<{ sessions: number }>('POST', '/v1/admin/sessions/revoke', { human_id: humanId })).sessions;
    },
    async removeRoomMember(roomId, endpointId) {
      await request<unknown>('POST', '/v1/admin/rooms/remove-member', { room_id: roomId, endpoint_id: endpointId });
    },
    async listRooms() {
      return (await request<{ items: Room[] }>('GET', '/v1/rooms')).items;
    },
    async listApprovals(roomId) {
      return (await request<{ items: RoomApproval[] }>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/approvals`)).items;
    },
    async approvalChallenge(roomId, messageId, challengeId) {
      const { challenge_id, webauthn_challenge, rp_id, expires_at } = await request<ApprovalChallenge>(
        'GET', `/v1/rooms/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(messageId)}/challenge?challenge_id=${encodeURIComponent(challengeId)}`);
      // Never sign a hold other than the one asked for.
      if (challenge_id !== challengeId) throw new ApiError('APPROVAL_MISMATCH', 0, 'The relay answered for a different hold. Use the relay page.');
      return { challenge_id, webauthn_challenge, rp_id: rp_id ?? null, expires_at: expires_at ?? null };
    },
    async submitApprovalAssertion(challengeId, assertion) {
      // The signed assertion is the authorization: the route sits before the relay's auth gate, so
      // no bearer token or session cookie goes with it. Nothing from the reply is kept.
      const path = `/v1/approval-challenges/${encodeURIComponent(challengeId)}/assertion`;
      let response: Response;
      let text: string;
      // A stalled POST or body must not leave the card stuck in "signing": give up after 30s.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), APPROVAL_SUBMIT_TIMEOUT_MS);
      try {
        response = await fetchImpl(mode === 'cookie' ? path : `${baseUrl}${path}`, {
          method: 'POST',
          credentials: 'omit',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(assertion),
          signal: controller.signal,
        });
        text = await response.text();
      } catch {
        if (controller.signal.aborted) throw new ApiError('TIMEOUT', 0, "The relay didn't answer in time. Try again, or use the relay page.");
        throw new ApiError('NETWORK', 0, mode === 'cookie' ? "Can't reach the server." : `Can't reach relay at ${baseUrl}.`);
      } finally {
        clearTimeout(timeout);
      }
      if (response.ok) return;
      let parsed: any = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      throw new ApiError(parsed?.code ?? `HTTP_${response.status}`, response.status, parsed?.message ?? response.statusText, parsed?.request_id);
    },
    async createRoom(name, description) {
      return (await request<{ room: Room }>('POST', '/v1/rooms', { name, ...(description !== undefined ? { description } : {}) })).room;
    },
    history(roomId, afterSeq, limit = 100) {
      return request<HistoryPage>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/messages?after_seq=${encodeURIComponent(afterSeq)}&limit=${limit}`);
    },
    historyBefore(roomId, beforeSeq, limit = 100) {
      return request<HistoryPage>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/messages?before_seq=${encodeURIComponent(beforeSeq)}&limit=${limit}`);
    },
    searchHistory(roomId, query, beforeSeq = null, limit = 20) {
      const cursor = beforeSeq == null ? '' : `&before_seq=${encodeURIComponent(beforeSeq)}`;
      return request<RoomSearchPage>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/messages/search?q=${encodeURIComponent(query)}${cursor}&limit=${limit}`);
    },
    sendMessage(roomId, text, idempotencyKey, threadRootId, mentions, attachments) {
      return request<SendResult>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
        text,
        idempotency_key: idempotencyKey,
        ...(threadRootId ? { thread_root_id: threadRootId } : {}),
        ...(mentions && mentions.length > 0 ? { mentions } : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      });
    },
    continueThread(roomId, threadRootId) {
      // A fresh key per click: a double click posts twice, which the relay answers with 409 once the budget refilled.
      return request<SendResult>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/continue`, {
        thread_root_id: threadRootId,
        idempotency_key: `continue-${globalThis.crypto.randomUUID()}`,
      });
    },
    async listMembers(roomId) {
      return (await request<{ items?: Member[] }>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/members`)).items ?? [];
    },
    async listAgentRoomInvites(roomId) {
      return (await request<{ items: AgentRoomInvite[] }>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/agent-invites`)).items;
    },
    async createAgentRoomInvite(roomId, endpointId) {
      const { invite, invite_code } = await request<CreatedAgentRoomInvite>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/agent-invites`, { endpoint_id: endpointId });
      return { invite, invite_code };
    },
    async revokeAgentRoomInvite(roomId, inviteId) {
      await request<unknown>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/agent-invites/${encodeURIComponent(inviteId)}/revoke`);
    },
    async listRoomInvites(roomId) {
      return (await request<{ items: RoomInvite[] }>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/invites`)).items;
    },
    async createRoomInvite(roomId, name, role) {
      const { invite_id, link, token, admission } = await request<CreatedRoomInvite>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/invites`, { name, role, admission: 'request' });
      return { invite_id, role, admission, link, token };
    },
    async revokeRoomInvite(roomId, inviteId) {
      await request<unknown>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/invites/${encodeURIComponent(inviteId)}/revoke`);
    },
    async listJoinRequests(roomId) {
      const { pending, decided } = await request<JoinRequestQueue>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/join-requests`);
      return { pending, decided };
    },
    async decideJoinRequest(roomId, requestId, decision, role) {
      return (await request<{ request: JoinRequest }>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/join-requests/${encodeURIComponent(requestId)}/${decision}`, decision === 'accept' && role ? { role } : undefined)).request;
    },
    async listOwnJoinRequests() {
      return (await request<{ items: OwnJoinRequest[] }>('GET', '/v1/join-requests')).items;
    },
    async withdrawJoinRequest(requestId) {
      await request<unknown>('POST', `/v1/join-requests/${encodeURIComponent(requestId)}/withdraw`);
    },
    async listInvocations(roomId) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        // shortcut: a 500-row cap per active status; add pagination if a room may exceed the cap.
        const lists = await Promise.all((['queued', 'running'] as const).map((status) =>
          request<{ items: Invocation[] }>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/invocations?status=${status}&limit=500`, undefined, controller.signal),
        ));
        return lists.flatMap(({ items }) => items);
      } catch (error) {
        controller.abort();
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    },
    async renameRoom(roomId, name) {
      return (await request<{ room: Room }>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/rename`, { name })).room;
    },
    async setResponseMode(roomId, endpointId, mode) {
      return (await request<{ member: Member }>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(endpointId)}/response-mode`, { response_mode: mode })).member;
    },
    async setInvokableBy(roomId, endpointId, mode) {
      return (await request<{ member: Member }>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(endpointId)}/invokable-by`, { invokable_by: mode })).member;
    },
    async stopRoom(roomId) {
      const { code, cancelled } = await request<StopResult>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/stop`);
      return { code, cancelled };
    },
    ack(roomId, upToRoomSeq) {
      return request<AckResult>('POST', `/v1/rooms/${encodeURIComponent(roomId)}/ack`, { up_to_room_seq: upToRoomSeq });
    },
    readCursor(roomId) {
      return request<ReadCursor>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/ack`);
    },
    async listMentions(cursor) {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
      return request<MentionPage>('GET', `/v1/mentions${query}`);
    },
    async roomKeys(roomId, endpointId) {
      return (await request<{ keys: RelayKey[] }>('GET', `/v1/rooms/${encodeURIComponent(roomId)}/keys/${encodeURIComponent(endpointId)}`)).keys;
    },
    wsTicket() {
      return request<TicketResult>('POST', '/v1/rooms/ws-ticket');
    },
    me() {
      return request<Session>('GET', '/v1/auth/me');
    },
    async listContacts() {
      return (await request<{ items: Contact[] }>('GET', '/v1/me/contacts')).items;
    },
    async createContact(login, displayName) {
      return (await request<{ contact: Contact }>('POST', '/v1/me/contacts', { login, display_name: displayName })).contact;
    },
    async updateContact(contactId, displayName) {
      return (await request<{ contact: Contact }>('PUT', `/v1/me/contacts/${encodeURIComponent(contactId)}`, { display_name: displayName })).contact;
    },
    async deleteContact(contactId) {
      await request<void>('DELETE', `/v1/me/contacts/${encodeURIComponent(contactId)}`);
    },
    async logout() {
      await request<unknown>('POST', '/v1/auth/logout');
    },
  };
}
