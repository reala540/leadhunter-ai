"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { keepSession } from "./session-keeper";
import { approveBatch, approveConfirmedBatch, draftBatch, regenerateBatch, replyBatch, saveBatch, sendBatch, type BatchResult } from "../workflow";

// Bulk jobs (drafting, approving, regenerating, sending) run here, in the app's frame, which stays loaded while you
// move between pages: a job keeps going when you open another page, shows its progress at the bottom of every page and
// can be cancelled. Its progress is also kept in the browser tab, so a reload carries on where it was. Closing the tab
// stops it (what is already done stays done).
// Different kinds run at the same time (for example drafting while sending), each with its own panel and Cancel; two
// jobs of the same kind never do (two drafting runs could draft the same lead twice).
// Other tabs of the app show the same panels (with a working Cancel): the tab doing the work shares its progress
// through the browser's storage for this site, every 3 seconds while it works.

export type JobKind = "save" | "draft" | "approve" | "approve_confirmed" | "regenerate" | "send" | "replies";
const kinds: JobKind[] = ["save", "draft", "approve", "approve_confirmed", "regenerate", "send", "replies"];
const actions: Record<JobKind, (ids: string[]) => Promise<BatchResult>> = {
  save: saveBatch, draft: draftBatch, approve: approveBatch, approve_confirmed: approveConfirmedBatch, regenerate: regenerateBatch, send: sendBatch, replies: replyBatch,
};

type Skip = { name: string; reason: string };
export type JobSpec = {
  kind: JobKind; busyLabel: string;
  // A fixed list worked through `size` at a time; null repeats the action until nothing is left (sending).
  ids: string[] | null; size: number;
  next?: { href: string; label: string };
};
type Job = JobSpec & {
  state: "running" | "cancelling" | "finished" | "cancelled" | "failed";
  position: number; done: number; skipped: Skip[]; found?: Skip[]; remaining?: number; waitUntil?: number; note?: string; idle: number; rounds: number;
};
type Jobs = Partial<Record<JobKind, Job>>;

