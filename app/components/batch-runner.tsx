"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { BatchResult } from "../workflow";

// Runs a bulk action in small batches and shows progress. With `name`, it works on the checkboxes of that
// name in its form (inside it, or linked with the form attribute); without, it repeats until nothing is left.
export function BatchRunner({ label, busyLabel, name, ids: fixedIds, run, confirm: question, className = "", next, size = 5 }: {
  label: string; busyLabel: string; name?: string; run: (ids: string[]) => Promise<BatchResult>; confirm?: string; className?: string;
  // A fixed list to work through (e.g. "Draft all"), instead of ticked boxes.
  ids?: string[];
  next?: { href: string; label: string };
  // Items per step: must match what the server action handles per call (see draftStepSize in workflow.ts).
  size?: number;
}) {
  const router = useRouter();
  const button = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState(false);
  const [status, setStatus] = useState("");
  const [skipped, setSkipped] = useState<{ name: string; reason: string }[]>([]);

  const start = async () => {
    let ids: string[] = [];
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
    if (question && !window.confirm(question.replace("{n}", String(ids.length || "all")))) return;
    setBusy(true);
    setSkipped([]);
    let done = 0;
    const notes: { name: string; reason: string }[] = [];
    try {
      if (name || fixedIds) {
        for (let index = 0; index < ids.length; index += size) {
          setStatus(`${busyLabel} ${Math.min(index + size, ids.length)} of ${ids.length}…`);
          const result = await run(ids.slice(index, index + size));
          done += result.done;
          notes.push(...result.skipped);
        }
      } else {
        let idle = 0;
        for (let round = 0; round < 400; round++) {
          const result = await run([]);
          done += result.done;
          notes.push(...result.skipped);
          const progress = `${busyLabel} ${done} done${result.remaining ? `, ${result.remaining} left` : ""}`;
          setStatus(progress + "…");
          if (result.stop) { notes.push({ name: "Stopped", reason: result.stop }); break; }
          if (!result.remaining) break;
          // Steps that send nothing (and are not told to wait) mean nothing else can go out now.
          idle = result.done || result.waitSeconds ? 0 : idle + 1;
          if (idle >= 2) break;
          // Paced work: wait between steps, with a countdown (keep this page open).
          for (let left = result.waitSeconds ?? 0; left > 0; left--) {
            setStatus(`${progress}. ${result.note ? result.note + " " : ""}Next in ${left}s — keep this page open.`);
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
      }
      setStatus(`Finished: ${done} done${notes.length ? `, ${notes.length} skipped` : ""}.`);
      // The ticked selection has been used: start a fresh one.
      if (name) window.dispatchEvent(new Event("leadhunter:selection-done"));
      setFinished(done > 0);
    } catch {
      setStatus(`Stopped after ${done}: something went wrong. Refresh and try again.`);
    }
    setSkipped(notes);
    setBusy(false);
    router.refresh();
  };

  return <div className="space-y-1">
    <button ref={button} type="button" className={className} disabled={busy} onClick={start}>{busy ? busyLabel + "…" : label}</button>
    {status && <p role="status" className="text-sm">{status}</p>}
    {finished && next && <a className="button small" href={next.href}>{next.label}</a>}
    {skipped.length > 0 && <details className="text-sm"><summary className="cursor-pointer">Skipped ({skipped.length})</summary>
      <ul className="list-disc pl-5">{skipped.map((item, index) => <li key={index}>{item.name}: {item.reason}</li>)}</ul></details>}
  </div>;
}
