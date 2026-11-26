"use client";

import { useState } from "react";
import { BatchRunner } from "./batch-runner";

// Canada and Australia allow these emails only to an address the business itself publishes, with no "no marketing"
// note. One tick confirms that for all of them; the button works only once it is ticked.
export function PublishedApprove({ ids }: { ids: string[] }) {
  const [confirmed, setConfirmed] = useState(false);
  return <div className="space-y-2 rounded border border-slate-200 p-3 dark:border-slate-800">
    <label className="flex-row items-start gap-2 text-sm">
      <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="mt-1 h-5 w-5" />
      <span>For all {ids.length} Canada/Australia draft{ids.length === 1 ? "" : "s"}: I confirm each address is conspicuously published by the business,
        no statement refuses unsolicited messages, and my offer is relevant to the business.</span>
    </label>
    <BatchRunner label={`✓ Confirm & approve all ${ids.length} Canada/Australia draft${ids.length === 1 ? "" : "s"}`} busyLabel="Approving Canada/Australia"
      ids={ids} job="approve_published" size={4} disabled={!confirmed} />
  </div>;
}
