import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { integrationStatus } from "../../lib/config";
import { Flash } from "../flash";
import { day } from "../labels";
import { Shell } from "../shell";
import { Folded, tally } from "../components/folded";
import { GmailStatus } from "../components/gmail-status";
import { addSuppression, checkGmailConnection, connectScheduler, disconnectGmail, removeSuppression, requestGmailTest, saveDailyLimit, saveSettings, setAutoSend, testTelegram } from "../workflow";
import { defaultDailyLimit, maxDailyLimit } from "../../lib/quota";
import { dualTimeText } from "../../lib/time";

export default async function Settings({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const db = await requireAdmin();
  const flash = await searchParams;
  const [settings, suppressions, runs, beats, tests] = await Promise.all([
    db.from("owner_settings").select("sender_name,business_name,postal_address,offer,daily_limit,auto_send,gmail_address,gmail_status,gmail_checked_at").maybeSingle(),
    db.from("suppressions").select("email,reason,created_at").order("created_at", { ascending: false }).limit(1000),
    db.from("enrichment_runs").select("kind,status,processed,summary,started_at,finished_at,error").order("started_at", { ascending: false }).limit(30),
    db.from("scheduler_heartbeats").select("source,cron,version,ran_at").order("ran_at", { ascending: false }).limit(1),
    db.from("scheduler_tests").select("status,requested_at,finished_at,result").order("requested_at", { ascending: false }).limit(1),
  ]);
  const beat = beats.data?.[0];
  const gmailTest = tests.data?.[0];
  const gmailSteps = Object.entries((gmailTest?.result ?? {}) as Record<string, unknown>);
  const lastRun = (kind: string) => (runs.data ?? []).find((run) => run.kind === kind);
  const research = lastRun("research");
  const researchSummary = (research?.summary ?? {}) as Record<string, unknown>;
  const modelsUsed = Object.entries((researchSummary.models ?? {}) as Record<string, number>);
  const webcheck = lastRun("webcheck");
  const values = settings.data ?? { sender_name: "", business_name: "", postal_address: "", offer: "", daily_limit: 50, auto_send: false, gmail_address: null };
  return <Shell>
    <h1>Settings</h1>
    <Flash error={flash.error} notice={flash.notice} />
    {settings.error && <p role="alert" className="notice">Sender settings could not be loaded. Refresh to retry.</p>}
    <section className="panel space-y-3">
      <h2>Integrations</h2>
      <ul className="space-y-1">{integrationStatus().map((item) => <li key={item.name}>
        <span className={"badge " + (item.ready ? "good" : "warn")}>{item.ready ? "Configured" : "Not set"}</span> {item.name} — {item.required}</li>)}</ul>
      <p className="text-sm">Integrations are configured with environment variables. See API_SETUP.md for step-by-step instructions.</p>
    </section>
    <section className="panel space-y-2">
      <h2>Background work</h2>
      <p className="text-sm">These run on GitHub on their own. Their AI keys and Telegram details are GitHub repository secrets
        (GEMINI_API_KEY, GEMINI_API_KEYS, OPENROUTER_API_KEY, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_AI_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID).</p>
      <ul className="space-y-2 text-sm">
        <li><strong>🔎 Deep research:</strong> {research ? <>
          <span className={"badge " + (research.status === "failed" ? "warn" : "good")}>{research.status === "failed" ? "Failed" : research.status === "running" ? "Running" : "Working"}</span>{" "}
          last run {day(research.started_at)}: {research.processed} researched
          {typeof researchSummary.website === "number" ? ` · ${researchSummary.website} have a website` : ""}
          {typeof researchSummary.none === "number" ? ` · ${researchSummary.none} no website` : ""}
          {typeof researchSummary.unsure === "number" ? ` · ${researchSummary.unsure} possible` : ""}
          {typeof researchSummary.stopped === "string" ? ` · ${researchSummary.stopped}` : ""}
          {research.error ? <span className="block notice">{research.error}</span> : null}
          {modelsUsed.length > 0 && <span className="block">AI models that searched Google: {modelsUsed.map(([model, uses]) => `${model} (${uses})`).join(", ")}</span>}
          {research.status !== "failed" && research.processed === 0 && Number(researchSummary.no_search ?? 0) > 0 &&
            <span className="block notice">No Gemini model could search Google in the last run. Check the run log on GitHub (Actions → Deep research).</span>}
        </> : "not run yet."} <Link href="/research">Open research progress</Link></li>
        <li><strong>📅 Follow-ups:</strong> switch them on or off, confirm locations and see the calendar on the <Link href="/followups">Follow-ups</Link> page.</li>
        <li><strong>🌐 Website check:</strong> {webcheck ? <>{webcheck.status === "failed" ? <span className="badge warn">Failed</span> : <span className="badge good">Working</span>}{" "}
          last run {day(webcheck.started_at)}: {webcheck.processed.toLocaleString()} businesses checked</> : "not run yet."}</li>
        <li className="space-y-2"><strong>⏱ Scheduler (Cloudflare, every 15 minutes):</strong>{" "}
          {beat ? <>last run {dualTimeText(beat.ran_at)}{beat.version ? ` · version ${beat.version}` : ""}</> : "no heartbeat yet."}
          <span className="block text-xs">Tests only for now: it records that it ran and carries out the Gmail test you ask for. It sends nothing else.</span>
          {gmailTest && <span className="block">Gmail test: <span className={"badge " + (gmailTest.status === "passed" ? "good" : gmailTest.status === "failed" ? "warn" : "")}>{gmailTest.status}</span>{" "}
            {dualTimeText(gmailTest.finished_at ?? gmailTest.requested_at)}
            {gmailSteps.length > 0 && <span className="block text-xs">{gmailSteps.map(([step, value]) => `${step}: ${typeof value === "object" && value ? JSON.stringify(value) : String(value)}`).join(" · ")}</span>}</span>}
          <span className="actions">
            <form action={connectScheduler}><button className="small secondary">{beat ? "Reconnect scheduler" : "Connect scheduler"}</button></form>
            <form action={requestGmailTest}><button className="small secondary">Run Gmail test (1 email to yourself)</button></form>
          </span></li>
      </ul>
    </section>
    <form action={saveSettings} className="panel grid gap-4 sm:grid-cols-2">
      <h2 className="sm:col-span-2">Sender identity</h2>
      <p className="text-sm sm:col-span-2">Every email ends with your name, your postal address, a clickable Unsubscribe link and a closing line — what CAN-SPAM, CASL and the Spam Act require. New-website emails close with a polite line that rotates between versions such as “If you already have a website I missed, please accept my apologies. Simply reply “Unsubscribe” and I won&apos;t contact you again.” Unsubscribe replies are detected automatically before each send and when you check for replies.</p>
      <label>Your name<input name="sender_name" defaultValue={values.sender_name} maxLength={120} required /></label>
      <label>Business name (optional — leave empty to email as yourself)<input name="business_name" defaultValue={values.business_name} maxLength={160} /></label>
      <label className="sm:col-span-2">Postal address (required by law in sales emails — a P.O. box or mailbox address is fine)<input name="postal_address" defaultValue={values.postal_address} maxLength={400} required /></label>
      <label className="sm:col-span-2">Your offer (used in drafts)<textarea name="offer" defaultValue={values.offer} maxLength={1000} rows={3} /></label>
      <button className="justify-self-start">Save settings</button>
    </form>
    <section className="panel space-y-3">
      <h2>Daily sending limit</h2>
      <p>Now: <strong>{values.daily_limit} email{values.daily_limit === 1 ? "" : "s"} a day</strong>{values.daily_limit === defaultDailyLimit ? " (the default)" : ""}.
        First emails and follow-ups share it, counted over the last 24 hours.</p>
      <form action={saveDailyLimit} className="flex flex-wrap items-end gap-3">
        <label>Your own limit (1–{maxDailyLimit})<input name="daily_limit" type="number" min={1} max={maxDailyLimit} step={1} defaultValue={values.daily_limit} required /></label>
        <button name="mode" value="custom">Save limit</button>
        {values.daily_limit !== defaultDailyLimit && <button name="mode" value="default" className="secondary" formNoValidate>Reset to {defaultDailyLimit}</button>}
      </form>
      <p className="text-xs">Gmail allows a normal account about {maxDailyLimit} recipients a day, so the app never goes above that. Emails go out one every
        15 seconds. Higher numbers raise the chance of landing in spam; increase slowly (for example 50 → 80 → 120) and watch for bounces.</p>
      <h3 className="font-semibold">Send automatically</h3>
      <p>{values.auto_send ? <><span className="badge good">On</span> Approved first emails (Emails → Ready to send) go out by themselves, oldest first,
        up to {values.daily_limit} a day, until none are left. No browser tab needs to stay open.</>
        : <><span className="badge warn">Off</span> Approved first emails go out only when you press Send on the Emails page (with the tab kept open).</>}</p>
      <form action={setAutoSend}>
        <input type="hidden" name="on" value={values.auto_send ? "" : "on"} />
        <button className={values.auto_send ? "secondary" : ""}>{values.auto_send ? "Turn off automatic sending" : "Turn on automatic sending"}</button>
      </form>
      <p className="text-xs">The scheduled job runs every 15 minutes (it must be connected under Background work) and sends up to 6 emails each time,
        10 seconds apart, never past the daily limit (slots needed by follow-ups due today are kept for them). Before sending it checks your inbox for
        unsubscribe requests, and every email gets the same checks as when you press Send.</p>
    </section>
    <section className="panel space-y-3">
      <h2>Gmail</h2>
      <GmailStatus address={values.gmail_address} status={settings.data?.gmail_status ?? null} checkedAt={settings.data?.gmail_checked_at ?? null} />
      {values.gmail_address ? <><p>Account: <strong>{values.gmail_address}</strong></p>
        <div className="actions">
          <form action={checkGmailConnection}><button className="secondary">Check connection</button></form>
          <a className={settings.data?.gmail_status === "needs_reconnect" ? "button" : "button secondary"} href="/api/gmail/connect">Reconnect Gmail</a>
          <form action={disconnectGmail}><button className="danger">Disconnect Gmail</button></form></div>
        <p className="text-sm">The app sends your emails from this account and checks it for replies, bounces and “Unsubscribe” requests.
          You only need to reconnect if the status above says so.</p></> :
        <p><a className="button" href="/api/gmail/connect">Connect Gmail</a> — lets the app send your emails and notice replies, bounces and “Unsubscribe” requests.</p>}
    </section>
    <section className="panel space-y-3">
      <h2>Telegram</h2>
      <p className="text-sm">Send a test to confirm that a configured bot can reach your chat.</p>
      <form action={testTelegram}><button className="secondary">Send a test notification</button></form>
    </section>
    <section className="panel space-y-3">
      <h2>Suppression list</h2>
      <form action={addSuppression} className="flex flex-wrap items-end gap-4">
        <label>Email address<input name="email" type="email" required maxLength={320} /></label><button className="secondary">Suppress</button>
      </form>
      <p className="text-sm">Addresses the app will never email (bounced, unsubscribed or added by you). This happens automatically.</p>
      {suppressions.error ? <p role="alert" className="notice">The suppression list could not be loaded. Refresh to retry.</p> : suppressions.data?.length ?
        // Folded away by default so a long list does not fill the page; scrolls inside when open.
        <Folded count={suppressions.data.length} label={suppressions.data.length === 1 ? "blocked address" : "blocked addresses"}
          detail={tally(suppressions.data.map((row) => row.reason))}>
          <ul className="space-y-1">{suppressions.data.map((row) => <li key={row.email} className="flex flex-wrap items-center gap-3">
            {row.email} <span className="badge">{row.reason}</span> {day(row.created_at)}
            {row.reason === "manual" && <form action={removeSuppression}><input type="hidden" name="email" value={row.email} /><button className="secondary">Remove</button></form>}
          </li>)}</ul>
        </Folded> : <p>No suppressed addresses.</p>}
    </section>
  </Shell>;
}
