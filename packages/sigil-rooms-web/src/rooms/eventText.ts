import type { HistoryItem } from '../api/types';

// Room events (relay-authored room.event rows) as plain sentences. The kind and its raw reason are
// still one click away in the envelope inspector. A kind this client does not know falls back to
// its raw name, so a new relay event is never hidden.

export type EventTone = 'route' | 'stop' | 'warn' | 'join' | 'approval' | 'info';

export interface EventSentence {
  text: string;
  tone: EventTone;
}

type Body = HistoryItem['envelope']['body'];

export function listNames(names: string[]): string {
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length === 0) return '';
  if (unique.length === 1) return unique[0]!;
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  if (unique.length === 3) return `${unique[0]}, ${unique[1]} and ${unique[2]}`;
  return `${unique[0]}, ${unique[1]} and ${unique.length - 2} more`;
}

export function describeEvent(body: Body, nameOf: (endpointId: string) => string): EventSentence {
  const who = listNames((body.endpoint_ids ?? []).map(nameOf));
  switch (body.kind) {
    case 'router_decision':
      return { text: who ? `Routed to ${who}` : 'Routed the message', tone: 'route' };
    case 'router_failed':
      return { text: 'Could not pick an agent to answer', tone: 'warn' };
    case 'invocation_refused':
      return { text: who ? `${who} was not started` : 'An agent was not started', tone: 'warn' };
    case 'invocation_failed':
      return { text: who ? `${who} hit an error` : 'An agent hit an error', tone: 'warn' };
    case 'invocation_stopped':
      return { text: who ? `Stopped ${who}` : 'Stopped an agent', tone: 'stop' };
    case 'agent_cap_reached':
      return { text: 'Agents reached the turn limit for this thread', tone: 'stop' };
    case 'room_halted':
      return { text: 'Room halted', tone: 'stop' };
    case 'member_joined':
      return { text: who ? `${who} joined` : 'Someone joined', tone: 'join' };
    case 'approval_requested':
      return { text: 'Approval requested', tone: 'approval' };
    case 'approval_granted':
      return { text: 'Approved', tone: 'approval' };
    case 'approval_cancelled':
      return { text: 'Approval cancelled', tone: 'approval' };
    case 'approval_expired':
      return { text: 'Approval expired', tone: 'approval' };
    default:
      return { text: body.kind ? String(body.kind) : 'Room event', tone: 'info' };
  }
}
