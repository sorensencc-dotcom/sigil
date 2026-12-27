// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createClient, type ApiClient } from './client';

function make(answer: unknown = { code: 'OK', items: [], truncated: false }) {
  const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(answer), { status: 200 }));
  const client = createClient({ mode: 'cookie', baseUrl: '', fetchImpl: fetchImpl as unknown as typeof fetch });
  const sent = () => {
    const [url, init] = fetchImpl.mock.calls[0]! as [string, RequestInit];
    return { url, method: init.method, csrf: (init.headers as Record<string, string>)['X-Sigil-CSRF'], body: init.body === undefined ? undefined : JSON.parse(String(init.body)) as unknown };
  };
  return { client, sent };
}

describe('admin requests', () => {
  it.each<[string, (client: ApiClient) => Promise<unknown>]>([
    ['/v1/admin/humans', (client) => client.adminHumans()],
    ['/v1/admin/identities', (client) => client.adminIdentities()],
    ['/v1/admin/sessions', (client) => client.adminSessions()],
    ['/v1/admin/rooms', (client) => client.adminRooms()],
    ['/v1/admin/rooms/members?room_id=room%2F1%26x', (client) => client.adminRoomMembers('room/1&x')],
    ['/v1/admin/invites', (client) => client.adminInvites()],
  ])('reads %s and keeps the truncated mark', async (url, call) => {
    const { client, sent } = make({ code: 'OK', items: [], truncated: true });
    expect(await call(client)).toMatchObject({ items: [], truncated: true });
    expect(sent()).toMatchObject({ url, method: 'GET' });
  });

  it.each<[string, unknown, (client: ApiClient) => Promise<unknown>]>([
    ['/v1/admin/invites', { name: 'Kai', rooms: [{ room_id: 'r', role: 'member' }] }, (client) => client.createAdminInvite({ name: 'Kai', rooms: [{ room_id: 'r', role: 'member' }] })],
    ['/v1/admin/invites', { name: 'Kai', rooms: [], email: 'kai@example.com', provider: 'google' }, (client) => client.createAdminInvite({ name: 'Kai', rooms: [], email: 'kai@example.com' })],
    // The relay refuses a blank address. Leaving it out would make a link anyone can use.
    ['/v1/admin/invites', { name: 'Kai', rooms: [], email: '', provider: 'google' }, (client) => client.createAdminInvite({ name: 'Kai', rooms: [], email: '' })],
    ['/v1/admin/invites/revoke', { invite_id: 'i' }, (client) => client.revokeAdminInvite('i')],
    ['/v1/admin/identities/revoke', { issuer: 'https://github.com', subject: '42' }, (client) => client.revokeAdminIdentity('https://github.com', '42')],
    ['/v1/admin/humans/suspend', { human_id: 'h' }, (client) => client.suspendHuman('h')],
    ['/v1/admin/humans/unsuspend', { human_id: 'h' }, (client) => client.unsuspendHuman('h')],
    ['/v1/admin/sessions/revoke', { human_id: 'h' }, (client) => client.endHumanSessions('h')],
    ['/v1/admin/rooms/remove-member', { room_id: 'r', endpoint_id: 'ep' }, (client) => client.removeRoomMember('r', 'ep')],
  ])('posts %s with %j and the CSRF header', async (url, body, call) => {
    const { client, sent } = make({ code: 'OK' });
    await call(client);
    expect(sent()).toEqual({ url, method: 'POST', csrf: '1', body });
  });

  it('answers with what the relay did', async () => {
    expect(await make({ code: 'OK', sessions: 3 }).client.endHumanSessions('h')).toBe(3);
    expect(await make({ code: 'OK', revoked: false }).client.revokeAdminInvite('i')).toMatchObject({ revoked: false });
  });
});
