import Papa from "papaparse";
import type { NextRequest } from "next/server";
import { requireAdmin } from "../../../lib/auth";
import { resolveFilters } from "../../../lib/locations";
import { applyStoredFilters, placesView, orderStored, loadDatasets, loadLocationIndex, placeColumns, sourceLabels, type Place } from "../../../lib/stored";

// Export indexed search results with exactly the filters used on the Discover page.
export async function GET(request: NextRequest) {
  const db = await requireAdmin();
  const params = Object.fromEntries(request.nextUrl.searchParams);
  const [index, datasets] = await Promise.all([loadLocationIndex(db, params.subdivision ?? "", params.city ?? ""), loadDatasets(db)]);
  const { filters, coverage } = resolveFilters(params, index);
  if (coverage !== "covered") return new Response("No indexed data for this location.", { status: 404 });
  const byId = new Map(datasets.map((dataset) => [dataset.id, dataset]));
  const fields = ["name", "category", "address", "city_name", "county_name", "subdivision_name", "country", "phone", "email", "website", "website_status",
    "prospect_status", "has_email", "overture_emails", "overture_phones", "web_status", "web_url", "web_checked_at", "overture_name", "overture_websites", "overture_socials", "overture_status",
    "source_url", "source_id", "observed_at"];
  const rows: unknown[][] = [];
  for (let offset = 0; offset < 5000; offset += 1000) {
    const { data, error } = await orderStored(applyStoredFilters(db.from(placesView(filters)).select(placeColumns), filters), filters).range(offset, offset + 999);
    if (error) return new Response("Could not export. Please retry.", { status: 503 });
    for (const place of data as unknown as Place[]) {
      const dataset = byId.get(place.dataset_id);
      rows.push([...fields.map((field) => {
        const value = (place as unknown as Record<string, unknown>)[field];
        return Array.isArray(value) ? value.join(" ") : value ?? "";
      }),
        sourceLabels[place.source] ?? place.source, (dataset ? `${dataset.attribution} — ${dataset.license}` : "") + (place.overture_checked_at ? "; Overture Maps Foundation — CDLA-Permissive-2.0" : "")]);
    }
    if (data.length < 1000) break;
  }
  return new Response(Papa.unparse({ fields: [...fields, "provider", "attribution"], data: rows }, { escapeFormulae: true }), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="indexed-businesses.csv"', "Cache-Control": "private, no-store" },
  });
}
