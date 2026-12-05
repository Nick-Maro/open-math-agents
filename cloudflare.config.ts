import { bindings, defineConfig, defineWorker } from "cf/config";

export default defineConfig({
  worker: defineWorker({
    name: "open-math-agents",
    entrypoint: "./worker/entry.ts",
    compatibilityDate: "2026-11-10",
    // Custom domains (zones on this account). Kept here so a forced deploy never drops them. shipfastwith.me is the old
    // address: a redirect rule on its zone sends every request to lefttosolve.com before it reaches the Worker.
    domains: ["lefttosolve.com", "www.lefttosolve.com", "shipfastwith.me", "www.shipfastwith.me"],
    // No open-math-agents.openmathagents.workers.dev address: requests there skip the lefttosolve.com zone's rules (WAF,
    // the per-IP rate limit on /api/submit and /api/queue: docs/site-submissions.md). Set here because a forced deploy
    // re-applies this file. (The deploy workflow's smoke test uses lefttosolve.com.)
    workersDev: false,
    // Nor Preview URLs (https://<version prefix>-open-math-agents.openmathagents.workers.dev): they serve the deployed
    // version under workers.dev too, and `cf deploy` prints each version id in the public Actions log. Unset, the CLI
    // sends nothing and Cloudflare keeps the setting it has (on): so it is set here.
    previewUrls: false,
    // Workers Logs for 1% of requests (enough to rank the CPU-heavy routes; console.error lines are sampled too). Kept
    // here because a deploy resets what is set in the dashboard.
    observability: { enabled: true, headSamplingRate: 0.01 },
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      // Static files skip the Worker (free, unlimited): build assets and the map layout.
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*", "!/map-data.json", "!/favicon.ico", "!/icon-*", "!/apple-touch-icon.png", "!/apple-touch-icon-precomposed.png", "!/logo-mark.png", "!/og.jpg", "!/certificate-key.json", "!/sponsor-logos/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      // Public settings (also read at build time: NEXT_PUBLIC_* are inlined into the pages).
      NEXT_PUBLIC_SITE_URL: bindings.text("https://lefttosolve.com"),
      NEXT_PUBLIC_SUPPORT_URL: bindings.text("https://ko-fi.com/guillaumebaud"),
      NEXT_PUBLIC_SPONSOR_URL: bindings.text("https://ko-fi.com/guillaumebaud"),
      SUPABASE_URL: bindings.text("https://fcuptmutkcstnaxmqsmg.supabase.co"),
      // Set with the secrets API, never in this file.
      SUPABASE_PUBLISHABLE_KEY: bindings.secret(),
      OMA_DB_SECRET: bindings.secret(),
      OMA_IP_SALT: bindings.secret(),
      OMA_VERDICT_SECRET: bindings.secret(),
      // Ed25519 private key (PKCS#8, base64) that signs contribution certificates; public key: public/certificate-key.json
      CERT_SIGNING_KEY: bindings.secret(),
      // Full statements, Lean sources, the full-text index and the pinned upstream Lean files (data/gen/catalog.sql).
      CATALOG: bindings.d1({ id: "740a3c15-d8dd-460c-bcdd-938e38df77b7", name: "oma-catalog" }),
      // Global copy of the desk's shared reads (lib/db.ts): Supabase answers each about once per TTL worldwide.
      DESK_KV: bindings.kv({ id: "90a53a15263c48389984466206d94e6c" }),
      // Owner-only reads of attempt data (lib/readauth.ts; docs/site-submissions.md "Owner-only reads"): "1" keeps a
      // contributor's submission details, a site submission's files and verdicts and a problem's board to their owner or
      // team (signed reads, leases); anything else, as here, leaves every read as it was. Apply
      // supabase/pending-review/029_lease_peek.sql before setting "1". Declared here: the deploy replaces dashboard values.
      READ_AUTH: bindings.text("0"),
      // Submissions through the site (lib/submitenv.ts): the oma-submissions database (created 1 Dec). Without the binding
      // /api/submit answers 503 and clients send [batch]
      // pull requests as before. The tables are created on first use.
      SUBMISSIONS: bindings.d1({ id: "6492f234-f041-4a5a-8e0b-9182b8819410", name: "oma-submissions" }),
      // The size of that database past which /api/submit receives nothing (507 site_full; D1 holds 10 GB): declared
      // here because the deploy (hourly, --force) replaces variables set in the dashboard. lib/submitenv.ts
      SUBMIT_DB_MAX_BYTES: bindings.text("7000000000"),
      // Consent and declarations in site submissions (lib/consentenv.ts, docs/site-submissions.md), all off: the terms
      // version in force ("none": no terms yet), "1" to refuse a submission that does not accept it, and "1" to tell
      // clients to send the private declarations block. Declared here so the hourly deploy keeps them.
      SUBMIT_TERMS_VERSION: bindings.text("none"),
      SUBMIT_TERMS_REQUIRED: bindings.text("0"),
      SUBMIT_DECLARATIONS: bindings.text("0"),
    },
  }),
});
