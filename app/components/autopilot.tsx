import type { requireAdmin } from "../../lib/auth";
import { setAutopilot } from "../workflow";

type Db = Awaited<ReturnType<typeof requireAdmin>>;

// Home → Autopilot: one switch for the whole pipeline, for when you are away.
export async function Autopilot({ db }: { db: Db }) {
  const { data } = await db.from("owner_settings").select("autopilot,daily_limit,followup_share").maybeSingle();
  const on = Boolean(data?.autopilot);
  const limit = data?.daily_limit ?? 50;
  const share = data?.followup_share ?? 40;
  return <section aria-labelledby="autopilot" className="panel space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 id="autopilot" className="flex items-center gap-2">🤖 Autopilot <span className={"badge " + (on ? "good" : "warn")}>{on ? "On" : "Off"}</span></h2>
      <form action={setAutopilot}>
        <input type="hidden" name="on" value={on ? "off" : "on"} />
        <button className={on ? "secondary" : undefined} type="submit">{on ? "Turn Autopilot off" : "Turn Autopilot on"}</button>
      </form>
    </div>
    {on
      ? <p className="text-sm">Running on its own, every few minutes, even with the app closed: finding new businesses, deep research, writing drafts, approving them (all countries), sending new emails and follow-ups up to <strong>{limit} a day</strong>, and checking replies and bounces. Updates go to Telegram, each piece of news once, with a summary every 24 hours.</p>
      : <p className="text-sm">For when you are busy elsewhere: one switch that finds new businesses, has them deep-researched, writes, approves (all countries) and sends the emails and follow-ups up to your daily limit of <strong>{limit}</strong>, and checks for replies and bounces. It tells you everything on Telegram.</p>}
    <details className="text-sm">
      <summary className="cursor-pointer">The rules it follows</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>An address that bounced, could not be delivered (&quot;Address not found&quot;, &quot;Delivery incomplete&quot;) or was refused by Gmail is never emailed again, and its drafts and follow-ups are cancelled.</li>
        <li>Follow-ups only go to addresses still live: no bounce, no reply, no unsubscribe.</li>
        <li>New emails come first: while new emails are waiting, follow-ups use at most {share}% of the daily limit (change it in Settings).</li>
        <li>Nothing is done twice: no business is saved, drafted or emailed twice, and each conversation is checked in turn.</li>
        <li>Approving all countries means you confirm in advance that UK businesses are limited companies (a lead you marked as a sole trader or partnership is never emailed) and that Canadian and Australian addresses are published by the business. You stay responsible for that.</li>
      </ul>
    </details>
  </section>;
}
