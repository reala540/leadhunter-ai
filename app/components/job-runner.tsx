"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { approveBatch, draftBatch, regenerateBatch, sendBatch, type BatchResult } from "../workflow";

// Bulk jobs (drafting, approving, regenerating, sending) run here, in the app's frame, which stays loaded while you move between
// pages: a job keeps going when you open another page, shows its progress at the bottom of every page and can be
// cancelled. Its progress is also kept in the browser tab, so a reload carries on where it was. Closing the tab
// stops it (what is already done stays done).

export type JobKind = "draft" | "approve" | "regenerate" | "send";
const actions: Record<JobKind, (ids: string[]) => Promise<BatchResult>> = { draft: draftBatch, approve: approveBatch, regenerate: regenerateBatch, send: sendBatch };

type Skip = { name: string; reason: string };
export type JobSpec = {
  kind: JobKind; busyLabel: string;
  // A fixed list worked through `size` at a time; null repeats the action until nothing is left (sending).
  ids: string[] | null; size: number;
  next?: { href: string; label: string };
};
type Job = JobSpec & {
  state: "running" | "cancelling" | "finished" | "cancelled" | "failed";
  position: number; done: number; skipped: Skip[]; remaining?: number; waitUntil?: number; note?: string; idle: number; rounds: number;
};

