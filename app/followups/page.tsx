import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { Flash } from "../flash";
import { Shell } from "../shell";
import { Folded } from "../components/folded";
import { confirmLeadLocation, endFollowups, moveFollowup, resolveFollowup, setFollowupsEnabled, setFollowupsSending, skipFollowup } from "../workflow";
import subdivisionZones from "../../data/subdivision_zones.json";

// The follow-up calendar. Shown in US Eastern time (with each business's own local time): Follow-up 1 is 7 days after
// the first email, Follow-up 2 one month after Follow-up 1 was sent, both moved past weekends, public holidays and your
// quiet days in the business's own state. Nothing on this page sends email.
const ET = "America/New_York";
const zones = subdivisionZones as unknown as Record<string, { name: string; zones: string[] }>;
const statusLabels: Record<string, [string, string]> = {
  scheduled: ["Scheduled", ""], held: ["Held", "warn"], drafted: ["Draft: waiting for your approval", "warn"],
  approved: ["Approved: waits for its time", "good"], sending: ["Sending", "good"], sent: ["Sent", "good"],
  skipped: ["Skipped", ""], cancelled: ["Cancelled", ""], needs_decision: ["Needs your decision", "warn"],
};
const statuses = Object.keys(statusLabels);
type Row = { id: string; step: number; status: string; reason: string | null; due_date: string | null; scheduled_date: string | null;
  window_start: string | null; time_zone: string | null; counted_from: string; history: { at: string; event: string; detail: string | null }[];
  business_id: string; message_id: string | null; businesses: { name: string; city: string; region: string } | null };

const when = (value: string | null, tz: string, withDay = true) => value ? new Intl.DateTimeFormat("en-US", {
  timeZone: tz, ...(withDay ? { weekday: "short", month: "short", day: "numeric" } : {}), hour: "numeric", minute: "2-digit", timeZoneName: "short",
}).format(new Date(value)) : "—";
const dayLabel = (day: string | null) => day ? new Date(day + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }) : "—";
const todayIn = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const etDay = (row: Row) => row.window_start ? new Intl.DateTimeFormat("en-CA", { timeZone: ET, year: "numeric", month: "2-digit", day: "2-digit" })
  .format(new Date(row.window_start)) : row.scheduled_date;

