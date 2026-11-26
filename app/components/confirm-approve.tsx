"use client";

import { useState } from "react";
import { BatchRunner } from "./batch-runner";

// Some countries allow these emails only when something the app cannot check is true (UK: the business is a limited
// company; Canada/Australia: the business publishes the address with no "no marketing" note). One tick confirms it for
// every draft; the button works only once it is ticked. Every other check still runs on each draft.
export function ConfirmApprove({ ids, uk, published }: { ids: string[]; uk: number; published: number }) {
  const [confirmed, setConfirmed] = useState(false);
  return <div className="space-y-2 rounded border border-slate-200 p-3 dark:border-slate-800">
    <label className="flex-row items-start gap-2 text-sm">
      <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="mt-1 h-5 w-5" />
      <span>For every draft that asks for it, I confirm:
        {uk > 0 && <> <strong>UK ({uk})</strong>: each business is a limited company (Ltd, PLC or LLP), not a sole trader or partnership.</>}
        {published > 0 && <> <strong>Canada/Australia ({published})</strong>: each address is conspicuously published by the business, no statement refuses
          unsolicited messages, and my offer is relevant to the business.</>}
      </span>
    </label>
    <BatchRunner label={`✓ Confirm & approve all ${ids.length} draft${ids.length === 1 ? "" : "s"}`} busyLabel="Approving (confirmed)"
      ids={ids} job="approve_confirmed" size={4} disabled={!confirmed} />
  </div>;
}