const KEY = "leadhunter:job";
const load = (): Job | null => { try { return JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Job | null; } catch { return null; } };
const save = (job: Job | null) => {
  try { if (job) sessionStorage.setItem(KEY, JSON.stringify(job)); else sessionStorage.removeItem(KEY); } catch { /* private mode */ }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const active = (job: Job | null) => job?.state === "running" || job?.state === "cancelling";

const JobContext = createContext<{ job: Job | null; start: (spec: JobSpec) => boolean }>({ job: null, start: () => false });
export const useJob = () => useContext(JobContext);

export function JobProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [job, setJob] = useState<Job | null>(null);
  const [now, setNow] = useState(0);
  const current = useRef<Job | null>(null);
  const driving = useRef(false);
  // While the page reloads or closes, the step in flight is cut off: that is not a failure, and the saved job
  // (still "running") carries on after a reload. A step cut off this way may run once more; drafting, approving
  // and sending all skip what is already done.
  const leaving = useRef(false);
  useEffect(() => {
    const onLeave = () => { leaving.current = true; };
    window.addEventListener("pagehide", onLeave);
    window.addEventListener("beforeunload", onLeave);
    return () => { window.removeEventListener("pagehide", onLeave); window.removeEventListener("beforeunload", onLeave); };
  }, []);

  const update = useCallback((next: Job | null) => { current.current = next; save(next); setJob(next); }, []);

  const drive = useCallback(async () => {
    if (driving.current) return;
    driving.current = true;
    try {
      while (current.current && current.current.state === "running") {
        const job = current.current;
        // Paced work (sending): wait for the gap between steps, still listening for Cancel.
        while (job.waitUntil && Date.now() < job.waitUntil) {
          await sleep(500);
          if (current.current?.state !== "running") break;
        }
        if (current.current?.state !== "running") break;
        const step = job.ids ? job.ids.slice(job.position, job.position + job.size) : [];
        if (job.ids && !step.length) { update({ ...job, state: "finished", waitUntil: undefined }); break; }
        let result: BatchResult;
        try {
          result = await actions[job.kind](step);
        } catch (error) {
          if (leaving.current) return;
          console.error("Bulk task step failed", error);
          update({ ...(current.current ?? job), state: "failed", waitUntil: undefined });
          break;
        }
        const latest = current.current ?? job;  // Cancel may have been pressed while this step was running
        const next: Job = { ...latest, position: job.position + step.length, done: job.done + result.done, skipped: [...job.skipped, ...result.skipped],
          remaining: result.remaining, note: result.note, rounds: job.rounds + 1, waitUntil: undefined };
        if (latest.state === "cancelling") next.state = "cancelled";
        else if (job.ids) { if (next.position >= job.ids.length) next.state = "finished"; }
        else {
          if (result.stop) { next.skipped.push({ name: "Stopped", reason: result.stop }); next.state = "finished"; }
          else if (!result.remaining || next.rounds >= 400) next.state = "finished";
          else {
            // Steps that do nothing (and are not told to wait) mean nothing else can be done now.
            next.idle = result.done || result.waitSeconds ? 0 : job.idle + 1;
            if (next.idle >= 2) next.state = "finished";
            else if (result.waitSeconds) next.waitUntil = Date.now() + result.waitSeconds * 1000;
          }
        }
        update(next);
        router.refresh();
      }
      // Cancelled while waiting between steps.
      if (current.current?.state === "cancelling") update({ ...current.current, state: "cancelled", waitUntil: undefined });
    } finally {
      driving.current = false;
      router.refresh();
    }
  }, [router, update]);

  // Pick up a job that was running before a reload.
  useEffect(() => {
    const timer = setTimeout(() => {
      const saved = load();
      if (!saved) return;
      if (saved.state === "cancelling") saved.state = "cancelled";
      current.current = saved;
      setJob(saved);
      if (saved.state === "running") void drive();
    }, 0);
    return () => clearTimeout(timer);
  }, [drive]);

  // A one-second clock for the countdown while a job waits between steps.
  useEffect(() => {
    if (!job?.waitUntil) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [job?.waitUntil]);

  const start = useCallback((spec: JobSpec) => {
    if (active(current.current)) return false;
    update({ ...spec, state: "running", position: 0, done: 0, skipped: [], idle: 0, rounds: 0 });
    void drive();
    return true;
  }, [drive, update]);

  const cancel = () => {
    const job = current.current;
    if (!job || !active(job)) return;
    // A step already sent to the server finishes; nothing after it starts.
    update({ ...job, state: "cancelling", waitUntil: undefined });
  };

  return <JobContext.Provider value={{ job, start }}>
    {children}
    {/* Room at the bottom so the panel never hides the end of a list. */}
    {job && <div aria-hidden className="h-48" />}
    {job && <JobPanel job={job} now={now} onCancel={cancel} onClose={() => update(null)} />}
  </JobContext.Provider>;
}

function JobPanel({ job, now, onCancel, onClose }: { job: Job; now: number; onCancel: () => void; onClose: () => void }) {
  const total = job.ids ? job.ids.length : job.done + (job.remaining ?? 0);
  const progress = job.ids ? job.position : job.done;
  const wait = job.waitUntil && now ? Math.min(60, Math.max(0, Math.ceil((job.waitUntil - now) / 1000))) : 0;
  const running = active(job);
  const heading = job.state === "running" ? `⏳ ${job.busyLabel}…` : job.state === "cancelling" ? "⏳ Stopping…"
    : job.state === "finished" ? "✅ Finished" : job.state === "cancelled" ? "⏹ Cancelled" : "⚠️ Stopped: something went wrong";
  const counts = job.ids ? `${Math.min(job.position, total)} of ${total} handled · ${job.done} done`
    : `${job.done} done${job.remaining ? ` · ${job.remaining} left` : ""}`;
  return <aside aria-live="polite" aria-label="Running task"
    className="fixed bottom-4 right-4 z-50 w-[min(24rem,calc(100vw-2rem))] space-y-2 rounded-xl border border-emerald-300 bg-white p-4 text-sm shadow-lg dark:border-emerald-800 dark:bg-slate-900">
    <div className="flex items-start justify-between gap-2">
      <strong>{heading}</strong>
      {running ? <button type="button" className="small secondary" disabled={job.state === "cancelling"}
        onClick={() => { if (window.confirm(`Cancel ${job.busyLabel.toLowerCase()}? What is already done stays done.`)) onCancel(); }}>Cancel</button>
        : <button type="button" className="small secondary" onClick={onClose} aria-label="Close">Close</button>}
    </div>
    <p>{counts}{job.skipped.length ? ` · ${job.skipped.length} skipped` : ""}</p>
    {total > 0 && <progress className="h-2 w-full accent-emerald-600" max={total} value={Math.min(progress, total)}>{progress} of {total}</progress>}
    {running && <p className="text-xs">{wait ? `${job.note ? job.note + " " : ""}Next in ${wait}s. ` : ""}
      {job.state === "cancelling" ? "Finishing the current step, then stopping." : "You can open other pages; keep this tab open."}</p>}
    {job.state === "failed" && <p className="text-xs">Everything done so far is kept. Refresh the page and start again for the rest.</p>}
    {job.state === "finished" && job.done > 0 && job.next && <a className="button small" href={job.next.href}>{job.next.label}</a>}
    {job.skipped.length > 0 && <details><summary className="cursor-pointer">Skipped ({job.skipped.length})</summary>
      <ul className="max-h-40 list-disc overflow-y-auto pl-5">{job.skipped.map((item, index) => <li key={index}>{item.name}: {item.reason}</li>)}</ul></details>}
  </aside>;
}
