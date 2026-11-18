"use client";

import { useFormStatus } from "react-dom";
export function Submit() {
  const { pending } = useFormStatus();
  return <button disabled={pending} className="disabled:opacity-60">{pending ? "Importing…" : "Start discovery"}</button>;
}
