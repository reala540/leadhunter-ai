// Writes drafts for real leads with the current generator (real AI keys), for an encrypted quality review.
import { readFileSync, writeFileSync } from "node:fs";
import { draftProblem, generateDraft } from "../../lib/outreach";
const leads = JSON.parse(readFileSync(process.argv[2], "utf8")) as Record<string, string | null>[];
const rejected: string[] = [];
const original = console.error;
console.error = (line: unknown) => { rejected.push(String(line)); };
const out = [];
for (const lead of leads) {
  const facts = { name: lead.name ?? "", city: lead.city ?? "", category: lead.category ?? "", verdict: lead.verdict ?? "", website: lead.verified_website,
    listedWebsite: lead.website, checkedAt: lead.verified_at, senderName: lead.sender_name ?? "", senderBusiness: lead.sender_business ?? "", offer: lead.offer ?? "" };
  const before = rejected.length;
  const draft = await generateDraft(facts);
  out.push({ ...facts, by: draft.generatedBy, subject: draft.subject, body: draft.body, final_problem: draftProblem(draft, facts), log: rejected.slice(before) });
  await new Promise((resolve) => setTimeout(resolve, 4000));
}
console.error = original;
writeFileSync(process.argv[3], JSON.stringify(out));
console.log("done", out.length, out.filter((row) => row.by === "ai").length, "by AI");
