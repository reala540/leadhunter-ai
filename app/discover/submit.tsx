"use client";

import { useFormStatus } from "react-dom";
export function Submit({ label = "Start discovery" }: { label?: string }) {
  const { pending } = useFormStatus();
  return <button disabled={pending} className="disabled:opacity-60">{pending ? "Importing…" : label}</button>;
}
