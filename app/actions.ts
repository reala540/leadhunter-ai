"use server";

import { redirect } from "next/navigation";
import { configured, requireAdmin, supabase } from "../lib/auth";
import { csvDiscoveryProvider, maxBytes } from "../lib/discovery";
import { adminId } from "../lib/env";

export async function signIn(form: FormData) {
  if (!configured()) redirect("/login");
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  if (!email || !password || email.length > 254 || password.length > 1024) redirect("/login?error=1");
  const db = await supabase(true);
  const { data, error } = await db.auth.signInWithPassword({ email, password });
  if (error || data.user?.id !== adminId()) {
    if (data.session) await db.auth.signOut();
    redirect("/login?error=1");
  }
  redirect("/dashboard");
}

export async function signOut() {
  if (configured()) await (await supabase(true)).auth.signOut({ scope: "local" });
  redirect("/login");
}

export async function importCsv(form: FormData) {
  const db = await requireAdmin(true);
  const file = form.get("csv");
  const field = (key: string) => String(form.get(key) ?? "").trim();
  const license = field("license");
  if (!(file instanceof File) || file.size > maxBytes || !license || license.length > 200) {
    redirect("/discover?error=" + encodeURIComponent("Choose a CSV up to 256 KiB and specify its source license or reuse permission."));
  }

  let result;
  try {
    result = csvDiscoveryProvider.discover(await file.text(), {
      country: field("country"), region: field("region"), city: field("city"), category: field("category"),
      websiteStatus: field("website"), hasEmail: form.has("hasEmail"), hasPhone: form.has("hasPhone"),
      limit: Number(field("limit")),
    });
  } catch (error) {
    redirect("/discover?error=" + encodeURIComponent(error instanceof Error ? error.message : "Unable to read the CSV."));
  }

  const { data, error } = await db.rpc("import_businesses", {
    records: result.records, total_scanned: result.scanned, invalid_rows: result.invalid,
    excluded_rows: result.excluded, source_license: license,
  });
  if (error) {
    console.error(JSON.stringify({ event: "csv_import_failed", code: error.code }));
    redirect("/discover?error=Could+not+save+the+import.+Please+retry.");
  }
  redirect("/discover?job=" + encodeURIComponent(String(data)));
}
