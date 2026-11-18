import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// Every page is per-user and dynamic, so no incremental cache (and no R2 bucket) is needed.
export default defineCloudflareConfig({});
