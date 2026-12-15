# Cloudflare Production Deployment & Operations Guide

## Overview

The HMT Notification System operates on a **$0/month Cloudflare Serverless Architecture**.

## Production Topology

- **Worker Name**: `hmt-watch-monitor`
- **Cron Schedule**: `*/5 * * * *` (Every 300 seconds)
- **Database**: Cloudflare D1 (`hmt-db`)
- **Frontend SPA**: React 19 / Vite hosted via Workers Static Assets at `/`
- **Backend REST API**: Served at `/api/*` and `/health`

## Environment & Secrets Checklist

| Variable / Secret | Description | Where Configured |
|---|---|---|
| `DB` | D1 Database Binding | `wrangler.json` |
| `ASSETS` | Frontend Dist Assets Binding | `wrangler.json` |
| `RESEND_API_KEY` | Resend HTTP API Key | Cloudflare Secret |
| `RESEND_TO_EMAIL` | Alert recipient email address | Cloudflare Secret |
| `RESEND_FROM_EMAIL` | Verified sender domain | Cloudflare Secret |
| `RESEND_RECIPIENT_KEYS` | Optional JSON `{"person@gmail.com": "re_..."}`: a recipient's own free Resend key, so they can get email without a verified domain | Cloudflare Secret |
| `NTFY_TOPIC` | Private ntfy mobile push topic | Cloudflare Secret |
| `NTFY_SERVER_URL` | Push server URL (`https://ntfy.sh`) | Cloudflare Secret / Env |

## What You'll Receive

- **Restock / new in-stock watch alerts** by email, within ~5 minutes of HMT listing them.
- **Weekly check-in** ("all systems working"). If it stops arriving, something needs attention.
- **"HMT monitor can't read hmtwatches.in"** if the site has been unreadable for over an hour (repeated daily), then a recovery email.

## If Alerts Stop

1. Open `/health`. `degraded_scraper_failing` + `last_scrape_error` means hmtwatches.in changed or is down; `degraded_poll_stale` means the cron isn't running; `pending_notifications > 0` means email delivery is failing.
2. Scraper broken: capture a fresh response (`curl -s -H "X-Requested-With: XMLHttpRequest" -d "load_more_count=100" https://hmtwatches.in/filter_products`), update `cloudflare/src/sources/hmt_in.ts` and `tests/fixtures/filter_products_live.json`, run `npm test`, `npx wrangler deploy`.
3. Logs: `npx wrangler tail hmt-watch-monitor`.

## Adding Email for Another Person (no domain needed)

1. They sign up at resend.com **with the address that should receive alerts** and create a "Sending access" API key.
2. `npx wrangler secret put RESEND_RECIPIENT_KEYS` with `{"their@gmail.com":"re_..."}` (include every such person in one JSON object).
3. Make sure their recipient is active in the dashboard.

## Legacy Python Backend

The pre-Cloudflare Python/FastAPI codebase is preserved in git history (last present at commit `58c185f`).