// This tab's jobs, one key per kind (kept across reloads of the tab).
const jobKey = (kind: JobKind) => "leadhunter:job:" + kind;
const OLD_KEY = "leadhunter:job";  // before several jobs could run at once
const load = (kind: JobKind): Job | null => { try { return JSON.parse(sessionStorage.getItem(jobKey(kind)) ?? "null") as Job | null; } catch { return null; } };
const save = (kind: JobKind, job: Job | null) => {
  try { if (job) sessionStorage.setItem(jobKey(kind), JSON.stringify(job)); else sessionStorage.removeItem(jobKey(kind)); } catch { /* private mode */ }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const active = (job: Job | null | undefined) => job?.state === "running" || job?.state === "cancelling";

// Shared between tabs, per kind: which tab is working on the job, when it last said so, and the job's progress.
const liveKey = (kind: JobKind) => "leadhunter:job-live:" + kind;
const cancelKey = (kind: JobKind) => "leadhunter:job-cancel:" + kind;
type Live = { owner: string; at: number; job: Job | null };
const FRESH_MS = 12_000;  // a working tab writes at least every 3 seconds; silent for longer means it was closed
const readLive = (kind: JobKind): Live | null => { try { return JSON.parse(localStorage.getItem(liveKey(kind)) ?? "null") as Live | null; } catch { return null; } };
const writeLive = (kind: JobKind, live: Live | null) => {
  try { if (live) localStorage.setItem(liveKey(kind), JSON.stringify(live)); else localStorage.removeItem(liveKey(kind)); } catch { /* storage blocked */ }
};
const isFresh = (live: Live | null | undefined) => Boolean(live && Date.now() - live.at < FRESH_MS);
// Asks the tab working on a job to cancel it (it hears this through the browser's storage event).
const requestCancel = (kind: JobKind, owner: string) => {
  try { localStorage.setItem(cancelKey(kind), JSON.stringify({ owner, at: Date.now() })); } catch { /* storage blocked */ }
};
const kindOf = (key: string | null, prefix: string) => key?.startsWith(prefix) ? kinds.find((kind) => key === prefix + kind) : undefined;

const JobContext = createContext<{ busy: (kind: JobKind) => boolean; start: (spec: JobSpec) => boolean }>({ busy: () => false, start: () => false });
export const useJob = () => useContext(JobContext);

export function JobProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [jobs, setJobs] = useState<Jobs>({});
  // Jobs other tabs are working on (shown here, with Cancel).
  const [remote, setRemote] = useState<Partial<Record<JobKind, Live>>>({});
  const [now, setNow] = useState(0);
  const current = useRef<Jobs>({});
  const driving = useRef(new Set<JobKind>());
  const tabId = useRef("");
  const seenProgress = useRef<Partial<Record<JobKind, string>>>({});
  // While the page reloads or closes, the step in flight is cut off: that is not a failure, and the saved job
  // (still "running") carries on after a reload. A step cut off this way may run once more; drafting, approving,
  // regenerating and sending all skip what is already done.
  const leaving = useRef(false);
  useEffect(() => {
    const onLeave = () => {
      leaving.current = true;
      // Let a reload of this tab take its jobs straight back (another tab is not left waiting for them).
      for (const kind of kinds) {
        const live = readLive(kind);
        if (live && live.owner === tabId.current) writeLive(kind, { ...live, at: 0 });
      }
    };
    window.addEventListener("pagehide", onLeave);
    window.addEventListener("beforeunload", onLeave);
    return () => { window.removeEventListener("pagehide", onLeave); window.removeEventListener("beforeunload", onLeave); };
  }, []);

  const share = useCallback((kind: JobKind, next: Job | null) => {
    if (!tabId.current) return;
    if (next) writeLive(kind, { owner: tabId.current, at: Date.now(), job: next });
    else if (readLive(kind)?.owner === tabId.current) writeLive(kind, null);
  }, []);
  const update = useCallback((kind: JobKind, next: Job | null) => {
    const all = { ...current.current };
    if (next) all[kind] = next; else delete all[kind];
    current.current = all;
    save(kind, next);
    setJobs(all);
    share(kind, next);
  }, [share]);

  const drive = useCallback(async (kind: JobKind) => {
    if (driving.current.has(kind)) return;
    driving.current.add(kind);
    const mine = () => current.current[kind];
    try {
      while (mine()?.state === "running") {
        const job = mine()!;
        // Paced work (sending): wait for the gap between steps, still listening for Cancel.
        while (job.waitUntil && Date.now() < job.waitUntil) {
          await sleep(500);
          if (mine()?.state !== "running") break;
        }
        if (mine()?.state !== "running") break;
        const step = job.ids ? job.ids.slice(job.position, job.position + job.size) : [];
        if (job.ids && !step.length) { update(kind, { ...job, state: "finished", waitUntil: undefined }); break; }
        let result: BatchResult;
        try {
          await keepSession();
          result = await actions[kind](step);
        } catch (error) {
          if (leaving.current) return;
          console.error("Bulk task step failed", error);
          update(kind, { ...(mine() ?? job), state: "failed", waitUntil: undefined });
          break;
        }
        if (!result) {
          // The server sent the page elsewhere instead of answering (for example "reconnect Gmail"): stop cleanly.
          update(kind, { ...(mine() ?? job), state: "failed", waitUntil: undefined });
          break;
        }
        const latest = mine() ?? job;  // Cancel may have been pressed while this step was running
        const next: Job = { ...latest, position: job.position + step.length, done: job.done + result.done, skipped: [...job.skipped, ...result.skipped],
          found: [...(job.found ?? []), ...(result.found ?? [])],
          remaining: result.remaining, note: result.note, rounds: job.rounds + 1, waitUntil: undefined };
        if (latest.state === "cancelling") next.state = "cancelled";
        else if (job.ids) {
          if (result.stop) { next.skipped.push({ name: "Stopped", reason: result.stop }); next.state = "finished"; }
          else if (next.position >= job.ids.length) next.state = "finished";
        }
        else {
          if (result.stop) { next.skipped.push({ name: "Stopped", reason: result.stop }); next.state = "finished"; }
          else if (!result.remaining || next.rounds >= 2000) next.state = "finished";
          else {
            // Steps that do nothing (and are not told to wait) mean nothing else can be done now.
            next.idle = result.done || result.waitSeconds ? 0 : job.idle + 1;
            if (next.idle >= 2) next.state = "finished";
            else if (result.waitSeconds) next.waitUntil = Date.now() + result.waitSeconds * 1000;
          }
        }
        update(kind, next);
        router.refresh();
      }
      // Cancelled while waiting between steps.
      const left = mine();
      if (left?.state === "cancelling") update(kind, { ...left, state: "cancelled", waitUntil: undefined });
    } finally {
      driving.current.delete(kind);
      router.refresh();
    }
  }, [router, update]);

  // Pick up jobs that were running before a reload.
  useEffect(() => {
    const timer = setTimeout(() => {
      tabId.current = Math.random().toString(36).slice(2) + Date.now().toString(36);
      // A job saved before several jobs could run at once moves to its own kind's place.
      try {
        const old = JSON.parse(sessionStorage.getItem(OLD_KEY) ?? "null") as Job | null;
        if (old?.kind && !sessionStorage.getItem(jobKey(old.kind))) sessionStorage.setItem(jobKey(old.kind), JSON.stringify(old));
        sessionStorage.removeItem(OLD_KEY);
      } catch { /* private mode */ }
      const others: Partial<Record<JobKind, Live>> = {};
      for (const kind of kinds) {
        const live = readLive(kind);
        const saved = load(kind);
        // A copy of a tab (duplicated) must not run the same job twice: another tab is already working on it.
        if (saved && active(saved) && isFresh(live) && live!.owner !== tabId.current) { save(kind, null); others[kind] = live!; continue; }
        if (!saved) { if (isFresh(live) && live?.job) others[kind] = live; continue; }
        if (saved.state === "cancelling") saved.state = "cancelled";
        current.current = { ...current.current, [kind]: saved };
        share(kind, saved);
        if (saved.state === "running") void drive(kind);
      }
      setJobs({ ...current.current });
      setRemote(others);
    }, 0);
    return () => clearTimeout(timer);
  }, [drive, share]);

  // Hear about other tabs' jobs, and Cancel pressed in another tab for a job this tab is working on.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const liveKind = kindOf(event.key, "leadhunter:job-live:");
      if (liveKind) {
        const live = readLive(liveKind);
        const theirs = live && live.owner !== tabId.current && live.job ? live : null;
        setRemote((shown) => {
          const next = { ...shown };
          if (theirs) next[liveKind] = theirs; else delete next[liveKind];
          return next;
        });
        // Refresh this tab's page only when the work moved on (not on every "still working" signal).
        const progress = theirs?.job ? `${theirs.job.state}:${theirs.job.position}:${theirs.job.done}` : "";
        if (progress && progress !== seenProgress.current[liveKind]) { seenProgress.current[liveKind] = progress; void keepSession().then(() => router.refresh()); }
        return;
      }
      const cancelKind = kindOf(event.key, "leadhunter:job-cancel:");
      if (cancelKind) {
        const request = (() => { try { return JSON.parse(event.newValue ?? "null") as { owner?: string } | null; } catch { return null; } })();
        const mine = current.current[cancelKind];
        if (request?.owner === tabId.current && mine && active(mine)) update(cancelKind, { ...mine, state: "cancelling", waitUntil: undefined });
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [router, update]);

  // While this tab works, tell the other tabs every 3 seconds that it is still at it; elsewhere, notice when the
  // tab doing a job has gone quiet (closed).
  useEffect(() => {
    const timer = setInterval(() => {
      for (const kind of kinds) { const mine = current.current[kind]; if (mine && active(mine)) share(kind, mine); }
      setRemote((shown) => {
        let changed = false;
        const next = { ...shown };
        for (const kind of kinds) {
          const live = next[kind];
          if (live && live.at !== 0 && active(live.job) && !isFresh(readLive(kind))) { next[kind] = { ...live, at: 0 }; changed = true; }
        }
        return changed ? next : shown;
      });
    }, 3000);
    return () => clearInterval(timer);
  }, [share]);

  // A one-second clock for the countdown while a job waits between steps.
  const waiting = kinds.some((kind) => jobs[kind]?.waitUntil || remote[kind]?.job?.waitUntil);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  const start = useCallback((spec: JobSpec) => {
    if (active(current.current[spec.kind])) return false;
    const live = readLive(spec.kind);
    if (live && live.owner !== tabId.current && isFresh(live) && active(live.job)) return false;  // the same kind is running in another tab
    update(spec.kind, { ...spec, state: "running", position: 0, done: 0, skipped: [], idle: 0, rounds: 0 });
    void drive(spec.kind);
    return true;
  }, [drive, update]);

  const cancel = (kind: JobKind) => {
    const job = current.current[kind];
    if (!job || !active(job)) return;
    // A step already sent to the server finishes; nothing after it starts.
    update(kind, { ...job, state: "cancelling", waitUntil: undefined });
  };
  const cancelRemote = (kind: JobKind) => {
    const live = remote[kind];
    if (!live) return;
    requestCancel(kind, live.owner);
  };
  const closeRemote = (kind: JobKind) => setRemote((shown) => { const next = { ...shown }; delete next[kind]; return next; });

  const busy = useCallback((kind: JobKind) => active(jobs[kind]) || (Boolean(remote[kind]?.job) && active(remote[kind]?.job) && remote[kind]!.at !== 0),
    [jobs, remote]);

  // This tab's own jobs, then jobs other tabs are working on (kinds this tab is not running itself).
  const panels = kinds.flatMap((kind) => {
    const own = jobs[kind];
    if (own) return [<JobPanel key={kind} job={own} now={now} onCancel={() => cancel(kind)} onClose={() => update(kind, null)} />];
    const live = remote[kind];
    if (!live?.job) return [];
    const gone = active(live.job) && live.at === 0;
    return [<JobPanel key={kind} job={gone ? { ...live.job, state: "failed" } : live.job} now={now} elsewhere gone={gone}
      onCancel={() => cancelRemote(kind)} onClose={() => closeRemote(kind)} />];
  });

  return <JobContext.Provider value={{ busy, start }}>
    {children}
    {/* Room at the bottom so the panels never hide the end of a list. */}
    {panels.length > 0 && <div aria-hidden style={{ height: `${Math.min(panels.length, 3) * 11 + 1}rem` }} />}
    {panels.length > 0 && <div className="fixed bottom-4 right-4 z-50 flex max-h-[calc(100vh-2rem)] w-[min(24rem,calc(100vw-2rem))] flex-col gap-2 overflow-y-auto">
      {panels}
    </div>}
  </JobContext.Provider>;
}

