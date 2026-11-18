import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { websiteLabels } from "../../lib/discovery";
import { Shell } from "../shell";

const pageSize = 25;
export default async function Leads({ searchParams }: { searchParams: Promise<{ q?: string; website?: string; page?: string; sort?: string; country?: string; city?: string; email?: string }> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const search = typeof params.q === "string" ? params.q.trim().slice(0, 100) : "";
  const website = typeof params.website === "string" && Object.hasOwn(websiteLabels, params.website) ? params.website : "";
  const country = typeof params.country === "string" && ["US", "GB", "CA", "AU"].includes(params.country) ? params.country : "";
  const city = typeof params.city === "string" ? params.city.trim().slice(0, 100) : "";
  const email = params.email === "1" ? "1" : "";
  const sort = params.sort === "name" ? "name" : "discovered_at";
  const requested = Number(params.page);
  const page = Number.isSafeInteger(requested) && requested >= 1 && requested <= 10000 ? requested : 1;
  let query = db.from("businesses").select("id,name,city,region,country,category,website_status,email,phone,discovered_at", { count: "exact" });
  if (search) query = query.ilike("name", "%" + search.replace(/[\\%_]/g, "\\$&") + "%");
  if (country) query = query.eq("country", country);
  if (city) query = query.ilike("city", "%" + city.replace(/[\\%_]/g, "\\$&") + "%");
  if (email) query = query.not("email", "is", null);
  if (website) query = query.eq("website_status", website);
  const { data, error, count } = await query.order(sort, { ascending: sort === "name" }).order("id")
    .range((page - 1) * pageSize, page * pageSize - 1);
  const pageLink = (number: number) => "/leads?" + new URLSearchParams({ q: search, country, city, email, website, sort, page: String(number) });
  return <Shell>
    <h1>Business leads</h1>
    {Boolean(count) && <Link href="/leads/export" download prefetch={false}>Export up to 10,000 leads as CSV</Link>}
    <form className="panel flex flex-wrap items-end gap-4" action="/leads">
      <label>Business name<input name="q" defaultValue={search} maxLength={100} /></label>
      <label>Website status<select name="website" defaultValue={website}><option value="">Any status</option>
        {Object.entries(websiteLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Country<select name="country" defaultValue={country}><option value="">Any country</option><option value="US">United States</option><option value="GB">United Kingdom</option><option value="CA">Canada</option><option value="AU">Australia</option></select></label>
      <label>City<input name="city" defaultValue={city} maxLength={100} /></label>
      <label className="flex-row"><input name="email" type="checkbox" value="1" defaultChecked={Boolean(email)} /> Has public email</label>
      <label>Sort by<select name="sort" defaultValue={sort}><option value="discovered_at">Newest first</option><option value="name">Business name</option></select></label>
      <button>Apply filters</button>
    </form>
    {error ? <p role="alert" className="notice">Leads could not be loaded. Refresh to retry.</p> : data?.length ?
      <div className="panel overflow-x-auto">
        <table className="w-full text-sm"><caption className="sr-only">Imported business leads</caption>
          <thead><tr><th>Business</th><th>Location</th><th>Category</th><th>Website</th><th>Public contact</th></tr></thead>
          <tbody>{data.map((row) => <tr key={row.id}>
            <th scope="row"><Link href={"/leads/" + row.id}>{row.name}</Link></th>
            <td>{[row.city, row.region, row.country].filter(Boolean).join(", ")}</td>
            <td>{row.category}</td><td>{websiteLabels[row.website_status as keyof typeof websiteLabels]}</td>
            <td>{[row.email, row.phone].filter(Boolean).join(" · ") || "Unavailable"}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="panel">No leads match this view. <Link href="/discover">Import business records</Link></p>}
    <nav aria-label="Lead pages" className="flex gap-4">
      {page > 1 && <Link href={pageLink(page - 1)}>Previous page</Link>}
      {(count ?? 0) > page * pageSize && page < 10000 && <Link href={pageLink(page + 1)}>Next page</Link>}
    </nav>
  </Shell>;
}
