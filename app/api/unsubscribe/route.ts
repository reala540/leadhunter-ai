import { createClient } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { configured } from "../../../lib/auth";
import { supabaseKey, supabaseUrl } from "../../../lib/env";

// Public opt-out endpoint. GET shows a confirmation page; POST (including RFC 8058 one-click
// requests from mail clients) records the suppression using the unguessable per-message token.
async function tokenFrom(request: NextRequest) {
  const fromQuery = request.nextUrl.searchParams.get("token");
  if (fromQuery) return fromQuery;
  try {
    return String((await request.formData()).get("token") ?? "");
  } catch {
    return "";
  }
}

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get("token") ?? "";
  return NextResponse.redirect(new URL("/unsubscribe?token=" + encodeURIComponent(token.slice(0, 64)), request.url), 303);
}

export async function POST(request: NextRequest) {
  const token = z.uuid().safeParse(await tokenFrom(request));
  if (!token.success || !configured()) return NextResponse.redirect(new URL("/unsubscribe?status=invalid", request.url), 303);
  const db = createClient(supabaseUrl(), supabaseKey(), { auth: { persistSession: false } });
  const { data, error } = await db.rpc("unsubscribe", { token: token.data });
  const status = error ? "error" : data ? "done" : "invalid";
  return NextResponse.redirect(new URL("/unsubscribe?status=" + status, request.url), 303);
}
