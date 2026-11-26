import { createServerClient } from "@supabase/ssr";
import { NextRequest, NextResponse } from "next/server";
import { adminId, supabaseKey, supabaseUrl } from "./lib/env";

export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  const url = supabaseUrl();
  const key = supabaseKey();
  if (!url || !key || !request.cookies.getAll().some(({ name }) => /^sb-.+-auth-token(?:\.\d+)?$/.test(name))) {
    return NextResponse.redirect(new URL("/login", request.url));
  }

  const db = createServerClient(url, key, {
    cookieOptions: { httpOnly: true, sameSite: "lax" },
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (values) => {
        values.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        values.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });
  // The sign-in keeper (one request at a time, from one tab) renews the sign-in 15 minutes before it runs out, so the
  // other requests never meet an expired sign-in together; several renewing at once is what signed you out.
  if (request.nextUrl.pathname === "/api/session") {
    const { data: { session } } = await db.auth.getSession();
    if (session?.expires_at && session.expires_at * 1000 - Date.now() < 15 * 60_000) await db.auth.refreshSession();
  }
  const { data: { user } } = await db.auth.getUser();
  if (!user || user.id !== adminId()) {
    const denied = NextResponse.redirect(new URL("/login", request.url));
    response.cookies.getAll().forEach((cookie) => denied.cookies.set(cookie));
    return denied;
  }
  return response;
}

// Every private page and route goes through here, so an expired sign-in is renewed once, before the page runs, and the
// renewed sign-in is saved in the browser. Pages are listed by what is public (sign-in, unsubscribe, Next.js files),
// so a new page can never be missed: a page that renewed the sign-in without saving it (as /research did) makes the
// next request reuse the old token, and Supabase then ends the session ("logged out").
export const config = { matcher: ["/((?!login|unsubscribe|api/unsubscribe|_next/static|_next/image|favicon\\.ico|.*\\.(?:png|jpg|jpeg|svg|ico|webp|txt|xml)$).*)"] };
