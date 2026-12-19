export const OPERATION_REGISTRY = Object.freeze({
  sendTask: Object.freeze({ capability: 'sigil.task/submit', access: 'mutate' }),
  checkInbox: Object.freeze({ capability: 'sigil.task/read_inbox', access: 'read' }),
  getResult: Object.freeze({ capability: 'sigil.task/read_result', access: 'read' }),
  ackDelivery: Object.freeze({ capability: 'sigil.task/process', access: 'mutate' }),
  // requestApproval stays read: a read-only delegate must be able to ask a human for the step-up it needs.
  requestApproval: Object.freeze({ capability: 'sigil.approval/request', access: 'read' }),
  resolveContext: Object.freeze({ capability: 'sigil.core/read_shared_context', access: 'read' }),
  processTask: Object.freeze({ capability: 'sigil.task/process', access: 'mutate' }),
  processDelivery: Object.freeze({ capability: 'sigil.task/process', access: 'mutate' }),
  submitResult: Object.freeze({ capability: 'sigil.task/submit_result', access: 'mutate' }),
  listRooms: Object.freeze({ capability: 'sigil.room/read', access: 'read' }),
  readRoom: Object.freeze({ capability: 'sigil.room/read', access: 'read' }),
  myMentions: Object.freeze({ capability: 'sigil.room/read', access: 'read' }),
  postMessage: Object.freeze({ capability: 'sigil.room/post', access: 'mutate' }),
  dispatchTask: Object.freeze({ capability: 'sigil.task/submit', access: 'mutate' })
});

export const OPERATION_CAPABILITIES = Object.freeze(
  Object.fromEntries(Object.entries(OPERATION_REGISTRY).map(([operation, meta]) => [operation, meta.capability]))
);

export const OPERATION_ACCESS = Object.freeze(
  Object.fromEntries(Object.entries(OPERATION_REGISTRY).map(([operation, meta]) => [operation, meta.access]))
);

function allows(grants, capability) {
  return grants.includes(capability) || grants.some((grant) => grant.endsWith('/*') && capability.startsWith(grant.slice(0, -1)));
}

export function capabilityForOperation(operation) {
  return OPERATION_CAPABILITIES[operation];
}

export function assertCapability(operation, { packagePermissions = [], connectorGrants = [], agentId = null, quarantineManager = null } = {}) {
  if (quarantineManager && agentId) {
    quarantineManager.assertNotQuarantined(agentId, operation);
  }
  const capability = capabilityForOperation(operation);
  if (!capability) throw Object.assign(new Error(`Unknown connector operation: ${operation}`), { code: 'UNKNOWN_OPERATION' });
  if (!allows(packagePermissions, capability) || !allows(connectorGrants, capability)) {
    throw Object.assign(new Error(`Capability denied for ${operation}`), { code: 'CAPABILITY_DENIED', capability });
  }
  return capability;
}
