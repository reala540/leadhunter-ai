// Country-specific outreach eligibility. These rules encode a conservative reading of
// CAN-SPAM (US), PECR (UK), CASL (Canada) and the Spam Act 2003 (Australia) for one-to-one
// B2B email. They are safeguards, not legal advice.
export interface EligibilityInput {
  country: string;
  reviewStatus: string;
  websiteVerdict: string;
  entityType: string;
  contact: { status: string; source: string; noMarketingNotice: boolean } | null;
  suppressed: boolean;
  sender: { senderName: string; businessName: string; postalAddress: string };
  confirmedPublication: boolean;
  confirmedWebsite?: string | null;
}

export interface Eligibility { eligible: boolean; basis: string; blockers: string[]; warnings: string[]; needsPublicationConfirmation: boolean }

export const countryRules = {
  US: "CAN-SPAM: commercial email may be sent without prior consent if it is truthful, identifies the sender, includes a valid postal address and honours opt-outs within 10 business days.",
  GB: "PECR: unsolicited marketing email may go to corporate subscribers (limited companies, LLPs, public bodies). Sole traders and partnerships require prior consent.",
  CA: "CASL: requires consent. Implied consent applies when the address is conspicuously published without a statement refusing messages and the message is relevant to the recipient's business role.",
  AU: "Spam Act 2003: requires consent. Inferred consent applies when the address is conspicuously published without a statement refusing messages and the message is relevant to the business.",
} as const;

export function checkEligibility(input: EligibilityInput): Eligibility {
  const blockers: string[] = [];
  const warnings: string[] = [];
  let needsPublicationConfirmation = false;
  if (input.reviewStatus !== "qualified") blockers.push("Mark the lead as qualified after reviewing it.");
  if (!input.contact) blockers.push("No public email address is recorded for this business.");
  if (input.suppressed) blockers.push("The recipient is on the suppression list.");
  if (input.contact?.status === "conflict") blockers.push("The email conflicts with the business website. Resolve it first.");
  if (input.contact?.status === "rejected") blockers.push("The email was rejected during review.");
  if (input.contact?.noMarketingNotice) blockers.push("The business website states it does not accept unsolicited or marketing messages.");
  if (!input.sender.senderName || !input.sender.postalAddress) {
    blockers.push("Add your name and a postal address (a P.O. box is fine) in Settings.");
  }
  if (input.confirmedWebsite) blockers.push(`You confirmed this business has an official website (${input.confirmedWebsite}); the new-website offer does not apply.`);
  else if (input.websiteVerdict === "owned") warnings.push("This business already has a verified website.");
  if (input.websiteVerdict === "unchecked") warnings.push("The website has not been verified yet.");
  if (input.contact?.status === "source_listed") warnings.push("The email comes from a listing and has not been corroborated on the business's own site.");

  const country = input.country as keyof typeof countryRules;
  if (country === "GB") {
    if (input.entityType === "sole_trader") {
      blockers.push("UK: this lead is marked as a sole trader or partnership, which needs prior consent. If it is a limited company (Ltd, PLC or LLP), change Legal entity type on its lead page.");
    } else if (input.entityType !== "corporate") {
      blockers.push("UK: confirm the business is a corporate subscriber (Ltd, PLC or LLP). Sole traders and partnerships need prior consent.");
    }
  } else if (country === "CA" || country === "AU") {
    needsPublicationConfirmation = true;
    if (input.contact && !["source_listed", "corroborated", "confirmed"].includes(input.contact.status)) {
      blockers.push("The address must be conspicuously published by the business.");
    }
    if (!input.confirmedPublication) blockers.push("Confirm the address is conspicuously published, no statement refuses messages, and the offer is relevant to the business.");
  } else if (country !== "US") {
    blockers.push("Unsupported country.");
  }
  return { eligible: blockers.length === 0, basis: countryRules[country] ?? "", blockers, warnings, needsPublicationConfirmation };
}
