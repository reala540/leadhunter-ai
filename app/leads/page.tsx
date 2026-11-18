import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { prospectVerdicts, verdictLabels } from "../../lib/verify";
import { Flash } from "../flash";
import { reviewLabels, stageLabels } from "../labels";
import { Shell } from "../shell";
import { bulkUpdate } from "../workflow";

const pageSize = 25;
type Params = { q?: string; verdict?: string; review?: string; stage?: string; page?: string; sort?: string; country?: string; city?: string; email?: string; error?: string; notice?: string };

export default async function Leads({ searchParams }: { searchParams: Promise<Params> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const pick = <T extends object>(value: unknown, options: T) => typeof value === "string" && Object.hasOwn(options, value) ? value : "";
  const search = typeof params.q === "string" ? params.q.trim().slice(0, 100) : "";
  const verdict = params.verdict === "prospects" ? "prospects" : pick(params.verdict, verdictLabels);
  const review = pick(params.review, reviewLabels);
  const stage = pick(params.stage, stageLabels);
  const country = typeof params.country === "string" && ["US", "GB", "CA", "AU"].includes(params.country) ? params.country : "";
  const city = typeof params.city === "string" ? params.city.trim().slice(0, 100) : "";
  const email = params.email === "1" ? "1" : "";
  const sort = params.sort === "name" ? "name" : "discovered_at";
  const requested = Number(params.page);
  const page = Number.isSafeInteger(requested) && requested >= 1 && requested <= 10000 ? requested : 1;
  let query = db.from("businesses").select("id,name,city,region,country,category,website_status,website_verdict,review_status,stage,email,phone,discovered_at", { count: "exact" });
  if (search) query = query.ilike("name", "%" + search.replace(/[\\%_]/g, "\\$&") + "%");
  if (country) query = query.eq("country", country);
  if (city) query = query.ilike("city", "%" + city.replace(/[\\%_]/g, "\\$&") + "%");
  if (email) query = query.not("email", "is", null);
  if (verdict === "prospects") query = query.in("website_verdict", prospectVerdicts);
  else if (verdict) query = query.eq("website_verdict", verdict);
  if (review) query = query.eq("review_status", review);
  if (stage) query = query.eq("stage", stage);
  const { data, error, count } = await query.order(sort, { ascending: sort === "name" }).order("id")
    .range((page - 1) * pageSize, page * pageSize - 1);
  const filters = { q: search, country, city, email, verdict, review, stage, sort };
  const pageLink = (number: number) => "/leads?" + new URLSearchParams({ ...filters, page: String(number) });
  const returnPath = "/leads?" + new URLSearchParams({ ...filters, page: String(page) });
  return <Shell>
    <h1>Business leads</h1>
    <Flash error={params.error} notice={params.notice} />
    <p className="flex flex-wrap gap-4">
      <Link href="/leads?verdict=prospects">Show likely website prospects</Link>
      {Boolean(count) && <Link href="/leads/export" download prefetch={false}>Export up to 10,000 leads as CSV</Link>}
    </p>
    <form className="panel flex flex-wrap items-end gap-4" action="/leads">
      <label>Business name<input name="q" defaultValue={search} maxLength={100} /></label>
      <label>Website verdict<select name="verdict" defaultValue={verdict}><option value="">Any verdict</option><option value="prospects">Likely needs a website</option>
        {Object.entries(verdictLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Review<select name="review" defaultValue={review}><option value="">Any review status</option>
        {Object.entries(reviewLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Stage<select name="stage" defaultValue={stage}><option value="">Any stage</option>
        {Object.entries(stageLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Country<select name="country" defaultValue={country}><option value="">Any country</option><option value="US">United States</option><option value="GB">United Kingdom</option><option value="CA">Canada</option><option value="AU">Australia</option></select></label>
      <label>City<input name="city" defaultValue={city} maxLength={100} /></label>
      <label className="flex-row"><input name="email" type="checkbox" value="1" defaultChecked={Boolean(email)} /> Has public email</label>
      <label>Sort by<select name="sort" defaultValue={sort}><option value="discovered_at">Newest first</option><option value="name">Business name</option></select></label>
      <button>Apply filters</button>
    </form>
    {error ? <p role="alert" className="notice">Leads could not be loaded. Refresh to retry.</p> : data?.length ? <>
      <form id="bulk" action={bulkUpdate} className="panel flex flex-wrap items-end gap-4">
        <input type="hidden" name="return" value={returnPath} />
        <label>With selected leads<select name="action" defaultValue="verify">
          <option value="verify">Verify websites and contacts</option>
          {Object.entries(reviewLabels).map(([value, label]) => <option key={value} value={value}>Mark as {label.toLowerCase()}</option>)}
        </select></label>
        <button>Apply to selected</button>
        <p className="text-sm">{count} matching lead{count === 1 ? "" : "s"}.</p>
      </form>
      <div className="panel overflow-x-auto">
        <table className="w-full text-sm"><caption className="sr-only">Business leads</caption>
          <thead><tr><th><span className="sr-only">Select</span></th><th>Business</th><th>Location</th><th>Category</th><th>Website verdict</th><th>Review</th><th>Stage</th><th>Public contact</th></tr></thead>
          <tbody>{data.map((row) => <tr key={row.id}>
            <td><input type="checkbox" name="ids" value={row.id} form="bulk" aria-label={"Select " + row.name} /></td>
            <th scope="row"><Link href={"/leads/" + row.id}>{row.name}</Link></th>
            <td>{[row.city, row.region, row.country].filter(Boolean).join(", ")}</td>
            <td>{row.category}</td>
            <td><span className={"badge " + (prospectVerdicts.includes(row.website_verdict) ? "good" : row.website_verdict === "ambiguous" ? "warn" : "")}>
              {verdictLabels[row.website_verdict as keyof typeof verdictLabels]}</span></td>
            <td>{reviewLabels[row.review_status as keyof typeof reviewLabels]}</td>
            <td>{stageLabels[row.stage as keyof typeof stageLabels]}</td>
            <td>{[row.email, row.phone].filter(Boolean).join(" · ") || "Unavailable"}</td>
          </tr>)}</tbody>
        </table>
      </div></> : <p className="panel">No leads match this view. <Link href="/discover">Import business records</Link></p>}
    <nav aria-label="Lead pages" className="flex gap-4">
      {page > 1 && <Link href={pageLink(page - 1)}>Previous page</Link>}
      {(count ?? 0) > page * pageSize && page < 10000 && <Link href={pageLink(page + 1)}>Next page</Link>}
    </nav>
  </Shell>;
}
