import Papa from "papaparse";
import { requireAdmin } from "../../../lib/auth";

export async function GET() {
  const db = await requireAdmin();
  const fields = ["name", "country", "region", "city", "category", "address", "email", "phone", "website", "website_status", "discovered_at"];
  const records: Record<string, unknown>[] = [];
  for (let offset = 0; offset < 10000; offset += 500) {
    const { data, error } = await db.from("businesses").select(fields.join(","))
      .order("id").range(offset, offset + 499);
    if (error) return new Response("Could not export leads. Please retry.", { status: 503 });
    records.push(...(data as unknown as Record<string, unknown>[]));
    if (data.length < 500) break;
  }
  return new Response(Papa.unparse({ fields, data: records.map((record) => fields.map((field) => record[field] ?? "")) }, { escapeFormulae: true }), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="leads.csv"', "Cache-Control": "private, no-store" },
  });
}
