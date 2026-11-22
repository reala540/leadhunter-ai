# Service setup — step by step

Everything below is free. Only steps 1–4 are required to run the full workflow; steps 5–6 are optional. Every service used is free.
Never paste keys into chat, Git, or CSV files. In Cloudflare always choose type **Secret** (not Text) for keys. Enter them only as Cloudflare secrets (`npx wrangler secret put NAME` or dashboard → Worker → Settings → Variables & Secrets), or in `.env.local` for local development.

| Variable | Required | Where it comes from |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Supabase → Project Settings → API |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Yes | Supabase → Project Settings → API Keys (`sb_publishable_…`) |
| `LEADHUNTER_ADMIN_ID` | Yes | Supabase → Authentication → Users → your user's UID |
| `LEADHUNTER_SECRET` | For Gmail | You generate it (step 2) |
| `APP_URL` | Set | Already set in `wrangler.jsonc` to `https://leadhunter-ai.atonymutembei.workers.dev` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | For sending email | Google Cloud Console (step 4) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional, free | Telegram @BotFather (step 5) |
| `GEMINI_API_KEY`, `OPENROUTER_API_KEY` | Optional, free | Google AI Studio, OpenRouter (step 6) |

## 1. Supabase (already done for the `leadhunter-ai` project)

1. For a new project, run every SQL file in `supabase/migrations/` once, in filename order, using the SQL editor.
2. Authentication → Sign In / Providers: turn **off** "Allow new users to sign up". Authentication → Users: create your administrator with email and password, copy the UID, then run `insert into public.profiles (id) values ('YOUR_UID');`.
3. Recommended: Authentication → Attack Protection → enable leaked password protection.
4. Copy the project URL and the `sb_publishable_` key from Project Settings. A service-role key is **not** needed.

## 2. Encryption secret

Generate 48 random characters and store them as `LEADHUNTER_SECRET`. It encrypts the stored Gmail token. On macOS/Linux run `openssl rand -base64 36`; on Windows PowerShell run `[Convert]::ToBase64String((1..36 | % {Get-Random -Max 256}))`. If you change it later, reconnect Gmail.

## 3. Hosting on Cloudflare Workers (free plan, commercial use allowed)

The app is deployed to Cloudflare Workers with the OpenNext adapter (`wrangler.jsonc`, `open-next.config.ts`). The public settings (Supabase URL, publishable key, admin ID) live in `wrangler.jsonc`; secrets are stored encrypted in Cloudflare.

**Free plan limits:** 100,000 requests/day, 50 outgoing requests per page load, and 10 ms of CPU per request. Network waiting does not count; Cloudflare tolerates occasional overruns but stops a Worker that exceeds the limit consistently. A single-user workspace stays far below the request limits. If you ever see "Error 1102 (exceeded CPU)", the Workers Paid plan ($5/month) removes it.

**Deploy from your computer** (Node.js 22+):
1. `npm ci`
2. `npx wrangler login`
3. `npm run cf:deploy` — prints the URL, e.g. `https://leadhunter-ai.<your-subdomain>.workers.dev`.
4. Set secrets (each command prompts for the value): `npx wrangler secret put LEADHUNTER_SECRET`, then `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` as needed.

**Or deploy automatically on every push:** Cloudflare dashboard → Workers & Pages → `leadhunter-ai` → Settings → Builds → Connect → choose `reala540/leadhunter-ai`, build command `npx opennextjs-cloudflare build`, deploy command `npx opennextjs-cloudflare deploy`. Runtime secrets go under Settings → Variables & Secrets.

## 4. Gmail OAuth (free)

1. Go to console.cloud.google.com → create a project named "LeadHunter".
2. APIs & Services → Library → enable **Gmail API**.
3. APIs & Services → OAuth consent screen (Google Auth Platform): choose **External**, app name "LeadHunter", your email as support and developer contact. Under **Audience**, add your Gmail address as a **test user**.
4. Data access / Scopes: add `https://www.googleapis.com/auth/gmail.send` and `https://www.googleapis.com/auth/gmail.metadata`.
5. Clients → Create client → **Web application**. Authorized redirect URI: `APP_URL/api/gmail/callback` (`https://leadhunter-ai.atonymutembei.workers.dev/api/gmail/callback`). For local testing also add `http://localhost:3000/api/gmail/callback`.
6. Copy the Client ID and Client secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, redeploy, then open **Settings → Connect Gmail** in the app.

