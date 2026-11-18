# Architecture

Next.js App Router renders the workspace on the server; server actions perform every write. Supabase SSR manages the session, and each private page and action checks the user against `LEADHUNTER_ADMIN_ID`. PostgreSQL row-level security independently restricts every table to its owner and requires a provisioned administrator profile for writes.

**Discovery.** The CSV provider and the OpenStreetMap (Overpass) provider normalize records. A transactional RPC writes the import job, canonical businesses and separate source observations. Per-owner advisory locks keep duplicate counts consistent; a database-backed cooldown limits Overpass to one request per minute.

**Verification** (`lib/verify.ts`, `lib/net.ts`). For each lead: (1) the listed link, unless it is a third-party platform; (2) name-derived domains for the lead's country that resolve in DNS; (3) optional Brave web search, skipping directories. Pages are fetched by a hardened client (public-IP enforcement at connect time, manual re-validated redirects, robots.txt, 8 s timeouts, 512 KiB cap). Ownership is scored from telephone, street address, email, title/name, domain and city matches. Contact pages on an owned site are read for emails and telephones. Results are stored in `verification_checks`, `business_contacts` and the business verdict.

**Jobs.** `work_jobs` and `work_job_items` hold queued work. The job page drives one lead per server-action call (`maxDuration` 60 s), so jobs survive serverless limits, can be cancelled at any time, retry each lead up to three times, and resume when the page is reopened.

**Outreach.** Drafts (`messages`) start as `draft`. A trigger forbids any status change to `sending`/`sent`/`failed` outside the `claim_message`/`finish_message` RPCs, forbids edits after approval, and stamps approval time. `claim_message` locks per owner and refuses unapproved, suppressed or excluded recipients and anything over the daily limit. Gmail sending uses OAuth with `gmail.send` + `gmail.metadata`; the refresh token is stored AES-256-GCM encrypted. Unsubscribe uses an unguessable per-message token through a public RPC; one-click `List-Unsubscribe-Post` is supported.

**Sales.** `businesses.stage`, `deals` and `lead_events` (written only by triggers and RPCs) provide the pipeline, revenue and audit trail. Telegram notifications are fire-and-forget.
