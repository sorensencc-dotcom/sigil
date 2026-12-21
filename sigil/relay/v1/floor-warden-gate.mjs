// no-store: read answers carry room content and pass through a tunnel provider.
const HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const answer = (response, requestId, status, code, message) => {
  response.writeHead(status, { ...HEADERS, 'x-sigil-request-id': requestId });
  return response.end(JSON.stringify({ request_id: requestId, code, message, details: {} }));
};

export function createFloorWardenGate({ match, handler, authenticateRequest, distinguishEndpointPrincipal = true, logger, configured = true } = {}) {
  return async function gate({ request, response, requestId, roomId, invocationId = null, view = null, now, readBody, matched: preMatched = null }) {
    const bearerHeader = request.headers.authorization;
    const bearer = typeof bearerHeader === 'string' && bearerHeader.startsWith('Bearer ') ? bearerHeader.slice(7) : '';
    if (!configured) return answer(response, requestId, 404, 'NOT_FOUND', 'Not found');
    const matched = preMatched ?? (typeof match === 'function' ? await match(bearer) : null);
    if (!matched) {
      const endpointPrincipal = distinguishEndpointPrincipal && bearer && authenticateRequest ? await authenticateRequest(request) : null;
      if (endpointPrincipal) return answer(response, requestId, 403, 'ROUTE_NOT_AUTHORIZED', 'This route accepts only the Floor Warden reply token');
      return answer(response, requestId, 401, 'UNAUTHENTICATED', 'Authentication required');
    }
    if (typeof handler !== 'function') return answer(response, requestId, 503, 'FLOOR_WARDEN_UNAVAILABLE', 'Floor Warden replies are not available');
    let decodedRoomId;
    let decodedInvocationId;
    try {
      decodedRoomId = decodeURIComponent(roomId);
      decodedInvocationId = invocationId === null ? null : decodeURIComponent(invocationId);
    } catch { return answer(response, requestId, 400, 'INVALID_REQUEST', 'Malformed ID in path'); }
    try {
      const result = await handler({ request, response, requestId, roomId: decodedRoomId, invocationId: decodedInvocationId, view, now, readBody, botId: matched.botId ?? null, tokenId: matched.tokenId ?? null });
      if (result?.handled) return;
      response.writeHead(result?.status ?? 500, { ...HEADERS, 'x-sigil-request-id': requestId });
      return response.end(JSON.stringify({ request_id: requestId, ...(result?.body ?? {}) }));
    } catch (error) {
      logger?.error?.({ event: 'floor_warden_reply_failed', request_id: requestId, code: error?.code ?? null });
      if (response.headersSent) return response.end();
      return answer(response, requestId, 503, 'DATABASE_UNAVAILABLE', 'Rooms temporarily unavailable');
    }
  };
}
