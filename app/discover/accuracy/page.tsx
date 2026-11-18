import Link from "next/link";
import { requireAdmin } from "../../../lib/auth";
import { prospectLabels, prospectStatuses } from "../../../lib/locations";
import { Flash } from "../../flash";
import { Shell } from "../../shell";
import { saveAccuracyReview } from "../../workflow";

const answers = { has_website: "Has its own website", social_only: "Social profile only", no_website: "No website", closed: "Closed", unsure: "Not sure" } as const;
type Review = { identity: string; place_name: string; app_status: string; answer: keyof typeof answers };

// A manually reviewed sample: the app's verdict versus what you find on Google Maps.
export default async function Accuracy({ searchParams }: { searchParams: Promise<{ city?: string; error?: string; notice?: string }> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const { data: cityRows } = await db.from("place_locations").select("city_id,city_name,county_name,places").not("city_id", "is", null)
    .order("places", { ascending: false }).limit(30);
  const cities = cityRows ?? [];
  const city = cities.find((row) => row.city_id === params.city) ?? cities.find((row) => row.city_name === "Austin") ?? cities[0];
  const sample = async (statuses: string[]) => city ? (await db.from("active_places").select("identity,name,address,city_name,subdivision_name,prospect_status,web_url,web_reason")
    .eq("city_id", city.city_id).in("prospect_status", statuses).order("identity").limit(15)).data ?? [] : [];
  const [prospects, withSites, reviewsResult] = await Promise.all([
    sample(prospectStatuses), sample(["has_website"]),
    db.from("accuracy_reviews").select("identity,place_name,app_status,answer").order("reviewed_at", { ascending: false }).limit(1000),
  ]);
  const reviews = (reviewsResult.data ?? []) as Review[];
  const byIdentity = new Map(reviews.map((review) => [review.identity, review]));
  const prospectReviews = reviews.filter((review) => prospectStatuses.includes(review.app_status));
  const siteReviews = reviews.filter((review) => review.app_status === "has_website");
  const count = (list: Review[], answer: string[]) => list.filter((review) => answer.includes(review.answer)).length;
  const rows = [...prospects, ...withSites];

  return <Shell>
    <p><Link href="/discover">← Discover</Link></p>
    <h1>Check accuracy</h1>
    <Flash error={params.error} notice={params.notice} />
    <section className="panel space-y-2">
      <h2>Results so far ({reviews.length} reviewed)</h2>
      <table className="text-sm"><tbody>
        <tr><th scope="row">App said prospect</th><td>{prospectReviews.length} reviewed: {count(prospectReviews, ["no_website", "social_only"])} correct ·{" "}
          <strong>{count(prospectReviews, ["has_website"])} wrong (actually have a website)</strong> · {count(prospectReviews, ["closed"])} closed · {count(prospectReviews, ["unsure"])} unsure</td></tr>
        <tr><th scope="row">App said has a website</th><td>{siteReviews.length} reviewed: {count(siteReviews, ["has_website"])} correct ·{" "}
          <strong>{count(siteReviews, ["no_website", "social_only"])} missed prospects</strong> · {count(siteReviews, ["closed"])} closed · {count(siteReviews, ["unsure"])} unsure</td></tr>
      </tbody></table>
      <p className="text-sm">Open each business on Google Maps, then record what you find. Only checked businesses appear here; the sample is the same each time so results are comparable.</p>
    </section>
    <form className="panel flex flex-wrap items-end gap-3" action="/discover/accuracy">
      <label>City<select name="city" defaultValue={city?.city_id ?? ""}>
        {cities.map((row) => <option key={row.city_id} value={row.city_id!}>{row.city_name}{row.county_name ? " — " + row.county_name : ""} ({row.places})</option>)}
      </select></label>
      <button>Show sample</button>
    </form>
    {!rows.length ? <p className="panel">No checked businesses in this city yet. The daily website check will add them.</p> :
      <div className="panel overflow-x-auto"><table className="w-full text-sm">
        <thead><tr><th>Business</th><th>App verdict</th><th>Google Maps</th><th>Your finding</th></tr></thead>
        <tbody>{rows.map((place) => {
          const review = byIdentity.get(place.identity);
          return <tr key={place.identity}>
            <th scope="row">{place.name}<span className="block text-xs font-normal">{place.address}</span></th>
            <td><span className={"badge " + (prospectStatuses.includes(place.prospect_status) ? "good" : "")}>{prospectLabels[place.prospect_status as keyof typeof prospectLabels]}</span>
              {place.web_url && <span className="block text-xs">{place.web_url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 40)}</span>}</td>
            <td><a href={"https://www.google.com/maps/search/?" + new URLSearchParams({ api: "1", query: [place.name, place.address, place.city_name, place.subdivision_name].filter(Boolean).join(", ") })}
              target="_blank" rel="noreferrer">Open ↗</a></td>
            <td><form action={saveAccuracyReview} className="flex flex-wrap gap-1">
              <input type="hidden" name="identity" value={place.identity} /><input type="hidden" name="name" value={place.name} />
              <input type="hidden" name="app_status" value={place.prospect_status} /><input type="hidden" name="city" value={city?.city_id ?? ""} />
              {Object.entries(answers).map(([value, label]) => <button key={value} name="answer" value={value}
                className={review?.answer === value ? "" : "secondary"} aria-pressed={review?.answer === value}>{label}</button>)}
            </form></td>
          </tr>;
        })}</tbody>
      </table></div>}
  </Shell>;
}
