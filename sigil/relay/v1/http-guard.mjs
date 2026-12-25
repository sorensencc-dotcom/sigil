// node:http ignores a request listener's promise, so anything it throws becomes an
// unhandled rejection and ends the process. Every async listener goes through here.
export function guardRequest(handler, { logger = console } = {}) {
  return async (request, response) => {
    try {
      await handler(request, response);
    } catch (error) {
      // new URL() on the request target or Host, and decodeURIComponent on a path.
      const malformed = error?.code === 'ERR_INVALID_URL' || error instanceof URIError;
      // Never log request.url: it can carry a ticket or a challenge.
      if (!malformed) logger?.error?.({ event: 'http.request_failed', code: error?.code ?? null, error: error?.message });
      if (response.headersSent) return response.destroy();
      response.writeHead(malformed ? 400 : 500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: malformed ? 'INVALID_REQUEST' : 'INTERNAL_ERROR', message: malformed ? 'Malformed request' : 'Request failed', details: {} }));
    }
  };
}
