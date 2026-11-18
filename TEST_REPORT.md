# Phase 1 test report

| Check | Result |
| --- | --- |
| `npm ci` | Passed during initial setup. Dependencies unchanged in this update. |
| `npm run lint` | Passed |
| `npm run typecheck` | Passed |
| `npm test` | 9 passed, 0 failed |
| `npm run build` | Passed |
| `npm run test:e2e` | 1 passed, 0 failed |
| Development startup | The sign-in page returned the expected missing-configuration message |

The test suite ran the migration in PGlite to exercise import atomicity, deduplication, provenance, request throttling, authorized fixture updates and deletion, and access control. Provider tests covered bounded queries, contact and website evidence, duplicate identity, no results, ambiguous boundaries and rate limits. The HTTP suite launched the production build against a local Supabase-shaped fixture. It exercised anonymous redirects, bad credentials, administrator sign-in, the empty leads view, invalid CSV rejection, a successful import submission and receipt, and attributed CSV export with formula escaping.

Hosted Supabase setup, authentication and database operations still need validation. The cloud egress proxy returned HTTP 403 for the Overpass connection, so no live discovery result or 50–100 record import was verified. Vercel deployment was not exercised.
