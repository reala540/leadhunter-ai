import Link from "next/link";
import { signOut } from "./actions";

export function Shell({ children }: { children: React.ReactNode }) {
  return <>
    <header className="border-b border-slate-200 dark:border-slate-800">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-8">
        <Link href="/dashboard" className="font-bold">LeadHunter AI</Link>
        <nav aria-label="Workspace" className="flex flex-wrap items-center gap-4 text-sm">
          <Link href="/dashboard">Dashboard</Link><Link href="/discover">Discover</Link><Link href="/leads">Leads</Link>
          <Link href="/jobs">Jobs</Link><Link href="/outreach">Outreach</Link><Link href="/pipeline">Pipeline</Link><Link href="/settings">Settings</Link>
          <form action={signOut}><button>Sign out</button></form>
        </nav>
      </div>
    </header>
    <main className="space-y-6">{children}</main>
  </>;
}
