import dns from "node:dns";
import net from "node:net";
import type { Agent as UndiciAgent } from "undici";

// Server-side requests to business websites are untrusted: every hostname is resolved and every
// connection is checked against private, loopback, link-local and reserved ranges at connect time,
// so DNS rebinding cannot reach internal services. Redirects are followed manually and re-validated.

const blockedV4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const v4ToInt = (ip: string) => ip.split(".").reduce((sum, part) => (sum << 8) + Number(part), 0) >>> 0;

function expandV6(ip: string) {
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const parse = (part: string) => part ? part.split(":").flatMap((group) => {
    if (group.includes(".")) {
      const value = v4ToInt(group);
      return [(value >>> 16).toString(16), (value & 0xffff).toString(16)];
    }
    return [group];
  }) : [];
  const left = parse(head);
  const right = parse(tail);
  const middle = ip.includes("::") ? Array(8 - left.length - right.length).fill("0") : [];
  return [...left, ...middle, ...right].map((group) => parseInt(group, 16));
}

export function isPublicAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const value = v4ToInt(ip);
    return !blockedV4.some(([base, bits]) => (value >>> (32 - bits)) === (v4ToInt(base) >>> (32 - bits)));
  }
  if (!net.isIPv6(ip)) return false;
  const groups = expandV6(ip.replace(/%.*$/, ""));
  if (groups.length !== 8 || groups.some((group) => Number.isNaN(group))) return false;
  const embedded = () => [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return isPublicAddress(embedded());
  if (groups[0] === 0x64 && groups[1] === 0xff9b) return isPublicAddress(embedded());
  if (groups.every((group) => group === 0) || (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1)) return false;
  if ((groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xff00) === 0xff00) return false;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false;
  if (groups[0] === 0x0100 && groups.slice(1, 4).every((group) => group === 0)) return false;
  return true;
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;
function safeLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const list = addresses as dns.LookupAddress[];
    if (!list.length || list.some(({ address }) => !isPublicAddress(address))) {
      const blocked: NodeJS.ErrnoException = new Error("Blocked non-public address for " + hostname);
      blocked.code = "EBLOCKED";
      return callback(blocked, "");
    }
    if (options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

// On Cloudflare Workers the runtime's own fetch is used: the global_fetch_strictly_public
// compatibility flag restricts it to the public internet. On Node.js an undici Agent with a
// checking DNS lookup enforces the same rule at connect time.
const onWorkers = typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
let agent: UndiciAgent | null = null;

async function guardedFetch(url: URL, timeoutMs: number): Promise<Response> {
  const init = { redirect: "manual" as const, signal: AbortSignal.timeout(timeoutMs),
    headers: { "User-Agent": userAgent, Accept: "text/html,application/xhtml+xml,text/plain;q=0.8" } };
  if (onWorkers) return fetch(url, init);
  const undici = await import("undici");
  agent ??= new undici.Agent({
    connect: { lookup: safeLookup as unknown as typeof dns.lookup, timeout: 5000 },
    headersTimeout: 8000, bodyTimeout: 8000,
  });
  return undici.fetch(url, { ...init, dispatcher: agent }) as unknown as Response;
}

export const userAgent = "LeadHunterBot/1.0 (business website verification; respects robots.txt)";

export function safeUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    if (url.port && !["80", "443"].includes(url.port)) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!host.includes(".") || net.isIP(host.replace(/^\[|\]$/g, "")) || /\.(localhost|local|internal|lan|home|arpa)$/.test(host)) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export interface FetchedPage { url: string; finalUrl: string; status: number; contentType: string; body: string }
export type PageFetcher = (url: string) => Promise<FetchedPage>;

async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number) {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        chunks.push(value.subarray(0, value.byteLength - (size - maxBytes)));
        break;
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

async function rawFetch(url: URL, maxBytes: number, timeoutMs: number) {
  let current = url;
  for (let hop = 0; hop <= 4; hop++) {
    const response = await guardedFetch(current, timeoutMs);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      const next = safeUrl(new URL(response.headers.get("location") ?? "", current).href);
      if (!next) throw new Error("Unsafe redirect");
      current = next;
      continue;
    }
    const contentType = response.headers.get("content-type") ?? "";
    const textual = /text\/|html|xml/i.test(contentType) || !contentType;
    const body = textual ? await readCapped(response.body as ReadableStream<Uint8Array> | null, maxBytes) : "";
    if (!textual) void response.body?.cancel().catch(() => {});
    return { url: url.href, finalUrl: current.href, status: response.status, contentType, body };
  }
  throw new Error("Too many redirects");
}

// Minimal robots.txt support: honour Disallow/Allow rules for our agent or "*", longest match wins.
const robotsCache = new Map<string, { text: string; at: number }>();
export function robotsAllows(robots: string, path: string) {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let current: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const line of robots.split(/\r?\n/)) {
    const [rawKey, ...rest] = line.replace(/#.*/, "").split(":");
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(":").trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) groups.push(current = { agents: [], rules: [] });
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "disallow" || key === "allow") && current) {
      lastWasAgent = false;
      if (value) current.rules.push({ allow: key === "allow", path: value });
    } else if (key) lastWasAgent = false;
  }
  const specific = groups.filter(({ agents }) => agents.some((agent) => agent !== "*" && "leadhunterbot".includes(agent)));
  const rules = (specific.length ? specific : groups.filter(({ agents }) => agents.includes("*"))).flatMap(({ rules }) => rules);
  const matches = (pattern: string) => {
    const regex = new RegExp("^" + pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
      .replace(/\\\$$/, "$"));
    return regex.test(path);
  };
  const best = rules.filter(({ path: pattern }) => matches(pattern)).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow))[0];
  return !best || best.allow;
}

async function allowedByRobots(url: URL) {
  let cached = robotsCache.get(url.origin);
  if (!cached || Date.now() - cached.at > 3_600_000) {
    let text = "";
    try {
      const response = await rawFetch(new URL("/robots.txt", url), 64 * 1024, 5000);
      if (response.status < 400 && !/html/i.test(response.contentType)) text = response.body;
    } catch {
      // An unreachable robots.txt is treated as no restrictions, matching common crawler practice.
    }
    cached = { text, at: Date.now() };
    robotsCache.set(url.origin, cached);
  }
  return !cached.text || robotsAllows(cached.text, url.pathname + url.search);
}

export const safeFetchPage: PageFetcher = async (value) => {
  const url = safeUrl(value);
  if (!url) throw new Error("Unsafe or invalid URL");
  if (!(await allowedByRobots(url))) throw new Error("Blocked by robots.txt");
  return rawFetch(url, 512 * 1024, 8000);
};

export async function resolvesPublicly(host: string): Promise<boolean> {
  if (onWorkers) {
    // DNS-over-HTTPS lookup through Cloudflare's resolver (one subrequest).
    try {
      const response = await fetch("https://cloudflare-dns.com/dns-query?" + new URLSearchParams({ name: host, type: "A" }), {
        headers: { Accept: "application/dns-json" }, signal: AbortSignal.timeout(4000),
      });
      const json = await response.json() as { Status?: number; Answer?: { type: number; data: string }[] };
      const addresses = (json.Answer ?? []).filter((answer) => answer.type === 1).map((answer) => answer.data);
      return json.Status === 0 && addresses.length > 0 && addresses.every(isPublicAddress);
    } catch {
      return false;
    }
  }
  try {
    const addresses = await dns.promises.lookup(host, { all: true });
    return addresses.length > 0 && addresses.every(({ address }) => isPublicAddress(address));
  } catch {
    return false;
  }
}
