"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

// Why this exists: the sign-in has to be renewed every hour. When several requests found it expired at the same moment
// (a bulk task's step, the page refreshing itself, other open tabs), each renewed it separately and the browser kept a
// broken mix of their answers, which signed you out. Now one request at a time, from one tab, renews it early.
const CHECKED = "leadhunter:session-checked";
const GAP_MS = 4 * 60_000;
let running: Promise<void> | null = null;

function lastCheck() {
  try { return Number(localStorage.getItem(CHECKED) ?? 0) || 0; } catch { return 0; }
}

// Renews the sign-in if it runs out soon (at most one check every 4 minutes across all tabs). Background work waits
// for this before its next request, so it never meets an expired sign-in together with other requests.
export function keepSession(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (Date.now() - lastCheck() < GAP_MS) return Promise.resolve();
  running ??= (async () => {
    const check = async () => {
      if (Date.now() - lastCheck() < GAP_MS) return;  // another tab did it while this one waited
      try {
        const response = await fetch("/api/session", { cache: "no-store", credentials: "same-origin" });
        if (response.ok && response.headers.get("content-type")?.includes("json")) {
          try { localStorage.setItem(CHECKED, String(Date.now())); } catch { /* private mode */ }
        }
      } catch { /* offline: the next request tries again */ }
    };
    try {
      if (navigator.locks) await navigator.locks.request("leadhunter-session", check);
      else await check();
    } finally { running = null; }
  })();
  return running;
}

export function SessionKeeper() {
  const path = usePathname();
  const signedOut = path.startsWith("/login") || path.startsWith("/unsubscribe");
  useEffect(() => {
    if (signedOut) return;
    const wake = () => { if (document.visibilityState === "visible") void keepSession(); };
    const timer = setInterval(() => void keepSession(), 5 * 60_000);
    void keepSession();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, [signedOut]);
  return null;
}
