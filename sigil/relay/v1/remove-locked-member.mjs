import { emitRoomEvent } from './room-events.mjs';
import { emitRoomHalted } from './room-dispatch.mjs';
import { memberIsHuman } from './room-policy.mjs';

// The caller locks the room first. Both operator and room manager removal
// stop work only when the last human endpoint leaves the room.
export async function removeLockedMember({ repository, client, room, target, registry, now, systemIdentity, inboxDepthLimit, stream }) {
  const roomId = room.conversation_id;
  const targetEndpointId = target.endpoint_id;
  await repository.removeRoomMember({ conversationId: roomId, endpointId: targetEndpointId, now }, client);
  // A human who leaves the room loses the work they started in it, the
  // way Stop cancels it. Not when another human endpoint of theirs stays.
  if (!target.owner_id || !(await memberIsHuman(target, repository, client, registry))) return;
  for (const member of await repository.listRoomMembers(roomId, client)) {
    if (member.owner_id === target.owner_id && await memberIsHuman(member, repository, client, registry)) return;
  }
  const rows = await repository.cancelRoomInvocations(roomId, { subjectHumanId: target.owner_id, now }, client);
  if (!systemIdentity) return;
  await Promise.all(rows.map(invocation =>
    emitRoomEvent({ identity: systemIdentity, repository, client, room, body: { kind: 'invocation_stopped', invocation_id: invocation.invocation_id, endpoint_ids: [invocation.endpoint_id], reason: 'stopped' }, idempotencyKey: `evt_stopped_${invocation.invocation_id}`, now, inboxDepthLimit, registered: registry, stream })
  ));
  await emitRoomHalted({ systemIdentity, repository, client, room, rows, reason: 'left', now, inboxDepthLimit, registered: registry, stream });
}
