"use server";

import { redirect } from "next/navigation";
import { configured, requireAdmin, supabase } from "../lib/auth";
import { csvDiscoveryProvider, maxBytes } from "../lib/discovery";
import { discoverOsm, parseOsmSearch } from "../lib/overpass";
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

export async function searchOpenStreetMap(form: FormData) {
  const db = await requireAdmin(true);
  const search = parseOsmSearch({
    country: form.get("country"), city: form.get("city"), category: form.get("category"),
    limit: Number(form.get("limit")), target: form.get("target") || undefined,
  });
  const fail = (message: string): never => redirect("/discover?error=" + encodeURIComponent(message));
  if (!search.success) return fail("Select a country and category, enter an exact city name and choose a limit from 1 to 100.");

  const { data: reserved, error: limitError } = await db.rpc("reserve_osm_request");
  if (limitError) {
    console.error(JSON.stringify({ event: "osm_reservation_failed", code: limitError.code }));
    return fail("Could not start OpenStreetMap discovery. Verify the database migration and try again.");
  }
  if (!reserved) return fail("Wait at least 60 seconds between OpenStreetMap searches.");

  let result;
  try {
    result = await discoverOsm(search.data);
  } catch (error) {
    const message = error instanceof Error && /^(OpenStreetMap|No city boundary|Multiple city boundaries)/.test(error.message)
      ? error.message : "OpenStreetMap could not be reached. Try again later or use CSV import.";
    return fail(message);
  }

  if (!result.records.length) return fail("The search returned no importable businesses. Try another category or city, or include all businesses.");
  const { data, error } = await db.rpc("import_osm_businesses", {
    records: result.records, total_scanned: result.scanned,
    invalid_rows: result.invalid, excluded_rows: result.excluded,
  });
  if (error) {
    console.error(JSON.stringify({ event: "osm_import_failed", code: error.code }));
    return fail("Could not save OpenStreetMap results. Please retry after 60 seconds.");
  }
  redirect("/discover?job=" + encodeURIComponent(String(data)));
}
