import Link from "next/link";

// Previous, the page numbers (the first, the last and two either side of this one, with … for the gaps), Next.
export function pageNumbers(page: number, last: number): (number | "gap")[] {
  const shown = new Set([1, last, page - 2, page - 1, page, page + 1, page + 2].filter((number) => number >= 1 && number <= last));
  const sorted = [...shown].sort((a, b) => a - b);
  return sorted.flatMap((number, index) => index > 0 && number - sorted[index - 1] > 1 ? ["gap" as const, number] : [number]);
}

export function Pager({ page, last, href, label }: { page: number; last: number; href: (page: number) => string; label: string }) {
  if (last <= 1) return null;
  return <nav aria-label={label} className="flex flex-wrap items-center gap-2">
    {page > 1 && <Link className="button secondary" href={href(page - 1)}>← Previous</Link>}
    {pageNumbers(page, last).map((number, index) => number === "gap"
      ? <span key={"gap" + index} aria-hidden="true" className="px-1">…</span>
      : <Link key={number} href={href(number)} aria-current={number === page ? "page" : undefined}
          className={"button small " + (number === page ? "" : "secondary")}>{number}</Link>)}
    {page < last && <Link className="button secondary" href={href(page + 1)}>Next →</Link>}
  </nav>;
}