function JobPanel({ job, now, onCancel, onClose, elsewhere = false, gone = false }: { job: Job; now: number; onCancel: () => void; onClose: () => void;
  // Shown in a tab other than the one doing the work.
  elsewhere?: boolean; gone?: boolean }) {
  const total = job.ids ? job.ids.length : job.done + (job.remaining ?? 0);
  const progress = job.ids ? job.position : job.done;
  const wait = job.waitUntil && now ? Math.min(90, Math.max(0, Math.ceil((job.waitUntil - now) / 1000))) : 0;
  const running = active(job);
  const name = job.busyLabel;
  const heading = gone ? `⏹ ${name} stopped: the tab doing it was closed` : job.state === "running" ? `⏳ ${name}…` : job.state === "cancelling" ? `⏳ Stopping ${name.toLowerCase()}…`
    : job.state === "finished" ? `✅ ${name}: finished` : job.state === "cancelled" ? `⏹ ${name}: cancelled` : `⚠️ ${name} stopped: something went wrong`;
  const counts = job.ids ? `${Math.min(job.position, total)} of ${total} handled · ${job.done} done`
    : `${job.done} done${job.remaining ? ` · ${job.remaining} left` : ""}`;
  return <aside aria-live="polite" aria-label="Running task"
    className="space-y-2 rounded-xl border border-emerald-300 bg-white p-4 text-sm shadow-lg dark:border-emerald-800 dark:bg-slate-900">
    <div className="flex items-start justify-between gap-2">
      <strong>{heading}</strong>
      {running ? <button type="button" className="small secondary" disabled={job.state === "cancelling"}
        title="Stops after the current step; what is already done stays done" onClick={onCancel}>Cancel</button>
        : <button type="button" className="small secondary" onClick={onClose} aria-label={"Close " + name.toLowerCase()}>Close</button>}
    </div>
    <p>{counts}{job.skipped.length ? ` · ${job.skipped.length} skipped` : ""}</p>
    {total > 0 && <progress className="h-2 w-full accent-emerald-600" max={total} value={Math.min(progress, total)}>{progress} of {total}</progress>}
    {running && <p className="text-xs">{wait ? `${job.note ? job.note + " " : ""}Next in ${wait}s. ` : ""}
      {job.state === "cancelling" ? "Finishing the current step, then stopping."
        : elsewhere ? "Running in another tab of this app; keep that tab open." : "You can open other pages; keep this tab open."}</p>}
    {gone ? <p className="text-xs">The tab doing this task was closed, so it stopped. Everything done so far is kept; start it again for the rest.</p>
      : job.state === "failed" && <p className="text-xs">Everything done so far is kept. Refresh the page and start again for the rest.</p>}
    {!running && job.note && <p className="text-xs">{job.note}</p>}
    {job.state === "finished" && job.done > 0 && job.next && <a className="button small" href={job.next.href}>{job.next.label}</a>}
    {(job.found?.length ?? 0) > 0 && <details open><summary className="cursor-pointer">Found ({job.found!.length})</summary>
      <ul className="max-h-40 list-disc overflow-y-auto pl-5">{job.found!.map((item, index) => <li key={index}>{item.name}: {item.reason}</li>)}</ul></details>}
    {job.skipped.length > 0 && <details><summary className="cursor-pointer">Skipped ({job.skipped.length})</summary>
      <ul className="max-h-40 list-disc overflow-y-auto pl-5">{job.skipped.map((item, index) => <li key={index}>{item.name}: {item.reason}</li>)}</ul></details>}
  </aside>;
}
