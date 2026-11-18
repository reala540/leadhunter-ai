import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { requireAdmin } from "../../../../lib/auth";
import { appUrl } from "../../../../lib/config";
import { secretConfigured } from "../../../../lib/crypto";
import { authorizationUrl, gmailConfigured } from "../../../../lib/gmail";

export async function GET() {
  await requireAdmin();
  if (!gmailConfigured() || !secretConfigured()) redirect("/settings?error=" + encodeURIComponent("Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and LEADHUNTER_SECRET first."));
  const state = randomBytes(24).toString("base64url");
  (await cookies()).set("lh_oauth_state", state, { httpOnly: true, sameSite: "lax", secure: appUrl().startsWith("https:"), maxAge: 600, path: "/api/gmail" });
  redirect(authorizationUrl(appUrl() + "/api/gmail/callback", state));
}
