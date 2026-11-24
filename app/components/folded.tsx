// A long list folded away behind one line ("▶ Show 120 deals (3 open · 100 won · 17 lost)"); click to open. Open, it
// scrolls inside its own box so the page never grows with the list. Short lists (up to `openUpTo` items) are shown
// as they are.
export function Folded({ count, label, detail, openUpTo = 0, children }: {
  count: number; label: string; detail?: string; openUpTo?: number; children: React.ReactNode;
}) {
  if (count <= openUpTo) return <>{children}</>;
  return <details className="text-sm">
    <summary className="cursor-pointer font-semibold">Show {count.toLocaleString()} {label}{detail ? ` (${detail})` : ""}</summary>
    <div className="mt-2 max-h-96 overflow-y-auto pr-2">{children}</div>
  </details>;
}

// "11 bounced · 1 unsubscribed" from a list of values.
export function tally(values: string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([value, n]) => `${n} ${value}`).join(" · ");
}
