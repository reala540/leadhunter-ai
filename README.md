# LeadHunter AI

LeadHunter AI is a private workspace for finding small businesses that need a website, verifying the evidence, and running compliant one-to-one outreach through to a closed deal.

**Workflow**
1. **Discover** — search OpenStreetMap by country, city and one of 23 categories (by default only businesses with no website listed), or import a permitted CSV. Records are deduplicated and every observation keeps its source and licence.
2. **Verify** — for each lead the app checks the listed link, tries likely domains derived from the business name, and optionally runs a web search. Each page is matched against the listed name, telephone, street address, city and email to decide whether the site belongs to the business. Contacts found on the business's own site corroborate or conflict with the listing. Every check stores its URL, method, verdict, reasoning and timestamp. Jobs run in steps that can be cancelled, retried and resumed.
3. **Review** — filter prospects by verdict, review leads individually or in bulk, mark contacts confirmed or rejected, record the legal entity type, and keep notes. All changes are audited.
4. **Outreach** — drafts are generated from verified facts (free Gemini or OpenRouter models if configured, otherwise a template). You edit and approve each one; country rules for the US, UK, Canada and Australia are checked at approval. Sending goes through your Gmail with an unsubscribe link, your postal address and a daily limit; with **Send automatically** on (Settings), the scheduled job sends approved first emails every 15 minutes up to that limit until none are left. The database itself refuses to send unapproved, suppressed or excluded messages. Replies and bounces are detected from Gmail thread headers; an address that bounced, could not be delivered or was refused by Gmail is never emailed again. While new emails are waiting, follow-ups use at most their share of the daily limit (40% by default, Settings).
5. **Autopilot** — one switch on Home. The scheduled job (every 3 minutes, each step every 15) then finds new businesses, queues them for deep research (GitHub Actions researches the queue hourly), drafts, approves (all countries), sends new emails and follow-ups up to your daily limit, checks replies and bounces, and reports each piece of news once on Telegram, with a daily summary.
5. **Sell** — pipeline stages, deals, revenue by currency, dashboard metrics, and Telegram notifications.

## Local development

Requires Node.js 22.12+. Run `npm ci`, copy `.env.example` to `.env.local`, fill in the values from [API_SETUP.md](API_SETUP.md), then `npm run dev`.

Checks: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`.

## Deployment

Hosted free on Cloudflare Workers via OpenNext: `npm run cf:deploy`. See [API_SETUP.md](API_SETUP.md) for every key and the deployment steps. Supabase migrations are in `supabase/migrations/`.

## Status

- [x] Discovery (OpenStreetMap + CSV), deduplication, provenance, export
- [x] Independent website and contact verification with SSRF protection and robots.txt
- [x] Individual and bulk review, audit history, cancellable/resumable jobs
- [x] Outreach drafts, approval, country eligibility, suppression, unsubscribe, Gmail sending, reply tracking
- [x] Pipeline, deals, revenue, dashboard, Telegram notifications
- [ ] Live validation on the deployed app: sign-in, a real OpenStreetMap search, 50–100 verified leads (see [TEST_REPORT.md](TEST_REPORT.md))

See [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md) and [DATA_SOURCES.md](DATA_SOURCES.md).
