# Security

Supabase validates the session and server-side checks restrict the workspace to the configured administrator UUID. The migration enables RLS, denies anonymous access and restricts writes to a transactional RPC limited to provisioned profiles. Keep public sign-ups disabled. The authenticated session uses HttpOnly cookies.

Treat CSV input as untrusted. Files and individual fields are bounded, text is rendered with React escaping, and exports escape spreadsheet formulas. Website and source URLs are rendered as HTTP(S) links after syntax checks. The server never requests uploaded URLs, so the CSV flow cannot use them to make server-side network requests.

Keep credentials out of Git, logs and uploaded CSV files. Configure only the publishable Supabase key in public variables. Outreach is deferred. Public contact information alone does not establish permission to contact someone.
