import { channelLabels, channelOutcomes, callScript, isFacebook, outcomeLabels, socialLabel, socialMessage, type ScriptFacts } from "../../../lib/contact";
import { publicLink } from "../../../lib/discovery";
import { CopyButton } from "../../components/copy-button";
import { day } from "../../labels";
import { logContact } from "../../workflow";

type Contact = { id: string; kind: string; value: string; status: string };
type Attempt = { id: string; channel: string; outcome: string; note: string; created_at: string };

function OutcomeForm({ business, name, channel }: { business: string; name: string; channel: keyof typeof channelLabels }) {
  return <form action={logContact} className="space-y-2">
    <input type="hidden" name="business" value={business} /><input type="hidden" name="name" value={name} />
    <input type="hidden" name="channel" value={channel} />
    <label>Note (optional)<input name="note" maxLength={1000} placeholder="e.g. spoke to the owner, call back Friday" /></label>
    <div className="flex flex-wrap gap-2" role="group" aria-label={"Record the result of the " + channelLabels[channel].toLowerCase()}>
      {channelOutcomes[channel].map((outcome) => <button key={outcome} name="outcome" value={outcome}
        className={outcome === "interested" ? "" : outcome === "do_not_contact" ? "danger" : "secondary"}>{outcomeLabels[outcome]}</button>)}
    </div>
  </form>;
}

// The fastest way to reach this business: phone first, then social profiles, then email.
export function ContactPanel({ business, name, facts, contacts, attempts, doNotContact }:
  { business: string; name: string; facts: ScriptFacts; contacts: Contact[]; attempts: Attempt[]; doNotContact: boolean }) {
  const usable = contacts.filter((contact) => contact.status !== "rejected");
  const phones = usable.filter((contact) => contact.kind === "phone");
  const socials = usable.filter((contact) => contact.kind === "social");
  const emails = usable.filter((contact) => contact.kind === "email");
  const script = callScript(facts);
  const message = socialMessage(facts);

  if (doNotContact) {
    return <section id="contact" className="panel space-y-2"><h2>Contact this business</h2>
      <p className="notice">This business asked not to be contacted, or was marked Do not contact. The app will not suggest contacting it again.</p></section>;
  }
  return <section id="contact" className="panel space-y-4" aria-labelledby="contact-heading">
    <h2 id="contact-heading">Contact this business</h2>
    {!phones.length && !socials.length && !emails.length && <p>No phone, social profile or email is recorded yet. Use <strong>Search on Google</strong> to find one, then add it under More details → Public contacts.</p>}

    {phones.length > 0 && <details className="space-y-2">
      <summary className="cursor-pointer font-semibold">📞 Phone {phones.map((phone) => phone.value).join(" or ")} — open for the call script</summary>
      <p className="flex flex-wrap gap-3">{phones.map((phone) => <a key={phone.id} className="button" href={"tel:" + phone.value}>☎ Call {phone.value}</a>)}</p>
      <pre className="whitespace-pre-wrap rounded-md bg-slate-100 p-3 font-sans text-sm dark:bg-slate-800">{script}</pre>
      <CopyButton text={script} label="Copy call script" />
      <p className="text-sm">After the call, record what happened:</p>
      <OutcomeForm business={business} name={name} channel="phone" />
    </details>}

    {socials.length > 0 && <details className="space-y-2">
      <summary className="cursor-pointer font-semibold">💬 Message on {socials.map((social) => socialLabel(social.value)).join(", ")}</summary>
      <p className="flex flex-wrap gap-3">{socials.map((social) => {
        const link = publicLink(social.value);
        return link ? <a key={social.id} className="button secondary" href={link} target="_blank" rel="noreferrer">Open {socialLabel(social.value)} page ↗</a> : null;
      })}</p>
      {socials.some((social) => isFacebook(social.value)) && <p className="text-sm">On Facebook, open the page and press <strong>Message</strong>. Paste the text below and send it yourself.</p>}
      <pre className="whitespace-pre-wrap rounded-md bg-slate-100 p-3 font-sans text-sm dark:bg-slate-800">{message}</pre>
      <CopyButton text={message} label="Copy message" />
      <OutcomeForm business={business} name={name} channel="social" />
    </details>}

    {emails.length > 0 && <p>✉ Email: {emails.map((email) => email.value).join(", ")} — draft and approve an email in the Outreach section below.</p>}

    {attempts.length > 0 && <div>
      <h3 className="font-semibold">Contact history</h3>
      <ul className="list-disc pl-6 text-sm">{attempts.map((attempt) => <li key={attempt.id}>
        {day(attempt.created_at)} · {channelLabels[attempt.channel as keyof typeof channelLabels] ?? attempt.channel}: <strong>{outcomeLabels[attempt.outcome as keyof typeof outcomeLabels] ?? attempt.outcome}</strong>
        {attempt.note && <> — {attempt.note}</>}</li>)}</ul>
    </div>}
    <p className="text-xs">Call and message by hand only. If anyone asks not to be contacted, record <strong>Asked not to be contacted</strong> and the app will exclude them from all outreach.</p>
  </section>;
}
