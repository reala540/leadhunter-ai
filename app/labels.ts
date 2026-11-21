import { createElement } from "react";
import { When } from "./components/when";
export const reviewLabels = { new: "New", reviewing: "Reviewing", qualified: "Qualified", poor_fit: "Poor fit", do_not_contact: "Do not contact" } as const;
export const stageLabels = { prospect: "Prospect", contacted: "Contacted", replied: "Replied", interested: "Interested", proposal: "Proposal", won: "Won", lost: "Lost" } as const;
export const contactStatusLabels = { source_listed: "Listed by source", corroborated: "Corroborated on own site", conflict: "Conflicts with website", confirmed: "Confirmed manually", rejected: "Rejected" } as const;
export const money = (cents: number, currency: string) => new Intl.NumberFormat("en", { style: "currency", currency }).format(cents / 100);
// Dates and times: US Eastern first, Kenyan time below (see lib/time.ts).
export const day = (value: string | null | undefined) => createElement(When, { value });

// Website findings recorded on a lead (from your own Google search, or a Google check you confirmed).
export const findingLabels = {
  official_website: "Has an official website",
  not_official: "Not this business's website",
  social_or_directory: "Only social or directory pages found in this search",
  no_official_found: "No official website found in this search",
  possible_website: "Possible website found — confirm it",
} as const;
export const blockingFinding = "official_website";
