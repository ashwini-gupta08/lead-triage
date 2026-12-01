import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cfg } from './lib/config.js';
import * as db from './lib/db.js';
import { processLead, publicLead, appendTrace, SOURCES } from './lib/pipeline.js';
import { parseLeadsCsv, toCsv } from './lib/csv.js';
import { startBatch, getBatch } from './lib/batch.js';
import { deliverWebhook, getWebhookUrl } from './lib/webhook.js';
import { assertPublicUrl } from './lib/ssrf.js';
import { validateExtraction } from './lib/validate.js';
import { enrich } from './lib/enrich.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
const STATUSES = ['ALL', 'AUTO_QUALIFIED', 'NEEDS_REVIEW', 'APPROVED', 'REJECTED'];

class HttpError extends Error {
  constructor(status, error, message, extra = {}) { super(message); this.status = status; this.body = { error, message, ...extra }; }
}

// ---- tiny per-IP fixed-window rate limiter (protects free-tier LLM quota on an open endpoint)
const hits = new Map();
function rateLimit(req) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').toString().split(',')[0].trim();
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || now > h.reset) { h = { n: 0, reset: now + 60_000 }; hits.set(ip, h); }
  if (hits.size > 5000) for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
  if (++h.n > cfg.rateLimitPerMin) throw new HttpError(429, 'rate_limited', `Too many requests; limit is ${cfg.rateLimitPerMin}/minute per IP`, { retry_after_seconds: Math.ceil((h.reset - now) / 1000) });
}

async function readBody(req, max) {
  const declared = Number(req.headers['content-length']);
  if (declared > max) throw new HttpError(413, 'payload_too_large', `Body exceeds ${max} bytes`);
  let size = 0; const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, 'payload_too_large', `Body exceeds ${max} bytes`);
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJson(req) {
  const text = await readBody(req, cfg.maxBodyBytes);
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON'); }
}

function send(res, status, body, headers = {}) {
  const isStr = typeof body === 'string';
  res.writeHead(status, {
    'content-type': isStr ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff', ...headers,
  });
  res.end(isStr ? body : JSON.stringify(body));
}

function validateIngest(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'invalid_request', 'Body must be a JSON object', { field: 'body' });
  if (typeof b.raw_text !== 'string' || !b.raw_text.trim()) throw new HttpError(400, 'invalid_request', 'raw_text is required and must be a non-empty string', { field: 'raw_text' });
  if (b.raw_text.length > cfg.maxRawText) throw new HttpError(400, 'invalid_request', `raw_text must be at most ${cfg.maxRawText} characters`, { field: 'raw_text' });
  let source = b.source ?? 'form';
  if (typeof source !== 'string' || !SOURCES.includes(source.toLowerCase())) throw new HttpError(400, 'invalid_request', `source must be one of: ${SOURCES.join(', ')}`, { field: 'source' });
  let external_id = null;
  if (b.external_id != null) {
    if (typeof b.external_id !== 'string' && typeof b.external_id !== 'number') throw new HttpError(400, 'invalid_request', 'external_id must be a string', { field: 'external_id' });
    external_id = String(b.external_id).slice(0, 100);
  }
  return { source: source.toLowerCase(), raw_text: b.raw_text, external_id };
}

const EXPORT_COLS = ['lead_id', 'created_at', 'status', 'source', 'external_id', 'contact_name', 'email', 'company_name', 'company_domain',
  'intent', 'urgency', 'budget', 'confidence_score', 'summary', 'missing_fields', 'domain_valid', 'is_free_email', 'website_live',
  'website_status_code', 'website_title', 'routing_reason', 'webhook_status'];
const flat = (l) => ({ lead_id: l.id, created_at: l.created_at, status: l.status, source: l.source, external_id: l.external_id,
  ...l.extracted, missing_fields: (l.extracted?.missing_fields || []).join('|'), ...l.enrichment,
  routing_reason: l.routing_reason, webhook_status: l.webhook_status });

