# Data sources

CSV intake accepts administrator-supplied public business observations from sources that permit reuse. Declare the license or reuse permission at import and supply an original source URL per record. Source records retain the collection timestamp and supplied facts. Do not upload private contact information or records collected against the source's terms.

Matching uses normalized name and location with address, telephone, or provider-specific evidence as available. Weak matches can remain separate to avoid merging businesses with similar names. Both providers classify website links reported by the source. Evidence coverage counts up to four populated fields: a street address, telephone, email, and candidate website. This count describes the completeness of the canonical record. Manual review is required to establish website ownership and contact validity.

## OpenStreetMap

The public Overpass endpoint returns up to 100 named features from one exact administrative boundary, country and category per search. Requests are limited to one per administrator per minute. OpenStreetMap tags supply available contact links, public phone and email fields, and street addresses. OSM object URLs and the license are preserved in source evidence. Empty or unavailable responses can reflect mapper coverage, ambiguity or shared service load.

Map data © OpenStreetMap contributors, licensed under the Open Database License (ODbL). Include attribution and observe applicable ODbL redistribution obligations when sharing exported records. [OpenStreetMap copyright and licensing](https://www.openstreetmap.org/copyright) · [Overpass public endpoint usage](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html)
