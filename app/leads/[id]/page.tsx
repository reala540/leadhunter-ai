import { notFound } from "next/navigation";
import { z } from "zod";
import { requireAdmin } from "../../../lib/auth";
import { evidenceScore, publicLink, websiteLabels } from "../../../lib/discovery";
import { Shell } from "../../shell";

export default async function Lead({ params }: { params: Promise<{ id: string }> }) {
  const db = await requireAdmin();
  const id = z.uuid().safeParse((await params).id);
  if (!id.success) notFound();
  const [business, sources] = await Promise.all([
    db.from("businesses").select("*").eq("id", id.data).maybeSingle(),
    db.from("business_sources").select("id,source_url,source_id,evidence,collected_at,discovery_jobs(source_license)")
      .eq("business_id", id.data).order("collected_at", { ascending: false }).limit(100),
  ]);
  if (business.error) return <Shell><p role="alert" className="notice">Could not load this lead. Refresh to retry.</p></Shell>;
  if (!business.data) notFound();

  const lead = business.data;
  const website = lead.website ? publicLink(lead.website) : null;
  const status = lead.website_status as keyof typeof websiteLabels;
  const descriptions = {
    unknown: "The source supplied no website URL. The business may still have a website.",
    third_party_only: "The supplied URL points to a third-party platform.",
    website_candidate: "The source listed a website URL. Availability and ownership require review.",
  };
  return <Shell>
    <h1>{lead.name}</h1>
    <section className="panel space-y-3">
      <h2>Business record</h2>
      <p>{lead.category} · {[lead.address, lead.city, lead.region, lead.country].filter(Boolean).join(", ")}</p>
      <p>Discovered <time dateTime={lead.discovered_at}>{new Date(lead.discovered_at).toISOString().slice(0, 10)}</time></p>
      <p>{lead.email && <>Public email {lead.email}<br /></>}{lead.phone && <>Public telephone {lead.phone}</>}</p>
      <p><strong>Evidence coverage {evidenceScore({ ...lead, website_status: status, address: lead.address, phone: lead.phone, email: lead.email })}/4</strong>
        {" "}One point each for an address, telephone, email and a candidate website. This measures the fields present in the business record.</p>
      <p><strong>{websiteLabels[status]}</strong> · {descriptions[status]}</p>
      {website && <a href={website} rel="noreferrer">Open listed website</a>}
    </section>
    <section className="space-y-3">
      <h2>Source evidence</h2>
      {sources.error && <p role="alert" className="notice">Source evidence could not be loaded. Refresh to retry.</p>}
      {sources.data?.length === 100 && <p>Showing up to 100 recent observations.</p>}
      {sources.data?.map((source) => {
        const url = publicLink(source.source_url);
        const job = source.discovery_jobs as unknown as { source_license: string } | null;
        return <article key={source.id} className="panel space-y-2 break-words">
          <p>{url ? <a href={url} rel="noreferrer">{url}</a> : "Source URL unavailable"}</p>
          <p>Collected <time dateTime={source.collected_at}>{new Date(source.collected_at).toISOString()}</time></p>
          {source.source_id && <p>Source record {source.source_id}</p>}
          {job && <p>Source license or permission · {job.source_license}</p>}
          <dl className="grid gap-2 sm:grid-cols-2">{Object.entries(source.evidence as Record<string, unknown>)
            .filter(([, value]) => typeof value === "string" && value.length)
            .map(([key, value]) => <div key={key}><dt className="font-semibold capitalize">{key.replaceAll("_", " ")}</dt><dd>{String(value)}</dd></div>)}</dl>
        </article>;
      })}
    </section>
  </Shell>;
}
