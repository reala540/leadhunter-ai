# LeadHunter AI

LeadHunter AI is a private workspace for researching small businesses and tracking evidence about their websites. Search OpenStreetMap by country, city and category or import records from a permitted CSV. The workspace deduplicates businesses and preserves source observations.

## Local development

Requirements are Node.js 22.12+ and npm. Run `npm ci` from the checkout, then `npm run dev`. The sign-in page displays configuration status before credentials are supplied. To activate sign-in and import, follow [API_SETUP.md](API_SETUP.md).

Run `npm run lint`, `npm run typecheck`, `npm test` `npm run build` and `npm run test:e2e`. Use `npm start` to run the built app.

## First import

Sign in and open **Discover**. For automatic discovery, select a country and category, then use the exact administrative city name in OpenStreetMap. Searches are limited to 100 returned records and one request per minute. For CSV import, choose a CSV of public business records you have permission to reuse. Supply its source license or reuse permission. Required headers are `name,country,city,category,source_url`. Optional headers are `region,address,phone,email,website,source_id`. The supported countries are US, GB (or UK), CA and AU. Use one row per business observation. The upload is limited to 256 KiB and 500 data rows. Select filters, then start discovery. Open **Leads** to inspect the results and source evidence.

A missing website field remains unknown. A third-party profile or candidate domain is an observation from the source and requires independent review. See [DATA_SOURCES.md](DATA_SOURCES.md).

## Deployment

Apply the migration and configure the administrator before deploying. On Vercel, import the GitHub repository as a Next.js project, select a supported Node runtime, and add the variables in [API_SETUP.md](API_SETUP.md) to the intended deployment environment. Use the default `npm ci` installation `npm run build` and `npm run test:e2e` commands. Keep previews isolated from production data if multiple developers can deploy. Cloudflare and external paid services are unnecessary for the CSV workflow.

## Status and remaining work

- [x] Next.js, Tailwind and Supabase auth and database code
- [x] CSV discovery, filters, duplicate accounting, lead listing and evidence
- [ ] Validate against hosted Supabase and import 50–100 real records from a permitted source
- [x] Add interactive OpenStreetMap discovery with attribution and request limits
- [ ] Verify live Overpass access and add regional extract intake
- [ ] Implement independent website availability and ownership verification, review updates and bulk review
- [ ] Add cancellable background jobs for provider workflows
- [ ] Add outreach, notifications and sales operations in their scheduled phases

See [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), and [TEST_REPORT.md](TEST_REPORT.md).
