/**
 * Forwarding an intercepted request to Electron's built-in handler.
 *
 * Electron's `session.fetch` sends the request body with
 * `body.pipeTo(request).then(end)` and no catch. When the body cannot be read —
 * a Blob backed by a file that changed or vanished since the page picked it,
 * which Electron reports as `Error: Could not get blob data` — that pipe rejects
 * with nobody listening (an unhandled rejection in the main process) and the
 * request is never ended, so the page's fetch or upload hangs forever.
 *
 * Reading the body here first moves the failure to a place we handle it: the
 * request fails at once, as Chromium fails an upload of a changed file.
 */

/** Fetch the forwarded request through the built-in (network) handler. */
export type ForwardFetch = (request: Request) => Promise<Response>;

/**
 * Forward `request` through `fetch`, its body read up front. A body that cannot
 * be read fails the request (`Response.error()`) and calls `onUnreadableBody`.
 */
export async function forwardRequest(
  request: Request,
  fetch: ForwardFetch,
  onUnreadableBody: (error: unknown) => void
): Promise<Response> {
  if (request.body === null) return fetch(request);

  let body: ArrayBuffer;
  try {
    body = await request.arrayBuffer();
  } catch (error) {
    onUnreadableBody(error);
    return Response.error();
  }
  return fetch(new Request(request, { body }));
}
