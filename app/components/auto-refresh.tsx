"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

// Re-reads the page from the server every few seconds while work is going on. Unlike a full page reload, the
// boxes you have already ticked stay ticked.
export function AutoRefresh({ seconds, active }: { seconds: number; active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(timer);
  }, [router, seconds, active]);
  return null;
}
