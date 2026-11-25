"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const destinations = [
  ["/dashboard", "Home"],
  ["/discover", "1. Find businesses"],
  ["/leads", "2. My leads"],
  ["/outreach", "3. Emails"],
  ["/followups", "Follow-ups"],
  ["/pipeline", "4. Deals"],
  ["/settings", "Settings"],
];

export function WorkspaceNav() {
  const path = usePathname();
  return <nav className="workspace-nav" aria-label="Workspace">
    {destinations.map(([href, label]) => <Link key={href} href={href}
      aria-current={path === href ? "page" : path.startsWith(href + "/") ? "location" : undefined}>{label}</Link>)}
  </nav>;
}
