"use client";

import { useEffect, useState } from "react";
import { KENYA_TZ, US_TZ } from "../../lib/time";

const clock = (tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", second: "2-digit" });
const date = (tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", timeZoneName: "short" });

// The current time in the US (Eastern) and in Kenya, updated every second. Shown only after the page loads in the
// browser, so the server's time never flashes in.
export function WorldClock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    const tick = () => setNow(new Date());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, []);
  const face = (label: string, tz: string) => <div>
    <p className="text-[11px] uppercase tracking-wide opacity-75">{label}</p>
    <p className="font-mono text-sm font-semibold">{now ? clock(tz).format(now) : "—"}</p>
    <p className="text-[11px] opacity-75">{now ? date(tz).format(now).replace(/GMT\+3/, "EAT") : ""}</p>
  </div>;
  return <div className="space-y-2 text-sm" aria-label="Current time in the US and Kenya">
    {face("US time (New York)", US_TZ)}
    {face("Kenya time", KENYA_TZ)}
  </div>;
}
