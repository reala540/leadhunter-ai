import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";

const ADMIN = "645a0a2c-9109-4b76-8746-3a67661ba1a1";
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.example.test";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
process.env.LEADHUNTER_ADMIN_ID = ADMIN;

const user = { id: ADMIN, aud: "authenticated", role: "authenticated", email: "me@example.org", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" };
const session = (minutesLeft: number, tag: string) => ({ access_token: "access-" + tag, token_type: "bearer", expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + minutesLeft * 60, refresh_token: "refresh-" + tag, user });
const cookie = (minutesLeft: number) => "sb-db-auth-token=base64-" + Buffer.from(JSON.stringify(session(minutesLeft, "old"))).toString("base64url");

async function visit(path: string, minutesLeft: number) {
  const refreshes: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/auth/v1/token")) { refreshes.push(url); return Response.json(session(60, "new")); }
    if (url.endsWith("/auth/v1/user")) return Response.json(user);
    return new Response("unexpected " + url, { status: 404 });
  }) as typeof fetch;
  try {
    const response = await proxy(new NextRequest("https://app.example.test" + path, { headers: { cookie: cookie(minutesLeft) } }));
    return { response, refreshes, renewed: response.cookies.getAll().some((item) => item.name.startsWith("sb-db-auth-token") && item.value) };
  } finally { globalThis.fetch = original; }
}

test("only the sign-in keeper renews the sign-in early; other requests leave it alone", async () => {
  const keeper = await visit("/api/session", 10);
  assert.equal(keeper.refreshes.length, 1, "10 minutes left: renewed once, by the keeper");
  assert.equal(keeper.renewed, true, "the renewed sign-in is saved in the browser");
  assert.equal(keeper.response.headers.get("location"), null, "still signed in");

  const page = await visit("/outreach", 10);
  assert.equal(page.refreshes.length, 0, "a page or background request does not renew early");
  assert.equal(page.renewed, false);

  const fresh = await visit("/api/session", 50);
  assert.equal(fresh.refreshes.length, 0, "50 minutes left: nothing to do");
});

test("a sign-in that has already run out is still renewed by whichever request comes first", async () => {
  const late = await visit("/outreach", -5);
  assert.equal(late.refreshes.length, 1);
  assert.equal(late.response.headers.get("location"), null);
});
