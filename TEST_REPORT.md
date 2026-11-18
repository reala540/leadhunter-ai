# Test report — 2026-11-18

## Automated checks (this branch)

| Check | Result |
| --- | --- |
| `npm run lint` | Passed |
| `npm run typecheck` | Passed |
| `npm test` | 34 passed, 0 failed |
| `npm run build` | Passed (17 routes) |
| `npm run test:e2e` | 1 passed, 0 failed |

**Unit and database tests** cover: CSV and OpenStreetMap normalization; IP-range blocking (private, loopback, link-local, CGNAT, IPv4-mapped, NAT64, documentation), unsafe URLs, robots.txt rules; HTML extraction of titles, emails, telephones and contact links; ownership verdicts (owned, parked, unrelated, ambiguous); domain guessing; end-to-end verification through domain guess, web search, social-only, unreachable and no-website paths with contact corroboration; country eligibility rules; AES-GCM token encryption and tamper detection; MIME header-injection resistance and unsubscribe headers; template drafts; free AI providers tried in order (Gemini, then OpenRouter) with template fallback. The workflow migration was run in PGlite to verify audited review changes, draft-only inserts, blocked status jumps, immutable approved and sent messages, suppression, do-not-contact and daily-limit enforcement, reply recording, anonymous unsubscribe by token, deal auditing, and complete isolation from a second user.

**HTTP end-to-end test** (production build against a Supabase-shaped fixture): all private routes, including `/jobs`, `/outreach`, `/pipeline`, `/settings` and `/api/gmail/connect`, redirect anonymous users to `/login`; the public unsubscribe page renders and rejects invalid tokens; sign-in, dashboard, leads, CSV import and attributed export work.

## Live Supabase project `leadhunter-ai`

| Check | Result |
| --- | --- |
| Migrations 001–003 present | Verified (003 applied 2026-11-18) |
| Administrator user and profile | Verified (`profiles` row added 2026-11-18) |
| Admin recognised by RLS helpers (`is_admin`, Overpass cooldown RPC) | Verified with a simulated admin JWT, rolled back |
| Import → qualify → draft → approve; unapproved and suppressed sends refused | Verified in a rolled-back transaction; the message never left `approved` |
| Security advisor | Remaining findings are intentional: SECURITY DEFINER RPCs check the admin profile; `unsubscribe` is public by design and token-gated |

## Production (Cloudflare Workers, https://leadhunter-ai.atonymutembei.workers.dev)

| Check | Result |
| --- | --- |
| Build and deploy from `main` with OpenNext | Passed (build dc9071f9) |
| Administrator sign-in on the deployed app | Passed (last sign-in 2026-11-18 12:30 UTC) |
| OpenStreetMap search, Gmail connect, Telegram | Failed on the first deploy: Workers rejects `redirect: "error"`. Fixed in aa0f42d; awaiting redeploy |

## Stored discovery (Stage 1)

| Check | Result | Kind |
| --- | --- | --- |
| Dataset migration applied to the live Supabase project | Done 2026-11-18 | Live |
| Atomic refresh: empty and truncated loads refused, previous data kept | Passed (PGlite and PostgreSQL 16) | Fixture |
| Importer on a synthetic extract: state/county/city assignment, same-named cities kept distinct, out-of-state rows dropped | Passed | Fixture |
| Importer load, reload and refused truncated refresh against PostgreSQL | Passed locally and in GitHub CI | Fixture |
| Location filters: Any Country / State / City, resets, duplicate city labels, coverage messages, shared lead filters | Passed | Unit |
| Texas dry run on the real Geofabrik extract (GitHub Actions, run 44340603864) | Passed: 728 MB extract dated 2026-11-17; 52,805 businesses; 31,362 no website listed, 704 third-party profile only, 20,739 candidate website; 47,329 matched to a city; 80 outside Texas dropped | Live data, no database write |
| Real Texas load into Supabase (GitHub Actions run 44388167093) | Passed: 52,805 businesses active, 851 cities, 34 MB of the 500 MB free tier, data as of 2026-11-17 | Live |
| Indexed search as the administrator (row-level security): Austin + beauty salon + no website listed | 74 real businesses | Live |
| Save those 74 into leads, then save again | 74 imported, then 0 imported / 74 duplicates; 148 source observations kept; rolled back afterwards | Live, rolled back |
| Indexed search with Overpass unavailable | Works: stored search makes no Overpass request | Live |

## Not yet verified

- Hosted sign-in in a browser (requires the administrator password and a deployed URL).
- A real OpenStreetMap search and real website verification: this development sandbox can reach Supabase, but connections to `overpass-api.de` are reset and arbitrary business websites are blocked by its egress policy. Run both from the deployed app.
- The 50–100 real lead milestone, Gmail OAuth, Telegram and Brave with real credentials.
