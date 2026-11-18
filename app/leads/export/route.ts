import Papa from "papaparse";
import type { NextRequest } from "next/server";
import { requireAdmin } from "../../../lib/auth";
import { applyLeadFilters, parseLeadFilters } from "../../../lib/lead-filters";

export async function GET(request: NextRequest) {
  const db = await requireAdmin();
  const filters = parseLeadFilters(Object.fromEntries(request.nextUrl.searchParams));
  const fields = ["name", "country", "region", "city", "category", "address", "email", "phone", "website", "website_status", "discovered_at"];
  type ExportRow = Record<string, unknown> & {
    business_sources?: { source_url: string; discovery_jobs: { source_license: string } | null }[];
  };
  const records: unknown[][] = [];
  for (let offset = 0; offset < 10000; offset += 500) {
    const { data, error } = await applyLeadFilters(db.from("businesses").select([...fields, "business_sources(source_url,discovery_jobs(source_license))"].join(",")), filters)
      .order("id").order("collected_at", { ascending: false, referencedTable: "business_sources" })
      .order("id", { referencedTable: "business_sources" }).limit(1, { referencedTable: "business_sources" })
      .range(offset, offset + 499);
    if (error) return new Response("Could not export leads. Please retry.", { status: 503 });
    for (const row of data as unknown as ExportRow[]) {
      const source = row.business_sources?.[0];
      records.push([...fields.map((field) => row[field] ?? ""), source?.source_url ?? "", source?.discovery_jobs?.source_license ?? ""]);
    }
    if (data.length < 500) break;
  }
  return new Response(Papa.unparse({ fields: [...fields, "source_url", "source_license"], data: records }, { escapeFormulae: true }), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="leads.csv"', "Cache-Control": "private, no-store" },
  });
}
