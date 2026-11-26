import type { Metadata } from "next";
import "./globals.css";
import { JobProvider } from "./components/job-runner";
import { SessionKeeper } from "./components/session-keeper";

export const metadata: Metadata = { title: "LeadHunter AI", description: "Business discovery and lead research" };
export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body><SessionKeeper /><JobProvider>{children}</JobProvider></body></html>;
}
