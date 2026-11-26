"use client";

import { useRef, useState } from "react";
import { useJob, type JobKind } from "./job-runner";

// Starts a bulk action (drafting, approving, regenerating, sending). The work itself runs in the app's frame (see job-runner.tsx),
// so it keeps going on other pages and shows its progress, with Cancel, at the bottom of every page.
// With `name`, it works on the ticked boxes of that name in its form (inside it, or linked with the form attribute)
// plus ticks kept from other pages; with `ids`, on that fixed list; with neither, it repeats until nothing is left.
export function BatchRunner({ label, busyLabel, name, ids: fixedIds, job: kind, confirm: question, className = "", next, size = 5, disabled = false }: {
  disabled?: boolean;
  label: string; busyLabel: string; name?: string; job: JobKind; confirm?: string; className?: string;
  // A fixed list to work through (e.g. "Draft all"), instead of ticked boxes.
  ids?: string[];
  next?: { href: string; label: string };
  // Items per step: must match what the server action handles per call (see draftStepSize in workflow.ts).
  size?: number;
}) {
  const { busy: isBusy, start: startJob } = useJob();
  // Only a task of the same kind blocks this button: drafting and sending (for example) can run at the same time.
  const busy = isBusy(kind);
  const button = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState("");

  const start = () => {
    setStatus("");
    let ids: string[] | null = null;
    if (fixedIds) {
      ids = fixedIds;
      if (!ids.length) { setStatus("Nothing to do."); return; }
    } else if (name) {
      const form = button.current?.form;
      // Ticked boxes on this page, plus ticks kept from other pages (hidden inputs of the same name).
      ids = form ? [...new Set([...form.elements].filter((element): element is HTMLInputElement =>
        element instanceof HTMLInputElement && element.name === name && ((element.type === "checkbox" && element.checked) || element.type === "hidden"))
        .map((box) => box.value))] : [];
      if (!ids.length) { setStatus("Tick at least one first."); return; }
    }
    if (question && !window.confirm(question.replace("{n}", String(ids?.length || "all")))) return;
    if (!startJob({ kind, busyLabel, ids, size: ids ? size : 1, next })) {
      setStatus(`${busyLabel} is already running (see the bottom of the page, or your other tab). Wait for it or cancel it first.`);
      return;
    }
    // The ticked boxes now belong to this task: start a fresh selection.
    if (name) window.dispatchEvent(new Event("leadhunter:selection-done"));
  };

  return <div className="space-y-1">
    <button ref={button} type="button" className={className} disabled={busy || disabled} onClick={start}
      title={busy ? busyLabel + " is already running — see the bottom of the page" : undefined}>{label}</button>
    {status && <p role="status" className="text-sm">{status}</p>}
  </div>;
}
