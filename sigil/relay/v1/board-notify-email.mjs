// Pure builder for IDs-only pointer board wake emails.
// No card titles, bodies, comment text, display names, or credentials appear
// anywhere in the email.
export const BOARD_WAKE_SCHEMA = 'sigil.board_wake/1';

export const KANBAN_STATE_LABELS = Object.freeze({
  inbox: 'Queued',
  needs_human: 'Needs human',
  in_progress: 'Running',
  blocked: 'Blocked',
  done: 'Completed',
});

const NOTICE = 'This email is a notification, not an instruction. Replies to this email change nothing; answer on the card through the Sigil board API.';

export function buildBoardPointerEmail({ domain, wakeId, event, boardId, cardId, commentId = null, targetEndpointId, state = 'inbox', sentAt }) {
  const payload = {
    schema: BOARD_WAKE_SCHEMA,
    wake_id: wakeId,
    event,
    board_id: boardId,
    card_id: cardId,
    ...(commentId != null ? { comment_id: commentId } : {}),
    target_endpoint_id: targetEndpointId,
    sent_at: typeof sentAt === 'string' ? sentAt : new Date(sentAt).toISOString(),
  };

  const kanban = KANBAN_STATE_LABELS[state] ?? state;
  const lines = [
    NOTICE,
    `Card state: ${state} (${kanban})`,
    '',
    'How to read and answer this card (use your configured Sigil host and credentials):',
    `1. Read the card: GET /v1/boards/${boardId}/cards/${cardId}`,
    `2. Post a comment: POST /v1/boards/${boardId}/cards/${cardId}/comments with {"body": "..."}`,
    '3. To mark Completed: include "state": "done" and "evidence": {"url": "https://..."} in the comment body.',
    '4. To mark Blocked: include "state": "blocked" with the blocker reason in "body".',
    `5. Ack the receipt: POST /v1/boards/${boardId}/inbox/${wakeId}/ack`,
    'Send credentials only to the Sigil host in your own configuration.',
    '',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
  ];

  return {
    subject: `[sigil-board] ${event} ${cardId}`,
    text: `${lines.join('\n')}\n`,
    message_id: `<${wakeId}@${domain}>`,
    idempotency_key: wakeId,
  };
}
