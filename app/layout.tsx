import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "LeadHunter AI", description: "Business discovery and lead research" };
export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
