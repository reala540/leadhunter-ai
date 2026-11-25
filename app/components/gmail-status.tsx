import { dualTimeText } from "../../lib/time";

// The Gmail connection at a glance: connected (and when it was last confirmed working), needs reconnecting (Google
// said so), or disconnected.
export function GmailStatus({ address, status, checkedAt, compact = false }: {
  address: string | null; status: string | null; checkedAt: string | null; compact?: boolean;
}) {
  if (!address) return <span className="badge warn" role="status">❌ Gmail disconnected</span>;
  if (status === "needs_reconnect") {
    return <span role="status"><span className="badge warn">⚠️ Gmail needs reconnecting</span>{!compact && " Google says the connection was revoked or expired."}</span>;
  }
  return <span role="status"><span className="badge good">✅ Gmail connected</span>
    {!compact && checkedAt && <span className="block text-xs">Last confirmed working: {dualTimeText(checkedAt)}</span>}</span>;
}
