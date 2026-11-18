"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const destinations = [
  ["/dashboard", "Dashboard"],
  ["/discover", "Discover"],
  ["/leads", "Leads"],
  ["/jobs", "Verification jobs"],
  ["/outreach", "Outreach"],
  ["/pipeline", "Pipeline"],
  ["/settings", "Settings"],
];

export function WorkspaceNav() {
  const path = usePathname();
  return <nav className="workspace-nav" aria-label="Workspace">
    {destinations.map(([href, label]) => <Link key={href} href={href}
      aria-current={path === href ? "page" : path.startsWith(href + "/") ? "location" : undefined}>{label}</Link>)}
  </nav>;
}
