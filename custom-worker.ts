// Cloudflare entry point: the app as built by OpenNext (every web request) plus the scheduled job, which Cloudflare's
// timer runs every 15 minutes (see "triggers" in wrangler.jsonc). See lib/scheduler.ts for what the job does.
// Bundled by Wrangler after `opennextjs-cloudflare build` (it is left out of tsconfig: .open-next does not exist before
// the build).
import { default as handler } from "./.open-next/worker.js";
import { runScheduledJob } from "./lib/scheduler";

type Env = { CF_VERSION_METADATA?: { id?: string; tag?: string; timestamp?: string } } & Record<string, unknown>;

const worker = {
  fetch: handler.fetch,
  async scheduled(controller: { cron: string; scheduledTime?: number }, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }) {
    // The app reads its settings (secrets, Supabase address) from process.env; make sure they are there for the job too.
    for (const [name, value] of Object.entries(env)) if (typeof value === "string" && process.env[name] === undefined) process.env[name] = value;
    ctx.waitUntil(runScheduledJob(controller.cron, env.CF_VERSION_METADATA, "cloudflare", controller.scheduledTime));
  },
};
export default worker;

// The app's own Durable Object classes must stay exported from the entry point.
export { DOQueueHandler, DOShardedTagCache, BucketCachePurge } from "./.open-next/worker.js";