function mustGet(id) {
  const l = db.getLead(id);
  if (!l) throw new HttpError(404, 'not_found', `Lead ${id} not found`);
  return l;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname, m = req.method;

  if (m === 'OPTIONS') return send(res, 204, '', { 'access-control-allow-methods': 'GET,POST,PATCH,PUT,OPTIONS', 'access-control-allow-headers': 'content-type' });

  if (p.startsWith('/api/')) {
    if (m !== 'GET') rateLimit(req);
    if (p === '/api/health' && m === 'GET') return send(res, 200, { ok: true, llm_configured: !!cfg.llmKey, time: new Date().toISOString() });

    if (p === '/api/ingest' && m === 'POST') {
      const { source, raw_text, external_id } = validateIngest(await readJson(req));
      const { lead, duplicate } = await processLead({ source, raw_text, external_id });
      return send(res, duplicate ? 200 : 201, publicLead(lead, duplicate));
    }

    if (p === '/api/upload' && m === 'POST') {
      const ct = req.headers['content-type'] || '';
      let text = await readBody(req, cfg.maxCsvBytes);
      if (ct.includes('json')) { try { text = JSON.parse(text).csv; } catch { throw new HttpError(400, 'invalid_json', 'Body must be JSON like {"csv": "..."}'); } }
      const parsed = parseLeadsCsv(text);
      if (parsed.error) throw new HttpError(400, 'invalid_csv', parsed.error);
      const batch = startBatch(parsed.rows);
      return send(res, 202, getBatch(batch.id));
    }
    let mm;
    if ((mm = p.match(/^\/api\/batches\/([\w-]+)$/)) && m === 'GET') {
      const b = getBatch(mm[1]);
      if (!b) throw new HttpError(404, 'not_found', 'Batch not found (batches expire after 1 hour)');
      return send(res, 200, b);
    }

    if (p === '/api/leads' && m === 'GET') {
      const status = (url.searchParams.get('status') || 'ALL').toUpperCase();
      if (!STATUSES.includes(status)) throw new HttpError(400, 'invalid_request', `status must be one of ${STATUSES.join(', ')}`);
      return send(res, 200, { counts: db.counts(), leads: db.listLeads({ status, q: url.searchParams.get('q') || undefined }) });
    }
    if (p === '/api/export.csv' && m === 'GET') {
      const status = (url.searchParams.get('status') || 'ALL').toUpperCase();
      if (!STATUSES.includes(status)) throw new HttpError(400, 'invalid_request', 'invalid status');
      const csv = toCsv(EXPORT_COLS, db.listLeads({ status, q: url.searchParams.get('q') || undefined, limit: 5000 }).map(flat));
      return send(res, 200, csv, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="leads-${status.toLowerCase()}.csv"` });
    }

    if (p === '/api/settings' && m === 'GET') return send(res, 200, { webhook_url: getWebhookUrl() });
    if (p === '/api/settings' && m === 'PUT') {
      const b = await readJson(req);
      const v = typeof b?.webhook_url === 'string' ? b.webhook_url.trim() : null;
      if (v === null) throw new HttpError(400, 'invalid_request', 'webhook_url must be a string (empty to clear)');
      if (v) { try { await assertPublicUrl(v, { anyPort: true }); } catch (e) { throw new HttpError(400, 'unsafe_url', `Webhook URL rejected: ${e.message}`); } }
      db.setSetting('webhook_url', v);
      return send(res, 200, { webhook_url: v });
    }

    if ((mm = p.match(/^\/api\/leads\/([\w-]+)(?:\/(approve|reject|retry-webhook))?$/))) {
      const [, id, action] = mm;
      if (!action && m === 'GET') return send(res, 200, mustGet(id));

      if (!action && m === 'PATCH') { // reviewer edits extracted fields; re-validate + re-enrich
        const lead = mustGet(id);
        if (lead.status !== 'NEEDS_REVIEW') throw new HttpError(409, 'invalid_state', 'Only NEEDS_REVIEW leads can be edited');
        const b = await readJson(req);
        if (!b?.extracted || typeof b.extracted !== 'object') throw new HttpError(400, 'invalid_request', 'extracted object required');
        const r = validateExtraction({ ...lead.extracted, ...b.extracted }, lead.raw_text, { trusted: true });
        if (!r.ok) throw new HttpError(400, 'invalid_extracted', r.error);
        const en = await enrich(r.value);
        const updated = db.updateLead(id, { extracted: r.value, enrichment: en, trace: [...lead.trace, { step: 'reviewer_edit', at: new Date().toISOString(), changed: Object.keys(b.extracted), enrichment_errors: en.enrichment_errors }] });
        return send(res, 200, updated);
      }
      if (action === 'approve' && m === 'POST') {
        const lead = mustGet(id);
        if (lead.status !== 'NEEDS_REVIEW') throw new HttpError(409, 'invalid_state', `Cannot approve a lead in status ${lead.status}`);
        db.updateLead(id, { status: 'APPROVED' });
        appendTrace(id, { step: 'review_decision', decision: 'APPROVED' });
        return send(res, 200, await deliverWebhook(id, 'lead.approved'));
      }
      if (action === 'reject' && m === 'POST') {
        const lead = mustGet(id);
        if (lead.status !== 'NEEDS_REVIEW') throw new HttpError(409, 'invalid_state', `Cannot reject a lead in status ${lead.status}`);
        db.updateLead(id, { status: 'REJECTED', routing_reason: `${lead.routing_reason} | Rejected by reviewer.` });
        return send(res, 200, appendTrace(id, { step: 'review_decision', decision: 'REJECTED' }));
      }
      if (action === 'retry-webhook' && m === 'POST') {
        const lead = mustGet(id);
        if (!['AUTO_QUALIFIED', 'APPROVED'].includes(lead.status)) throw new HttpError(409, 'invalid_state', 'Only AUTO_QUALIFIED or APPROVED leads are delivered');
        return send(res, 200, await deliverWebhook(id, lead.status === 'APPROVED' ? 'lead.approved' : 'lead.auto_qualified'));
      }
    }
    throw new HttpError(404, 'not_found', `No route for ${m} ${p}`);
  }

  // ---- static files (public/ only; no path traversal)
  if (m !== 'GET') throw new HttpError(405, 'method_not_allowed', 'GET only');
  const file = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
  const full = path.resolve(PUBLIC, file);
  if (!full.startsWith(PUBLIC + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) throw new HttpError(404, 'not_found', 'Not found');
  res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
  fs.createReadStream(full).pipe(res);
}

export function createApp() {
  return http.createServer(async (req, res) => {
    try { await handle(req, res); }
    catch (e) {
      if (e instanceof HttpError) return send(res, e.status, e.body, e.status === 413 ? { connection: 'close' } : {});
      console.error('Unhandled error:', e);
      send(res, 500, { error: 'internal_error', message: 'Unexpected server error' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(cfg.port, () => console.log(`Lead triage listening on :${cfg.port} (LLM ${cfg.llmKey ? 'configured' : 'NOT configured -> fallback mode'})`));
}
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
