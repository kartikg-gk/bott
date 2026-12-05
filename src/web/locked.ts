/**
 * What a server answers while its settings are incomplete: a page telling a visitor the owner
 * has not finished setting it up, and a plain refusal everywhere else. Which setting is missing
 * goes to the server's own log, never to a visitor.
 *
 * - GET /               -> the page
 * - GET /auth/session   -> { configured: false, message }
 * - GET /health         -> 503 { status: "not set up" }
 * - anything else       -> 503 { error }
 */

const MESSAGE = "This server is not set up yet. Its owner has to finish its settings.";

const LOCKED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>bott: not set up yet</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 15vh auto; padding: 0 1rem">
<h1 style="font-size: 1.4rem">Not set up yet</h1>
<p>${MESSAGE}</p>
<p>If you are the owner, run <code>bott doctor</code> where the server runs to see what is missing.</p>
</body>
</html>
`;

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** The handler a server uses in place of its own until its settings are complete. */
export function lockedHandler(): (request: Request) => Promise<Response> {
  return async (request) => {
    const { pathname } = new URL(request.url);
    const reading = request.method === "GET" || request.method === "HEAD";
    if (reading && pathname === "/") {
      return new Response(LOCKED_PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (reading && pathname === "/auth/session") {
      return json({ configured: false, message: MESSAGE });
    }
    if (pathname === "/health") return json({ status: "not set up" }, 503);
    return json({ error: MESSAGE }, 503);
  };
}
