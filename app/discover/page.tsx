import { z } from "zod";
import { requireAdmin } from "../../lib/auth";
import { csvProvider, websiteLabels } from "../../lib/discovery";
import { osmCategories } from "../../lib/overpass";
import { importCsv, searchOpenStreetMap } from "../actions";
import { Shell } from "../shell";
import { Submit } from "./submit";

export default async function Discover({ searchParams }: { searchParams: Promise<{ error?: string; job?: string }> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const jobId = z.uuid().safeParse(params.job);
  const job = jobId.success ? await db.from("discovery_jobs")
    .select("scanned,imported,rejected,excluded,deduplicated,created_at,provider").eq("id", jobId.data).maybeSingle() : null;
  return <Shell>
    <h1>Discover businesses</h1>
    <p>Import public business records from a source that allows reuse. Apply filters before saving leads.</p>
    {params.error && <p role="alert" className="notice">{String(params.error).slice(0, 300)}</p>}
    {job?.error && <p role="alert" className="notice">Import results could not be loaded. Refresh to retry.</p>}
    {job?.data && <section className="panel" role="status">
      <h2>{job.data.provider === "openstreetmap" ? "OpenStreetMap import complete" : "Import complete"}</h2>
      <p>{job.data.scanned} scanned · {job.data.imported} imported · {job.data.rejected} invalid · {job.data.excluded} excluded · {job.data.deduplicated} duplicates</p>
    </section>}
    <form action={searchOpenStreetMap} className="panel grid gap-4 sm:grid-cols-2">
      <h2 className="sm:col-span-2">Search OpenStreetMap</h2>
      <p className="text-sm sm:col-span-2">Enter an exact city boundary name. Coverage varies by city and category. Map data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, ODbL.</p>
      <label>Country<select name="country" required defaultValue=""><option value="" disabled>Choose a country</option><option value="US">United States</option><option value="GB">United Kingdom</option><option value="CA">Canada</option><option value="AU">Australia</option></select></label>
      <label>City or town (not a state)<input name="city" maxLength={100} required placeholder="e.g. Austin, Bristol, Toronto, Brisbane" /></label>
      <label>Business category<select name="category">{Object.keys(osmCategories).sort().map((category) => <option key={category} value={category}>{category.replaceAll("_", " ")}</option>)}</select></label>
      <label>Record limit<input name="limit" type="number" defaultValue={50} min={1} max={100} required /></label>
      <label>Businesses to include<select name="target" defaultValue="no_website">
        <option value="no_website">Only businesses with no website listed (best prospects)</option>
        <option value="all">All businesses</option></select></label>
      <Submit label="Search and import" pendingLabel="Searching…" />
    </form>
    <form action={importCsv} className="panel grid gap-4 sm:grid-cols-2">
      <h2 className="sm:col-span-2">Import a CSV</h2>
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
  </Shell>;
}
