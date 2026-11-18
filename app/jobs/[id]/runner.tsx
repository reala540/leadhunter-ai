"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { runJobStep, type JobProgress } from "../../workflow";

export function Runner({ jobId, initial }: { jobId: string; initial: JobProgress }) {
  const router = useRouter();
  const [progress, setProgress] = useState(initial);
  const [problem, setProblem] = useState("");
  const [paused, setPaused] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!["queued", "running"].includes(initial.status)) return;
    let stopped = false;
    (async () => {
      let errors = 0;
      while (!stopped) {
        try {
          const next = await runJobStep(jobId);
          if (stopped) break;
          errors = 0;
          setProblem("");
          setProgress(next);
          if (!["queued", "running"].includes(next.status)) break;
        } catch {
          if (stopped) break;
          errors++;
          setProblem("A step failed. Retrying…");
          if (errors >= 5) {
            setProblem("Verification paused after repeated errors.");
            setPaused(true);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 3000 * errors));
        }
      }
      if (!stopped && errors < 5) router.refresh();
    })();
    return () => { stopped = true; };
  }, [jobId, initial.status, router, attempt]);

  const done = progress.processed + progress.failed;
  return <div className="space-y-2" aria-live="polite">
    <progress className="w-full" max={progress.total} value={done} />
    <p>{done} of {progress.total} processed · {progress.failed} failed · {paused ? "Paused" : progress.status}</p>
    {progress.last && <p className="text-sm">Last result: {progress.last}</p>}
    {paused && <button type="button" onClick={() => { setPaused(false); setAttempt((value) => value + 1); }}>Resume verification</button>}
    {problem && <p role="alert" className="notice">{problem}</p>}
  </div>;
}