While the consent screen is in **Testing** mode, Google expires the refresh token after 7 days, so you reconnect weekly. To avoid this, publish the app (Audience → Publish app). Unverified apps show a warning screen to you only; that is acceptable for a single personal account.

Gmail's sending limits apply (about 500 messages/day for consumer accounts). The app's own default limit is 20/day, adjustable in Settings. Start low to protect your sender reputation.

## 5. Telegram notifications (free, optional)

1. In Telegram, message **@BotFather**, send `/newbot`, choose a name and username. Copy the token into `TELEGRAM_BOT_TOKEN`.
2. Open a chat with your new bot and send it any message.
3. Visit `https://api.telegram.org/bot<TOKEN>/getUpdates` in your browser and copy `result[0].message.chat.id` into `TELEGRAM_CHAT_ID`.
4. Use **Settings → Send a test notification** in the app. You are notified when verification jobs finish, emails are sent, replies arrive and deals are won.

## 6. Free AI drafts (optional)

Drafts work without any key (built-in template). With a key, the app asks a free AI model to write a more natural draft from the verified facts only, and falls back to the template on any error.
- **Gemini (tried first):** aistudio.google.com → sign in with Google → **Get API key** → **Create API key**. No card needed. Store it as the secret `GEMINI_API_KEY`. Free-tier limits are small (tens to hundreds of requests per day) and Google may use free-tier prompts to improve its products; prompts contain only public business facts.
- **OpenRouter (tried second):** openrouter.ai → sign in → **Keys** → **Create Key** (leave the credit limit empty or 0). Store it as `OPENROUTER_API_KEY`. The app uses the free `openrouter/free` model (about 50 requests/day without buying credits).
- Optional overrides: `GEMINI_MODEL` (default `gemini-flash-lite-latest`) and `OPENROUTER_MODEL` (default `openrouter/free`).

Web search (Brave) is not used: it now requires a payment card. Verification works without it.

## 7. Deep research (AI models search Google for each business's website)

Runs on GitHub Actions twice a day after the website check, and when you press **🔎 Deep research** in the app.
The keys live in GitHub, not in the app: GitHub → your repository → **Settings → Secrets and variables → Actions → New repository secret**.

| Secret | Needed? | What it does |
|---|---|---|
| `GEMINI_API_KEY` | **Required** | Searches Google (Grounding with Google Search, free tier). Same key as step 6 is fine. |
| `GEMINI_API_KEYS` | Optional | More Gemini keys, comma-separated. Only keys from **different** Google projects add free searches. |
| `OPENROUTER_API_KEY` (or `OPENROUTER_API_KEYS`) | Optional | A judge: confirms whether a site found really belongs to the business. |
| `SERPER_API_KEY` | Recommended | Google results (serper.dev, free starting searches). |
| `SERPAPI_API_KEY` | Recommended | Google results (serpapi.com, small free monthly allowance). |
| `TAVILY_API_KEY` | Recommended | Web search for AI research (tavily.com, free monthly allowance). |
| `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_AI_TOKEN` | Optional | Another judge (Workers AI, free daily allowance). Token: Cloudflare dashboard → **My Profile → API Tokens → Create Token → Workers AI** template. Account ID: Workers & Pages overview, right side. |

Keep every Google project **without billing**: over the free limit a request then fails instead of costing money, and the run stops for the day.

**Let the app start research the moment you press the button (required for the buttons).** The app then shows a live progress page until every business has its final answer.
1. GitHub → your profile picture → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Repository access: **Only select repositories** → `leadhunter-ai`. Permissions: **Actions → Read and write**. Generate and copy it.
3. Cloudflare → Workers & Pages → `leadhunter-ai` → **Settings → Variables and Secrets → Add** → type **Secret**, name `GITHUB_DISPATCH_TOKEN`, paste, **Deploy**.

## Restricted cloud environments

If a sandbox restricts egress, allow the Supabase project host. Website verification fetches arbitrary business websites, so run it from the deployed app rather than a restricted sandbox.
