import Link from "next/link";
import { signOut } from "./actions";
import { WorkspaceNav } from "./workspace-nav";
import { WorldClock } from "./components/world-clock";

export function Shell({ children }: { children: React.ReactNode }) {
  return <div className="workspace">
    <a className="skip-link" href="#workspace-content">Skip to content</a>
    <header className="workspace-sidebar">
      <Link href="/dashboard" className="wordmark">LeadHunter AI</Link>
      <WorkspaceNav />
      <WorldClock />
      <form action={signOut}><button className="sign-out">Sign out</button></form>
    </header>
    <main id="workspace-content" tabIndex={-1} className="workspace-content space-y-6">{children}</main>
  </div>;
}
