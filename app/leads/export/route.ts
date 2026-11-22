import Papa from "papaparse";
import type { NextRequest } from "next/server";
import { requireAdmin } from "../../../lib/auth";
import { applyLeadFilters, batchIds, orderLeads, parseLeadFilters } from "../../../lib/lead-filters";

export async function GET(request: NextRequest) {
  const db = await requireAdmin();
  const filters = parseLeadFilters(Object.fromEntries(request.nextUrl.searchParams));
  const fields = ["name", "country", "region", "city", "category", "address", "email", "phone", "has_email", "website", "website_status",
    "website_verdict", "stage", "discovered_at"];
  const records: unknown[][] = [];
  const onlyIds = await batchIds(db, filters.batch, filters.pick);
  // Same filters and order as the Leads list; the first source of each lead is looked up per page.
  for (let offset = 0; offset < 10000; offset += 200) {
    const base = applyLeadFilters(db.from("lead_list").select(["id", ...fields].join(",")), filters);
    const { data, error } = await orderLeads(onlyIds ? base.in("id", onlyIds) : base, filters).range(offset, offset + 199);
    if (error) return new Response("Could not export leads. Please retry.", { status: 503 });
    const rows = data as unknown as Record<string, unknown>[];
    const { data: sources } = rows.length ? await db.from("business_sources").select("business_id,source_url,collected_at,discovery_jobs(source_license)")
      .in("business_id", rows.map((row) => String(row.id))).order("collected_at", { ascending: false }) : { data: [] };
    const first = new Map<string, { source_url: string; discovery_jobs: unknown }>();
    for (const source of sources ?? []) if (!first.has(source.business_id)) first.set(source.business_id, source);
    for (const row of rows) {
      const source = first.get(String(row.id));
      const license = (source?.discovery_jobs as { source_license?: string } | null)?.source_license ?? "";
      records.push([...fields.map((field) => row[field] ?? ""), source?.source_url ?? "", license]);
    }
    if (rows.length < 200) break;
  }
  return new Response(Papa.unparse({ fields: [...fields, "source_url", "source_license"], data: records }, { escapeFormulae: true }), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="leads.csv"', "Cache-Control": "private, no-store" },
  });
}