export default async function FollowUps({ searchParams }: { searchParams: Promise<{ m?: string; error?: string; notice?: string }> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const today = todayIn(ET);
  const month = /^\d{4}-\d{2}$/.test(params.m ?? "") ? params.m! : today.slice(0, 7);
  const [year, monthNumber] = month.split("-").map(Number);
  const first = new Date(Date.UTC(year, monthNumber - 1, 1));
  const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const shift = (by: number) => { const d = new Date(Date.UTC(year, monthNumber - 1 + by, 1)); return d.toISOString().slice(0, 7); };
  const from = new Date(Date.UTC(year, monthNumber - 1, 0)).toISOString().slice(0, 10);
  const to = new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);
  const columns = "id,step,status,reason,due_date,scheduled_date,window_start,time_zone,counted_from,history,business_id,message_id,businesses(name,city,region)";

  const [settings, inMonth, held, counts, review, decisions] = await Promise.all([
    db.from("owner_settings").select("followups_enabled,followups_start_at,followups_sending").maybeSingle(),
    db.from("followups").select(columns).gte("scheduled_date", from).lte("scheduled_date", to).order("window_start").limit(1000),
    db.from("followups").select(columns).eq("status", "held").order("created_at").limit(500),
    Promise.all(statuses.map((value) => db.from("followups").select("id", { count: "exact", head: true }).eq("status", value))),
    db.from("businesses").select("id,name,city,region,subdivision_code,location_note").eq("location_status", "needs_review").order("name").limit(200),
    db.from("followups").select(columns).eq("status", "needs_decision").order("updated_at").limit(50),
  ]);
  const sending = (settings.data?.followups_sending ?? "dry_run") as "off" | "dry_run" | "live";
  const decisionRows = (decisions.data ?? []) as unknown as Row[];
  const rows = ((inMonth.data ?? []) as unknown as Row[]).filter((row) => (etDay(row) ?? "").startsWith(month));
  const heldRows = (held.data ?? []) as unknown as Row[];
  const count = Object.fromEntries(statuses.map((value, index) => [value, counts[index].count ?? 0]));
  const enabled = Boolean(settings.data?.followups_enabled);
  const byDay = new Map<string, Row[]>();
  for (const row of rows) { const key = etDay(row)!; byDay.set(key, [...(byDay.get(key) ?? []), row]); }
  const leading = (first.getUTCDay() + 6) % 7;  // weeks start on Monday
  const cells = [...Array(leading).fill(null), ...Array.from({ length: days }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`)];

  const actions = (row: Row) => ["scheduled", "held", "drafted", "approved"].includes(row.status) && <div className="flex flex-wrap items-end gap-2">
    {row.status !== "held" && <form action={moveFollowup} className="flex items-end gap-1"><input type="hidden" name="id" value={row.id} />
      <label className="text-xs">Move to<input type="date" name="day" min={today} required className="small" /></label><button className="small secondary">Move</button></form>}
    <form action={skipFollowup}><input type="hidden" name="id" value={row.id} /><button className="small secondary">Skip</button></form>
    <form action={endFollowups}><input type="hidden" name="business" value={row.business_id} /><button className="small secondary">End follow-ups</button></form>
  </div>;
  const rowView = (row: Row) => <tr key={row.id}>
    <th scope="row"><Link href={"/leads/" + row.business_id}>{row.businesses?.name ?? "Lead"}</Link>
      <span className="block text-xs font-normal">{[row.businesses?.city, row.businesses?.region].filter(Boolean).join(", ")}</span></th>
    <td>Follow-up {row.step}<span className="block text-xs">{row.step === 1 ? "first email" : "Follow-up 1"} sent {when(row.counted_from, ET)}</span></td>
    <td>{row.window_start ? <>{when(row.window_start, ET)}<span className="block text-xs">their time: {when(row.window_start, row.time_zone ?? ET)} (window 10:00–16:00)</span></>
      : "—"}<span className="block text-xs">due {dayLabel(row.due_date)}</span></td>
    <td><span className={"badge " + statusLabels[row.status][1]}>{statusLabels[row.status][0]}</span>
      {row.reason && <span className="block text-xs">{row.reason}</span>}
      {row.status === "drafted" && row.message_id && <Link className="block text-xs" href={"/outreach?message=" + row.message_id}>Open the draft →</Link>}
      <details className="text-xs"><summary className="cursor-pointer">History</summary><ul className="list-disc pl-4">{row.history.map((item, index) =>
        <li key={index}>{when(item.at, ET)} · {item.event}{item.detail ? ": " + item.detail : ""}</li>)}</ul></details></td>
    <td>{actions(row)}</td>
  </tr>;
  const table = (list: Row[]) => <div className="relative overflow-x-auto"><table className="w-full text-sm">
    <thead><tr><th>Business</th><th>Follow-up</th><th>When (US Eastern)</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
    <tbody>{list.map(rowView)}</tbody></table></div>;

  return <Shell>
    <h1>Follow-ups</h1>
    <Flash error={params.error} notice={params.notice} />
    <section className="panel space-y-2">
      <form action={setFollowupsEnabled} className="flex flex-wrap items-center gap-3">
        <input type="hidden" name="return" value="/followups" />
        <span>Follow-ups are <strong>{enabled ? "on" : "off"}</strong>
          {enabled && settings.data?.followups_start_at ? ` (for first emails sent since ${when(settings.data.followups_start_at, ET)})` : ""}.</span>
        <button name="enabled" value={enabled ? "off" : "on"} className={enabled ? "small secondary" : "small"}>{enabled ? "Switch off" : "Switch on"}</button>
      </form>
      <p className="text-sm">Follow-up 1 comes 7 days after the first email, Follow-up 2 one month after Follow-up 1 is sent; both on the business&apos;s next
        local working day (no weekends, public holidays or your quiet days), between 10:00 and 16:00 their time. They are prepared as drafts 3 days
        ahead for you to approve in <Link href="/outreach?status=draft">Emails → Drafts</Link>. A reply, unsubscribe, bounce or Do Not Contact cancels them.
        After Follow-up 2 a business is never emailed again.</p>
      <form action={setFollowupsSending} className="flex flex-wrap items-center gap-2 text-sm">
        <span>Sending:</span>
        {([["off", "Off"], ["dry_run", "Dry run (nothing sent)"], ["live", "Live"]] as const).map(([value, label]) =>
          <button key={value} name="mode" value={value} className={"small " + (sending === value ? "" : "secondary")} aria-pressed={sending === value}>{label}</button>)}
      </form>
      <p className="text-xs">{sending === "live" ? "Live: approved follow-ups go out automatically in each business's 10:00–16:00 window (no browser needed). Each is checked for a reply first."
        : sending === "dry_run" ? "Dry run: at each follow-up's time the app does every check and records \u201cwould have been sent\u201d in its history; nothing is sent."
        : "Off: approved follow-ups wait."}</p>
      <p className="flex flex-wrap gap-3 text-sm">{statuses.map((value) => <span key={value}><span className={"badge " + statusLabels[value][1]}>{statusLabels[value][0]}</span> {count[value]}</span>)}</p>
    </section>

    {(review.data?.length ?? 0) > 0 && <section className="panel space-y-2">
      <h2 className="text-base">Location to confirm ({review.data!.length})</h2>
      <p className="text-sm">These leads&apos; time zone could not be confirmed, so their follow-ups wait. Pick the right one.</p>
      <Folded count={review.data!.length} label="leads" openUpTo={5}>
        <ul className="space-y-2">{review.data!.map((lead) => {
          const place = lead.subdivision_code ? zones[lead.subdivision_code] : undefined;
          return <li key={lead.id} className="text-sm"><Link href={"/leads/" + lead.id}><strong>{lead.name}</strong></Link> · {lead.city}, {lead.region}
            <span className="block text-xs">{lead.location_note}</span>
            {place ? <form action={confirmLeadLocation} className="mt-1 flex flex-wrap items-end gap-2"><input type="hidden" name="id" value={lead.id} />
              <label className="text-xs">Time zone<select name="time_zone" defaultValue={place.zones[0]}>{place.zones.map((zone) =>
                <option key={zone} value={zone}>{zone.replace("America/", "").replaceAll("_", " ")} (now {when(new Date().toISOString(), zone, false)})</option>)}</select></label>
              <button className="small">Confirm</button></form>
              : <span className="block text-xs">Its state/province is unknown: check the lead&apos;s address.</span>}
          </li>;
        })}</ul>
      </Folded>
    </section>}

    {decisionRows.length > 0 && <section className="notice space-y-2" role="alert">
      <h2 className="text-base">Needs your decision ({decisionRows.length})</h2>
      <p className="text-sm">The app could not record whether these were sent and could not find them in your Gmail Sent folder. They are never
        resent automatically. Look in Gmail (Sent), then tell the app.</p>
      <ul className="space-y-2 text-sm">{decisionRows.map((row) => <li key={row.id}><strong>{row.businesses?.name}</strong>: Follow-up {row.step}
        <span className="actions mt-1">
          <form action={resolveFollowup}><input type="hidden" name="id" value={row.id} /><input type="hidden" name="sent" value="yes" /><button className="small">It was sent</button></form>
          <form action={resolveFollowup}><input type="hidden" name="id" value={row.id} /><input type="hidden" name="sent" value="no" /><button className="small secondary">It was not sent</button></form>
        </span></li>)}</ul>
    </section>}

    {heldRows.length > 0 && <section className="panel space-y-2">
      <h2 className="text-base">Held ({heldRows.length})</h2>
      <Folded count={heldRows.length} label="held follow-ups" openUpTo={5}>{table(heldRows)}</Folded>
    </section>}

    <section className="panel space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base">{first.toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" })} (US Eastern)</h2>
        <div className="actions"><Link className="button small secondary" href={"/followups?m=" + shift(-1)}>← Previous</Link>
          {month !== today.slice(0, 7) && <Link className="button small secondary" href="/followups">This month</Link>}
          <Link className="button small secondary" href={"/followups?m=" + shift(1)}>Next →</Link></div>
      </div>
      <div className="grid grid-cols-7 gap-1 text-xs" role="grid" aria-label="Follow-up calendar">
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((name) => <div key={name} className="p-1 text-center font-semibold">{name}</div>)}
        {cells.map((day, index) => day === null ? <div key={"blank" + index} /> :
          <div key={day} className={"min-h-16 min-w-0 overflow-hidden rounded border p-1 " + (day === today ? "border-emerald-600" : "border-slate-200 dark:border-slate-800")}>
            <div className="font-semibold">{Number(day.slice(8))}</div>
            {(byDay.get(day) ?? []).slice(0, 4).map((row) => <div key={row.id} className="truncate" title={`${row.businesses?.name}: Follow-up ${row.step}, ${statusLabels[row.status][0]}`}>
              <span className={"badge " + statusLabels[row.status][1]}>{row.step}</span> {row.businesses?.name}</div>)}
            {(byDay.get(day)?.length ?? 0) > 4 && <div>+{byDay.get(day)!.length - 4} more</div>}
          </div>)}
      </div>
      {rows.length ? <Folded count={rows.length} label="follow-ups this month" openUpTo={15}>{table(rows)}</Folded>
        : <p className="text-sm">{enabled ? "No follow-ups this month." : "No follow-ups yet: switch follow-ups on above."}</p>}
    </section>
  </Shell>;
}
