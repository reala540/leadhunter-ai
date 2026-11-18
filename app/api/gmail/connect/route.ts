import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import { requireAdmin } from "../../../../lib/auth";
import { secretConfigured } from "../../../../lib/crypto";
import { authorizationUrl, gmailConfigured } from "../../../../lib/gmail";

export async function GET(request: NextRequest) {
  await requireAdmin();
  if (!gmailConfigured() || !secretConfigured()) redirect("/settings?error=" + encodeURIComponent("Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and LEADHUNTER_SECRET first."));
  const state = randomBytes(24).toString("base64url");
  const origin = request.nextUrl.origin;
  (await cookies()).set("lh_oauth_state", state, { httpOnly: true, sameSite: "lax", secure: origin.startsWith("https:"), maxAge: 600, path: "/api/gmail" });
  // The redirect URI is built from the address the app is actually served on, so it always
  // matches the one registered in Google Cloud for that address.
  redirect(authorizationUrl(origin + "/api/gmail/callback", state));
}
