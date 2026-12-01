# Lead Intake & Triage Pipeline

Messy lead text (form / CSV / webhook) → LLM extraction (strictly validated) → live DNS + HTTP enrichment → deterministic routing → human review queue → outbound webhook. No login; dashboard and API are open.

**Live app:** `lead-triage-o0ky.onrender.com/`  ·  **Zero npm dependencies** (Node 22: built-in `fetch`, `node:sqlite`, `node:dns`).

## Try the live API

```bash
curl -s -X POST https://YOUR-APP.onrender.com/api/ingest \
  -H 'content-type: application/json' \
  -d '{"source":"email","raw_text":"Hey team, I'\''m Rohan from Acme Logistics (rohan@acmelogistics.io). Looking to automate our invoice processing ASAP. Budget around $8k, need something live next month."}'
```

Returns `201` (new) or `200` (duplicate) with `lead_id`, `status` (`AUTO_QUALIFIED | NEEDS_REVIEW | REJECTED`), `extracted`, `enrichment`, `routing_reason`. Missing/empty/non-string `raw_text` → `400` JSON error:

```bash
curl -s -X POST https://YOUR-APP.onrender.com/api/ingest -H 'content-type: application/json' -d '{"raw_text":""}'
# {"error":"invalid_request","message":"raw_text is required and must be a non-empty string","field":"raw_text"}
```

## API

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/ingest` | Ingest one lead (`source`, `raw_text`, optional `external_id`) |
| POST | `/api/upload` | CSV body (`text/csv`) → `202` + `batch_id` |
| GET | `/api/batches/:id` | Per-row batch progress |
| GET | `/api/leads?status=&q=` | List + counts |
| GET | `/api/leads/:id` | Full lead incl. audit trace |
| PATCH | `/api/leads/:id` | Reviewer edits `{extracted:{…}}` (re-validates + re-enriches) |
| POST | `/api/leads/:id/approve` · `/reject` · `/retry-webhook` | Review actions |
| GET/PUT | `/api/settings` | Outbound webhook URL |
| GET | `/api/export.csv?status=` | Export filtered view |

## Run locally

```bash
cp .env.example .env     # add LLM_API_KEY (free key from console.groq.com or aistudio.google.com)
npm start                # http://localhost:3000
npm test                 # 35 tests, mock LLM, no network needed
```
Without `LLM_API_KEY` the app still runs: every lead falls back to regex-only data and lands in NEEDS_REVIEW.

## Deploy (Render, free tier)

1. Push to GitHub. New → **Web Service** → pick repo → Runtime **Docker** (uses the included `Dockerfile`) or Node (`npm start`, `NODE_VERSION=22`).
2. Env vars: `LLM_API_KEY`, optionally `LLM_BASE_URL`, `LLM_MODEL`.
3. **Persistence caveat:** Render's free disk is ephemeral, so SQLite resets on redeploy/restart. Attach a persistent disk mounted at `/data` (paid), or deploy on Fly.io with a free volume (`DB_PATH=/data/leads.db`). See DECISIONS.md.

## Layout

```
server.js        HTTP routes, validation, rate limit, static files
lib/pipeline.js  processLead(): dedup → extract → enrich → route → save → webhook
lib/llm.js       OpenAI-compatible client, retries/backoff, JSON repair, fallback
lib/validate.js  strict schema + anti-hallucination grounding
lib/enrich.js    live MX/A lookup + SSRF-safe HTTP title fetch
lib/ssrf.js      private-IP / scheme / port / redirect guard
lib/route.js     pure deterministic routing rules
lib/batch.js     bounded-concurrency CSV runner      lib/csv.js  parser + export
lib/webhook.js   outbound delivery + audit log       lib/db.js   SQLite
public/index.html  single-file dashboard UI
```
