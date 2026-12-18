/** Plain 404 with no fingerprinting headers beyond Content-Type. */
export function silentNotFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}