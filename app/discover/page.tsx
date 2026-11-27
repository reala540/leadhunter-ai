import Link from "next/link";
import { z } from "zod";
import { requireAdmin } from "../../lib/auth";
import { csvProvider, publicLink, websiteLabels } from "../../lib/discovery";
import { countryNames, filterQuery, maxStoredPages, prospectLabels, prospectStatuses, resolveFilters, storedCategoryKeys, websiteEvidenceLabels, type LocationIndex } from "../../lib/locations";
import { applyStoredFilters, placesView, orderStored, loadDatasets, loadEnrichment, loadLocationIndex, placeColumns, storedPageSize, type Dataset, type EnrichmentRun, type Place } from "../../lib/stored";
import { importCsv } from "../actions";
import { Flash } from "../flash";
import { day } from "../labels";
import { SelectAll } from "../components/select-all";
import { Pager } from "../components/pager";
import { BatchRunner } from "../components/batch-runner";
import { PersistentSelection } from "../components/persistent-selection";
import { Shell } from "../shell";
import { BackgroundWork } from "../components/background-work";
import { researchPlaces, saveStoredPlaces } from "../workflow";
import { researchLabels } from "../../lib/research";
import { LocationFilters } from "./location-filters";
import { Submit } from "./submit";

export const maxDuration = 60;
type Params = Record<string, string | undefined>;

// "Nov 21" in US Eastern time.
const shortDate = (value: string | null) => value ? new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" }).format(new Date(value)) : "";
const text = (value: unknown) => typeof value === "string" ? value.slice(0, 120) : "";

