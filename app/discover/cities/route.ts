import type { NextRequest } from "next/server";
import { requireAdmin } from "../../../lib/auth";
import { loadCities } from "../../../lib/stored";

// Cities of one state for the Discover location picker (loaded when a state is chosen).
export async function GET(request: NextRequest) {
  const db = await requireAdmin();
  const subdivision = (request.nextUrl.searchParams.get("subdivision") ?? "").slice(0, 20);
  if (!/^[A-Z]{2}-[A-Z0-9]{1,6}$/.test(subdivision)) return Response.json({ cities: {} }, { status: 400 });
  try {
    return Response.json((await loadCities(db, subdivision)), { headers: { "Cache-Control": "private, max-age=300" } });
  } catch {
    return Response.json({ cities: {} }, { status: 503 });
  }
}
