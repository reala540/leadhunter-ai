# Security

- **Access.** Single administrator. Server checks compare the session user to `LEADHUNTER_ADMIN_ID`; RLS restricts every table to the owner and requires a provisioned profile for writes. Keep public sign-ups disabled. Sessions use HttpOnly cookies.
- **Database-enforced outreach rules.** Messages can only be created as drafts, cannot be edited after approval, and can only be marked sending/sent by the send RPCs, which refuse unapproved, suppressed, poor-fit/do-not-contact and over-limit sends. Audit events are written only by triggers.
- **Untrusted web content.** The verifier never fetches social or directory platforms, resolves every host and refuses private, loopback, link-local, CGNAT, multicast and reserved IPv4/IPv6 ranges (including IPv4-mapped and NAT64) at connect time, re-validates every redirect, allows only ports 80/443, honours robots.txt, and caps time and size. Fetched HTML is parsed as text and never rendered.
- **Secrets.** Only the publishable Supabase key is public. The Gmail refresh token is encrypted with AES-256-GCM using `LEADHUNTER_SECRET`. OAuth uses a state cookie compared in constant time. Logs record only event names and codes.
- **Email safety.** Header values are stripped of CR/LF and encoded. Every email carries sender identity, postal address and an unsubscribe link plus `List-Unsubscribe` headers. Bounces are suppressed automatically.
- **Input.** CSV and form input are bounded and validated; output is React-escaped; CSV exports escape formulas.
- Eligibility rules are conservative safeguards, not legal advice.