export default async function Discover({ searchParams }: { searchParams: Promise<Params> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const jobId = z.uuid().safeParse(params.job);
  const job = jobId.success ? await db.from("discovery_jobs")
    .select("scanned,imported,rejected,excluded,deduplicated,created_at,provider").eq("id", jobId.data).maybeSingle() : null;

  let index: LocationIndex = { countries: [], subdivisions: {}, cities: {} };
  let datasets: Dataset[] = [];
  let enrichment: { runs: EnrichmentRun[]; counts: Record<string, number>; withEmail: number } = { runs: [], counts: {}, withEmail: 0 };
  let loadError = false;
  try {
    [index, datasets, enrichment] = await Promise.all([loadLocationIndex(db, text(params.subdivision), text(params.city)), loadDatasets(db), loadEnrichment(db)]);
  } catch {
    loadError = true;
  }
  const { filters, coverage, resets } = resolveFilters(params, index);
  const searched = params.search === "1";
  let places: Place[] = [];
  let total = 0;
  let searchError = false;
  if (searched && coverage === "covered") {
    const { data, error, count } = await orderStored(applyStoredFilters(db.from(placesView(filters)).select(placeColumns, { count: "estimated" }), filters), filters)
      .range((filters.page - 1) * storedPageSize, filters.page * storedPageSize - 1);
    if (error) searchError = true;
    places = (data ?? []) as unknown as Place[];
    total = count ?? 0;
  }
  const saved = new Map<string, { id: string; verdict: string }>();
  if (places.length) {
    const { data } = await db.from("businesses").select("id,identity,website_verdict").in("identity", places.map((place) => place.identity));
    for (const row of data ?? []) saved.set(row.identity, { id: row.id, verdict: row.website_verdict });
  }
  const active = datasets.filter((dataset) => dataset.status === "active");
  const failures = datasets.filter((dataset) => dataset.status === "failed" &&
    !active.some((current) => current.source === dataset.source && current.region === dataset.region && (current.finished_at ?? "") > dataset.started_at));
  const counts = enrichment.counts;
  const found = (counts.likely_prospect ?? 0) + (counts.social_only ?? 0) + (counts.broken_website ?? 0);
  const waiting = (counts.unchecked ?? 0) + (counts.check_incomplete ?? 0);
  const prospectTotal = found + (counts.needs_review ?? 0) + waiting;
  const latest = active.map((dataset) => dataset.finished_at ?? "").sort().at(-1) ?? null;
  const date = (value: string | null) => day(value);
  const query = filterQuery(filters);
  const pageLink = (page: number) => "/discover?" + filterQuery(filters, page) + "&search=1";
  const returnPath = "/discover?" + query + (query.size ? "&" : "") + "search=1";
  const categoryCounts = new Map<string, number>();
  const { data: categoryRows } = await db.from("place_categories").select("country,category,places");
  for (const row of categoryRows ?? []) {
    if (!filters.country || row.country === filters.country) categoryCounts.set(row.category, (categoryCounts.get(row.category) ?? 0) + row.places);
  }
  // Counting tens of thousands of matches exactly is too slow for the free database (it timed out), so large totals are
  // the database's quick estimate ("about"); up to 1,000 matches they are exact. A full page always offers the next one.
  const approximate = total > 1000;
  const lastPage = Math.min(maxStoredPages, Math.max(1, Math.ceil(total / storedPageSize), places.length === storedPageSize ? filters.page + 1 : 1));
  const resetNames: Record<string, string> = { country: "country", subdivision: "state / province / region", city: "city" };

  return <Shell>
    <h1>Find businesses</h1>
    <p className="text-sm">Pick a place, search, tick the businesses you like and save them to My leads. New businesses are added automatically every day.</p>
    <Flash error={params.error} notice={params.notice} />
    <BackgroundWork db={db} />
    {job?.data && <section className="panel" role="status">
      <h2>{job.data.provider === "openstreetmap" ? "OpenStreetMap import complete" : "Import complete"}</h2>
      <p>{job.data.scanned} scanned · {job.data.imported} imported · {job.data.rejected} invalid · {job.data.excluded} excluded · {job.data.deduplicated} duplicates</p>
    </section>}

    {loadError ? <p role="alert" className="notice">Indexed datasets could not be loaded. Refresh to retry.</p> : !active.length ? <section className="panel space-y-2">
      <h2>Indexed business data is not loaded yet</h2>
      <p>New businesses are added automatically. Meanwhile you can import a CSV below.</p>
      {failures.slice(0, 1).map((dataset) => <p key={dataset.id} className="notice text-sm">The last import attempt failed on {day(dataset.finished_at)}: {dataset.error?.slice(0, 200)}</p>)}
    </section> : <>
    <section className="panel space-y-2" aria-labelledby="coverage-heading">
      <h2 id="coverage-heading">Business data</h2>
      <p><strong>{prospectTotal.toLocaleString()} possible prospects</strong> in {active.length} region{active.length === 1 ? "" : "s"} ·{" "}
        {enrichment.withEmail.toLocaleString()} with an email · updated {date(latest)}</p>
      <p className="text-sm">No website found: {found.toLocaleString()} · Website upgrades: {(counts.website_upgrade ?? 0).toLocaleString()} · Needs review: {(counts.needs_review ?? 0).toLocaleString()} · Waiting for a website check: {waiting.toLocaleString()}</p>
      {failures.slice(0, 1).map((dataset) => <p key={dataset.id} className="notice text-sm">
        The latest {dataset.region_name} update failed; the previous data is still used.
      </p>)}
      <details className="text-sm">
        <summary>Regions and sources</summary>
        <ul className="mt-2 space-y-1">
          {active.map((dataset) => <li key={dataset.id}>{dataset.region_name}: {dataset.record_count.toLocaleString()} · updated {date(dataset.finished_at)}</li>)}
        </ul>
        <p className="mt-2">Only businesses that may need a website are kept: those with a website of their own, closed businesses and chains are left out.
          Every business is checked for a website before it counts as a prospect, and checked again every few months.{" "}
          <Link href="/discover/accuracy">Check accuracy</Link></p>
        <p className="mt-2">Sources: © OpenStreetMap contributors (ODbL 1.0, via Geofabrik); © Overture Maps Foundation (CDLA-Permissive-2.0).</p>
      </details>
    </section>

    <form action="/discover" method="get" className="panel grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-labelledby="stored-heading">
      <h2 id="stored-heading" className="sm:col-span-2 lg:col-span-3">Search</h2>
      <input type="hidden" name="search" value="1" />
      <LocationFilters key={[filters.country, filters.subdivision, filters.city].join("|")} index={index}
        country={filters.country} subdivision={filters.subdivision} city={filters.city} />
      <label>Business category<select name="category" defaultValue={filters.category}>
        <option value="">Any category</option>
        {storedCategoryKeys.slice().sort().map((category) => <option key={category} value={category}>
          {category.replaceAll("_", " ")}{active.length ? ` (${(categoryCounts.get(category) ?? 0).toLocaleString()} indexed)` : ""}</option>)}
      </select></label>
      <label className="flex-row items-center gap-2 self-end"><input type="checkbox" name="email" value="1" defaultChecked={filters.email === "1" || !searched} /> Only businesses with an email address</label>
      <label className="flex-row items-center gap-2 self-end"><input type="checkbox" name="fresh" value="1" defaultChecked={filters.fresh === "1" || !searched} /> Only new businesses (hide ones already saved, emailed or unsubscribed)</label>
      <details className="sm:col-span-2 lg:col-span-3" open={Boolean(filters.website || filters.q || filters.sort || (searched && filters.prospect !== "prospects"))}>
      <summary className="cursor-pointer text-sm font-semibold">More filters</summary>
      <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <label>Show<select name="prospect" defaultValue={searched ? filters.prospect : "prospects"}>
        <option value="prospects">Businesses that need a website (recommended)</option>
        <option value="">Everything</option>
        {Object.entries(prospectLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>Website in original source<select name="website" defaultValue={filters.website}>
        <option value="">Any</option>
        {Object.entries(websiteEvidenceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>Business name contains<input name="q" defaultValue={filters.q} maxLength={100} /></label>
      <label>Sort by<select name="sort" defaultValue={filters.sort}>
        <option value="">Email first, then phone, then social</option>
        <option value="name">Business name (A–Z)</option>
      </select></label>
      </div>
      </details>
      <div className="flex flex-wrap items-end gap-3 sm:col-span-2 lg:col-span-3">
        <button>Search</button>
        <Link className="button secondary" href="/discover">Clear filters</Link>
      </div>
    </form>

    {resets.length > 0 && <p role="status" className="notice">The {resets.map((name) => resetNames[name]).join(" and ")} selection did not match the indexed data for the chosen location and was reset.</p>}

    {searched && <section className="space-y-3" aria-live="polite" aria-labelledby="results-heading">
      <h2 id="results-heading">Results</h2>
      {coverage === "no_datasets" ? <p className="panel">No indexed data yet. You can import a CSV below.</p> :
        coverage === "no_data" ? <p className="panel">No indexed data for {countryNames[filters.country as keyof typeof countryNames] ?? "this location"}. Indexed: {index.countries.map((entry) => entry.name).join(", ")}.</p> :
        searchError ? <p role="alert" className="notice">The search could not be completed. Please retry.</p> :
        !places.length ? <p className="panel">No matching businesses in the indexed data for these filters. The location is covered; try another category or status.</p> : <>
          <p>{approximate ? "About " + (Math.round(total / 100) * 100).toLocaleString() : total.toLocaleString()} matching business{total === 1 ? "" : "es"} · page {filters.page} of {lastPage}{total > maxStoredPages * storedPageSize ? ` (showing the first ${(maxStoredPages * storedPageSize).toLocaleString()}; saved ones drop out with "Only new businesses", so new ones move up)` : ""} ·{" "}
            <a className="button small secondary" href={"/discover/export?" + query} download>Export as CSV</a></p>
          <form action={saveStoredPlaces} className="space-y-3">
            <input type="hidden" name="return" value={returnPath} />
            {Object.entries({ country: filters.country, subdivision: filters.subdivision, city: filters.city, category: filters.category, website: filters.website, prospect: filters.prospect, q: filters.q, email: filters.email, sort: filters.sort, fresh: filters.fresh })
              .map(([key, value]) => <input key={key} type="hidden" name={key} value={value} />)}
            <div className="panel flex flex-wrap items-center gap-3">
              <SelectAll key={"all:" + returnPath + filters.page} name="ids" showCount={false} />
              <PersistentSelection key={returnPath + filters.page} name="ids" storageKey={"discover:" + filterQuery(filters, 1).toString()} />
              <BatchRunner label="Save selected as leads" busyLabel="Saving leads" name="ids" job="save" size={50} next={{ href: "/leads", label: "Open My leads" }} />
              <button name="mode" value="all" className="secondary">Save first 200 matches</button>
              <button formAction={researchPlaces} className="secondary" title="AI models search Google for each ticked business's own website">🔎 Deep research selected</button>
            </div>
            <p className="text-sm">Deep research: AI models look for each business&apos;s own website (Google search when your keys allow it, otherwise what the AIs know plus likely web addresses from the name and email), and every site found is opened and checked. Runs every night and when you ask.
              Businesses found to have a website are marked <strong>Has a website</strong>, leave this list and can no longer be selected.</p>
            <div className="panel overflow-x-auto">
              <table className="w-full text-sm"><caption className="sr-only">Indexed businesses matching the filters</caption>
                <thead><tr><th><span className="sr-only">Select</span></th><th>Business and contact</th><th>Location</th><th>Category</th><th>Website</th><th>Saved</th></tr></thead>
                <tbody>{places.map((place) => {
                  const lead = saved.get(place.identity);
                  const hasWebsite = place.prospect_status === "has_website";
                  const queued = Boolean(place.research_requested_at && (!place.research_at || place.research_at < place.research_requested_at));
                  return <tr key={place.id}>
                    <td>{lead ? <span className="text-xs" title="Already saved">✓</span>
                      : hasWebsite ? <input type="checkbox" disabled className="h-5 w-5" title="Has a website — cannot be selected" aria-label={place.name + " has a website and cannot be selected"} />
                      : <input id={"pick-" + place.id} type="checkbox" name="ids" value={place.id} className="h-5 w-5 cursor-pointer" aria-label={"Select " + place.name} />}</td>
                    <th scope="row">{lead ? <Link href={"/leads/" + lead.id}>{place.name}</Link> : <label htmlFor={"pick-" + place.id} className="inline cursor-pointer">{place.name}</label>}
                      <span className="block text-xs font-normal">{[
                        (place.email ?? place.overture_emails?.[0]) && "✉ " + (place.email ?? place.overture_emails?.[0]),
                        (place.phone ?? place.overture_phones?.[0]) && "☎ " + (place.phone ?? place.overture_phones?.[0]),
                        (place.overture_socials?.length || place.website_status === "third_party_only") && "💬 social page",
                      ].filter(Boolean).join(" · ") || "No contact details"}</span></th>
                    <td>{[place.city_name, place.county_name, place.subdivision_name].filter(Boolean).join(", ") || "—"}</td>
                    <td>{place.category.replaceAll("_", " ")}</td>
                    <td className="space-y-1">
                      <span className={"badge " + (prospectStatuses.includes(place.prospect_status) ? "good" : place.prospect_status === "needs_review" ? "warn" : "")}>
                        {prospectLabels[place.prospect_status as keyof typeof prospectLabels] ?? place.prospect_status}</span>
                      {queued ? <span className="badge block w-fit">🔎 Deep research queued…</span>
                        : place.research_status && <span className={"badge block w-fit " + (place.research_status === "website" ? "" : place.research_status === "unsure" ? "warn" : "good")}
                          title={place.research_note ?? ""}>{researchLabels[place.research_status].replace("Deep research:", `Deep research (${shortDate(place.research_at)}):`)}</span>}
                      {place.research_status && place.research_status !== "none" && place.research_url &&
                        <a className="block text-xs" href={publicLink(place.research_url) ?? "#"} target="_blank" rel="noreferrer">{place.research_url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 40)} ↗</a>}
                      <details className="text-xs"><summary className="cursor-pointer">Why?</summary>
                      <span className="block text-xs">Source: {websiteEvidenceLabels[place.website_status as keyof typeof websiteEvidenceLabels]}</span>
                      {place.overture_checked_at && <span className="block text-xs">Overture: {place.overture_name
                        ? [place.overture_websites?.length ? "website " + place.overture_websites[0].replace(/^https?:\/\/(www\.)?/, "").slice(0, 40) : "",
                          place.overture_socials?.length ? "social profile" : "", place.overture_status === "permanently_closed" ? "closed" : ""].filter(Boolean).join(", ") || "matched, no website"
                        : "no match"}</span>}
                      {place.research_at && <span className="block text-xs">Deep research {day(place.research_at)}: {(place.research_note ?? "").slice(0, 160)}</span>}
                      {place.web_checked_at && <span className="block text-xs" title={place.web_reason ?? ""}>Check {day(place.web_checked_at)}: {place.web_url
                        ? <a href={publicLink(place.web_url) ?? "#"} rel="noreferrer">{place.web_url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 40)}</a> : (place.web_reason ?? "").slice(0, 60)}</span>}
                      </details>
                      <a className="button small secondary mt-1" href={"https://www.google.com/maps/search/?" + new URLSearchParams({ api: "1", query: [place.name, place.address, place.city_name, place.subdivision_name].filter(Boolean).join(", ") })}
                        target="_blank" rel="noreferrer">Google Maps ↗</a>
                      <a className="button small secondary mt-1" href={"https://www.google.com/search?" + new URLSearchParams({ q: [place.name, place.city_name ?? place.county_name].filter(Boolean).join(" ") })}
                        target="_blank" rel="noreferrer">Search on Google ↗</a>
                      {!hasWebsite && !queued && <button formAction={researchPlaces} name="research" value={place.id} className="small secondary mt-1 block">🔎 Deep research</button>}
                    </td>
                    <td>{lead ? <Link className="button small secondary" href={"/leads/" + lead.id}>Saved — open</Link> : "—"}</td>
                  </tr>;
                })}</tbody>
              </table>
            </div>
          </form>
          <Pager label="Result pages" page={filters.page} last={lastPage} href={pageLink} />
        </>}
    </section>}

    </>}

    <details className="panel" id="csv-import" open={params.method === "csv" || !active.length || undefined}>
      <summary className="cursor-pointer font-semibold">Import a CSV from another permitted source</summary>
      <form action={importCsv} className="mt-4 grid gap-4 sm:grid-cols-2">
        <label>Business CSV<input type="file" name="csv" accept=".csv,text/csv" required /></label>
        <label>Source license or reuse permission<input name="license" required maxLength={200} /></label>
        <p className="text-sm sm:col-span-2">Required headers are name, country, city, category and source_url. Supported optional headers are {csvProvider.fields.filter((field) => !["name","country","city","category","source_url"].includes(field)).join(", ")}.</p>
        <label>Country<select name="country"><option value="">All countries</option><option value="US">United States</option><option value="GB">United Kingdom</option><option value="CA">Canada</option><option value="AU">Australia</option></select></label>
        <label>Region<input name="region" maxLength={120} /></label>
        <label>City<input name="city" maxLength={120} /></label>
        <label>Category<input name="category" maxLength={120} /></label>
        <label>Website status<select name="website"><option value="">Any status</option>{Object.entries(websiteLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>Record limit<input name="limit" type="number" defaultValue={100} min={1} max={500} required /></label>
        <label className="flex-row"><input name="hasEmail" type="checkbox" /> Has public email</label>
        <label className="flex-row"><input name="hasPhone" type="checkbox" /> Has public telephone</label>
        <Submit pendingLabel="Importing…" />
      </form>
    </details>
  </Shell>;
}
