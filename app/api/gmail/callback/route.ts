import { timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import { requireAdmin } from "../../../../lib/auth";
import { appUrl } from "../../../../lib/config";
import { encrypt } from "../../../../lib/crypto";
import { exchangeCode } from "../../../../lib/gmail";

export async function GET(request: NextRequest) {
  const db = await requireAdmin(true);
  const jar = await cookies();
  const expected = jar.get("lh_oauth_state")?.value ?? "";
  jar.delete({ name: "lh_oauth_state", path: "/api/gmail" });
  const state = request.nextUrl.searchParams.get("state") ?? "";
  const code = request.nextUrl.searchParams.get("code");
  const fail = (message: string): never => redirect("/settings?error=" + encodeURIComponent(message));
  if (!expected || state.length !== expected.length || !timingSafeEqual(Buffer.from(state), Buffer.from(expected))) fail("Gmail connection expired. Try again.");
  if (!code) fail("Gmail access was not granted.");
  let connection: Awaited<ReturnType<typeof exchangeCode>>;
  try {
    connection = await exchangeCode(code!, appUrl() + "/api/gmail/callback");
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Gmail connection failed.");
  }
  const { error } = await db.from("owner_settings").upsert({ owner_id: process.env.LEADHUNTER_ADMIN_ID, gmail_address: connection.email,
    gmail_token: encrypt(connection.refreshToken), updated_at: new Date().toISOString() }, { onConflict: "owner_id" });
  if (error) fail("Could not store the Gmail connection.");
  redirect("/settings?notice=" + encodeURIComponent("Gmail connected as " + connection.email + "."));
}
