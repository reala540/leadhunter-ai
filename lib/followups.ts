import { formatEmailBody, greetingOptions } from "./outreach";

// The follow-up emails: fixed wording you approved (never written by the AI). Follow-up 1 uses your text and two
// versions in the same style; Follow-up 2 is a short "last note". Each rotates, as does the greeting. They are sent as
// replies in the first email's conversation ("Re: <first subject>"). The closing "website I missed / Unsubscribe" line
// and your address are added when sending, like every email.
const followUpOne = (name: string) => [
  [`I wanted to follow up on my previous email about helping ${name} establish a professional online presence.`,
    "A simple, well-designed website could make it easier for customers to find your services and get in touch.",
    "Would you be interested in seeing what I could do for your business?"],
  [`I'm following up on my email from last week about a website for ${name}.`,
    "A clean, mobile-friendly site can help local customers find you and contact you quickly.",
    "Would you like me to send over a few examples of my work?"],
  [`Just a quick follow-up on my earlier note about setting up a website for ${name}.`,
    "Having your own website puts your services, hours and contact details in one place for customers.",
    "Would it be helpful if I put together a simple idea of how it could look?"],
];
const followUpTwo = (name: string) => [
  [`I'm following up one last time about a website for ${name}.`,
    "If having your own site isn't a priority right now, no problem at all. I won't reach out again.",
    "If you'd like to see a few examples, just reply to this email."],
  [`This is my last note about a website for ${name}.`,
    "If now isn't the right time, I understand completely. If you'd like to see what I could do for you, simply reply here."],
  [`Just a final follow-up about helping ${name} get a simple website.`,
    "If you're interested, reply to this email and I'll send a few examples. Otherwise, I won't contact you again."],
];

export function followUpSubject(rootSubject: string) {
  const subject = rootSubject.trim();
  return (/^re:/i.test(subject) ? subject : "Re: " + subject).slice(0, 200);
}

export function followUpDraft(input: { step: 1 | 2; businessName: string; rootSubject: string; senderName: string; senderBusiness: string },
  random: () => number = Math.random) {
  const versions = (input.step === 1 ? followUpOne : followUpTwo)(input.businessName);
  const paragraphs = versions[Math.floor(random() * versions.length) % versions.length];
  // The greeting avoids the business name (it already appears in the text): "Hi there," / "Hello," / "Good day,".
  const greetings = greetingOptions(input.businessName).filter((greeting) => !greeting.includes(input.businessName));
  const greeting = greetings[Math.floor(random() * greetings.length) % greetings.length];
  const signature = ["Best regards,", input.senderName || "[Your name]", input.senderBusiness].filter(Boolean).join("\n");
  return { subject: followUpSubject(input.rootSubject), body: formatEmailBody([greeting, ...paragraphs, signature].join("\n\n")) };
}
