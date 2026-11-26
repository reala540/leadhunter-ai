// The sign-in keeper's address. The renewing itself is done by proxy.ts, which renews the sign-in here (and only
// here) a little before it runs out, so one request renews it instead of several at the same moment.
export function GET() {
  return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
