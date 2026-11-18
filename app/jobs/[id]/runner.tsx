"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { runJobStep, type JobProgress } from "../../workflow";

export function Runner({ jobId, initial }: { jobId: string; initial: JobProgress }) {
  const router = useRouter();
  const [progress, setProgress] = useState(initial);
  const [problem, setProblem] = useState("");
  const running = useRef(false);

  useEffect(() => {
    if (!["queued", "running"].includes(initial.status)) return;
    let stopped = false;
    running.current = true;
    (async () => {
      let errors = 0;
      while (!stopped) {
        try {
          const next = await runJobStep(jobId);
          errors = 0;
          setProblem("");
          setProgress(next);
          if (!["queued", "running"].includes(next.status)) break;
        } catch {
          errors++;
          setProblem("A step failed. Retrying…");
          if (errors >= 5) { setProblem("The job paused after repeated errors. Reload the page to resume."); break; }
          await new Promise((resolve) => setTimeout(resolve, 3000 * errors));
        }
      }
      running.current = false;
      if (!stopped) router.refresh();
    })();
    return () => { stopped = true; };
  }, [jobId, initial.status, router]);

  const done = progress.processed + progress.failed;
  return <div className="space-y-2" aria-live="polite">
    <progress className="w-full" max={progress.total} value={done} />
    <p>{done} of {progress.total} processed · {progress.failed} failed · {progress.status}</p>
    {progress.last && <p className="text-sm">Last result: {progress.last}</p>}
    {problem && <p role="alert" className="notice">{problem}</p>}
  </div>;
}
