# Data sources

CSV intake accepts administrator-supplied public business observations from sources that permit reuse. Declare the license or reuse permission at import and supply an original source URL per record. Source records retain the collection timestamp and supplied facts. Do not upload private contact information or records collected against the source's terms.

Matching uses normalized name and location with address, telephone, or provider-specific evidence as available. Weak matches can remain separate to avoid merging businesses with similar names. Both providers classify website links reported by the source; the verifier then checks them independently (see below). Evidence coverage counts up to four populated fields: a street address, telephone, email, and candidate website. This count describes the completeness of the canonical record. Manual review is required to establish website ownership and contact validity.

## OpenStreetMap

The public Overpass endpoint returns up to 100 named features from one exact administrative boundary, country and category per search. Requests are limited to one per administrator per minute. OpenStreetMap tags supply available contact links, public phone and email fields, and street addresses. OSM object URLs and the license are preserved in source evidence. Empty or unavailable responses can reflect mapper coverage, ambiguity or shared service load.

Map data © OpenStreetMap contributors, licensed under the Open Database License (ODbL). Include attribution and observe applicable ODbL redistribution obligations when sharing exported records. [OpenStreetMap copyright and licensing](https://www.openstreetmap.org/copyright) · [Overpass public endpoint usage](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html)

## Website and contact verification

The verifier visits only the business's listed website, domains derived from the business name, and (optionally) Brave search results. It never fetches social networks, review sites or directories, honours robots.txt, identifies itself as `LeadHunterBot/1.0`, and reads at most three pages per site. It stores the URL, method, verdict, reasoning and timestamp of every check. Contacts are labelled as listed by the source, corroborated on the business's own site, conflicting, or confirmed/rejected manually. Pages stating that the business refuses unsolicited messages are flagged and block outreach.

## Indexed regional coverage

In GitHub Actions, open **Import business dataset** and choose **additional-regions** to load
Florida, Georgia, Wales, Ontario, and New South Wales alongside Texas. You can also import one
region at a time, including England. The weekly import refreshes one region per run. The
website-check workflow rotates across active regions, so freshly imported businesses can
appear as unchecked before prospect verification catches up.

Use **Discover → Indexed search → Country → State / Province / Region** to select from
successfully imported data. Coverage reflects mapped businesses in each extract. The importer
checks a conservative staging estimate against a 400 MiB database budget before copying rows.
