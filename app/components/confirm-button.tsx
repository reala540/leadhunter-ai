"use client";

import type { ReactNode } from "react";

// A submit button that asks "Are you sure?" first (for clearing and deleting).
export function ConfirmButton({ question, children, className = "danger", name, value, formAction }: {
  question: string; children: ReactNode; className?: string; name?: string; value?: string; formAction?: (form: FormData) => void | Promise<void>;
}) {
  return <button className={className} name={name} value={value} formAction={formAction}
    onClick={(event) => { if (!window.confirm(question)) event.preventDefault(); }}>{children}</button>;
}
