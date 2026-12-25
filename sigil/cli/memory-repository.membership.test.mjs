import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRepository } from './memory-repository.mjs';

test('a removed room member is no longer a conversation member, whatever they sent before', async () => {
  const repository = createMemoryRepository();
  await repository.createRoom({ conversationId: 'conv_room', workspaceId: 'ws_1', name: 'room', createdByHumanId: 'usr_1', ownerEndpointId: 'ep_owner' });
  await repository.addRoomMember({ conversationId: 'conv_room', endpointId: 'ep_member', role: 'member', addedByHumanId: 'usr_1' });
  assert.equal(await repository.isConversationMember('ep_member', 'conv_room'), true);
  await repository.persistAcceptedEnvelope({ message_id: 'msg_1', canonical_hash: 'h', envelope: { message_id: 'msg_1', conversation_id: 'conv_room', idempotency_key: 'k1', sender: { endpoint_id: 'ep_member' }, created_at: '2026-12-25T00:00:00Z' } });
  await repository.removeRoomMember({ conversationId: 'conv_room', endpointId: 'ep_member' });
  assert.equal(await repository.isConversationMember('ep_member', 'conv_room'), false);
});
