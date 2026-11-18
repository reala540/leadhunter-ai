# Architecture

Next.js App Router renders the workspace on the server. Server actions handle sign-in and bounded CSV uploads. Supabase SSR manages the session. Each private page and write checks the authenticated user against the configured administrator. The database independently restricts access by owner and requires a provisioned administrator profile for imports.

The CSV provider parses observations and normalizes identity, location, public contact fields and website evidence. PostgreSQL writes the discovery result, deduplicated canonical records and separate source observations in one transaction. Per-owner locking makes duplicate accounting consistent during concurrent imports. First-observed canonical fields remain stable while later observations remain available as evidence.

CSV imports run synchronously under file and row limits. There is no worker process. Deployment only requires the Next.js runtime and Supabase.
