import crypto from 'node:crypto';
import { insertLead, findByHash, getLead, updateLead } from './db.js';
import { extractWithLLM } from './llm.js';
import { enrich } from './enrich.js';
import { route } from './route.js';
import { deliverWebhook } from './webhook.js';

export const SOURCES = ['email', 'form', 'dm', 'transcript'];

export const normalizeText = (t) => t.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
export const hashLead = (source, raw) =>
  crypto.createHash('sha256').update(`${source}\n${normalizeText(raw)}`).digest('hex');

const inflight = new Map(); // dedup_hash -> Promise (concurrent identical submissions share one run)

export async function processLead({ source = 'form', raw_text, external_id = null }) {
  const hash = hashLead(source, raw_text);
  const existing = findByHash(hash);
  if (existing) return { lead: existing, duplicate: true };
  if (inflight.has(hash)) {
    const r = await inflight.get(hash);
    return { lead: r.lead, duplicate: true };
  }
  const p = run({ source, raw_text, external_id }, hash).finally(() => inflight.delete(hash));
  inflight.set(hash, p);
  return p;
}

async function run({ source, raw_text, external_id }, hash) {
  const trace = [];
  const step = (name, data = {}) => trace.push({ step: name, at: new Date().toISOString(), ...data });
  step('received', { source, chars: raw_text.length, external_id });

  const llm = await extractWithLLM(raw_text);
  step('llm_extraction', {
    ok: !llm.llm_failed, attempts: llm.attempts, error: llm.error || null,
    dropped_ungrounded_fields: llm.dropped || [], model_output_validated: !llm.llm_failed,
  });

  let enrichment;
  try { enrichment = await enrich(llm.extracted); }
  catch (e) {
    enrichment = { domain_valid: false, is_free_email: false, website_live: false, website_status_code: null, website_title: null, enrichment_errors: [`enrichment crashed: ${e.message}`] };
  }
  step('enrichment', { errors: enrichment.enrichment_errors, website_status_code: enrichment.website_status_code, domain_valid: enrichment.domain_valid });

  const { status, reason } = route(llm.extracted, enrichment, llm);
  step('routing', { status, reason });

  let lead;
  try {
    lead = insertLead({ id: 'ld_' + crypto.randomBytes(6).toString('hex'), source, external_id, raw_text, dedup_hash: hash,
      status, extracted: llm.extracted, enrichment, routing_reason: reason, trace });
  } catch (e) {
    const dup = findByHash(hash); // lost a race with another process/request
    if (dup) return { lead: dup, duplicate: true };
    throw e;
  }
  if (status === 'AUTO_QUALIFIED') lead = await deliverWebhook(lead.id, 'lead.auto_qualified');
  return { lead, duplicate: false };
}

export const publicLead = (l, duplicate = false) => ({
  lead_id: l.id, status: l.status, extracted: l.extracted, enrichment: l.enrichment,
  routing_reason: l.routing_reason, duplicate, webhook_status: l.webhook_status,
});

export function appendTrace(id, entry) {
  const l = getLead(id);
  return updateLead(id, { trace: [...(l.trace || []), { at: new Date().toISOString(), ...entry }] });
}
