import { describe, expect, it } from 'vitest';
import { describeEvent, listNames } from './eventText';

const names: Record<string, string> = { ep_claude: 'Claude', ep_codex: 'Codex', ep_grok: 'Grok', ep_hana: 'Hana' };
const nameOf = (id: string) => names[id] ?? id;

describe('listNames', () => {
  it('joins one to three names and summarises more', () => {
    expect(listNames([])).toBe('');
    expect(listNames(['Claude'])).toBe('Claude');
    expect(listNames(['Claude', 'Codex'])).toBe('Claude and Codex');
    expect(listNames(['Claude', 'Codex', 'Grok'])).toBe('Claude, Codex and Grok');
    expect(listNames(['Claude', 'Codex', 'Grok', 'Hana'])).toBe('Claude, Codex and 2 more');
    expect(listNames(['Claude', 'Claude'])).toBe('Claude');
  });
});

describe('describeEvent', () => {
  it('turns each relay event kind into a sentence that names the agents', () => {
    const cases: Array<[string, string[], string]> = [
      ['router_decision', ['ep_claude'], 'Routed to Claude'],
      ['router_failed', [], 'Could not pick an agent to answer'],
      ['invocation_refused', ['ep_codex'], 'Codex was not started'],
      ['invocation_failed', ['ep_grok'], 'Grok hit an error'],
      ['invocation_stopped', ['ep_claude', 'ep_codex'], 'Stopped Claude and Codex'],
      ['agent_cap_reached', ['ep_claude'], 'Agents reached the turn limit for this thread'],
      ['room_halted', [], 'Room halted'],
      ['member_joined', ['ep_hana'], 'Hana joined'],
      ['approval_granted', [], 'Approved'],
      ['approval_expired', [], 'Approval expired'],
    ];
    for (const [kind, endpoint_ids, text] of cases) expect(describeEvent({ kind, endpoint_ids }, nameOf).text).toBe(text);
  });

  it('still reads when the event names no endpoint', () => {
    expect(describeEvent({ kind: 'invocation_stopped', endpoint_ids: [] }, nameOf).text).toBe('Stopped an agent');
    expect(describeEvent({ kind: 'member_joined' }, nameOf).text).toBe('Someone joined');
  });

  it('shows an unknown kind by its raw name rather than hiding it', () => {
    expect(describeEvent({ kind: 'brand_new_kind', endpoint_ids: [] }, nameOf)).toEqual({ text: 'brand_new_kind', tone: 'info' });
  });
});
