# Contributing

## Development setup

1. **Prerequisites:** Node.js 20+ and a Cloudflare account (for deploys).

2. **Worker (cron monitor + API):**
   ```bash
   cd cloudflare
   npm ci
   npm test            # Vitest: parser (against captured live markup), change detection, recipients, watchdog
   npx tsc --noEmit
   npx wrangler dev    # local run
   ```

3. **Frontend (dashboard):**
   ```bash
   cd frontend
   npm ci
   npm run build       # output in frontend/dist, served by the Worker
   ```

4. **Deploy:** `cd cloudflare && npx wrangler deploy` (build the frontend first if it changed).

Secrets are Cloudflare Worker secrets (`npx wrangler secret put <NAME>`); see `docs/cloudflare-production.md`.

## Branch and pull request conventions

- Branch from `main` using descriptive names: `fix/hmt-markup-change`, etc.
- Keep PRs focused — one logical change per PR when possible.
- Include tests for new behavior; `npm test` must pass.

## Code style

- Match existing patterns in the codebase.
- No secrets in code, tests, or committed config files.

## When hmtwatches.in changes its markup

1. Capture a fresh catalog response and replace `cloudflare/tests/fixtures/filter_products_live.json` (keep a few cards).
2. Update `cloudflare/src/sources/hmt_in.ts` until `tests/live_markup.test.ts` passes.
3. Deploy and confirm `/health` shows `healthy` with `listed_on_site` > 0.
