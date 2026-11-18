"use client";

import { useFormStatus } from "react-dom";
export function Submit({ label = "Start discovery", pendingLabel = "Working…" }: { label?: string; pendingLabel?: string }) {
  const { pending } = useFormStatus();
  return <button disabled={pending} className="disabled:opacity-60">{pending ? pendingLabel : label}</button>;
}
