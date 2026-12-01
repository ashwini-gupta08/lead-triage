import { assertPublicUrl } from './ssrf.js';
import { getLead, updateLead, getSetting } from './db.js';
import { cfg } from './config.js';

export const getWebhookUrl = () => getSetting('webhook_url') || cfg.defaultWebhook || '';

export function leadPayload(lead, event) {
  return {
    event, lead_id: lead.id, status: lead.status, source: lead.source, external_id: lead.external_id,
    extracted: lead.extracted, enrichment: lead.enrichment, routing_reason: lead.routing_reason,
    created_at: lead.created_at, sent_at: new Date().toISOString(),
  };
}

function bodyFor(url, payload) {
  const text = `Lead ${payload.status}: ${payload.extracted?.contact_name || 'unknown'} (${payload.extracted?.email || 'no email'}) @ ${payload.extracted?.company_name || 'unknown company'} - ${payload.extracted?.summary || ''}`;
  if (/discord(app)?\.com$/i.test(url.hostname)) return { content: text.slice(0, 1900) };
  if (/hooks\.slack\.com$/i.test(url.hostname)) return { text };
  return payload;
}

/** Deliver and record result on the lead. Never throws. */
export async function deliverWebhook(leadId, event) {
  const lead = getLead(leadId);
  const entry = { at: new Date().toISOString(), event, url: null, ok: false, status: null, error: null };
  const target = getWebhookUrl();
  if (!target) {
    entry.error = 'No outbound webhook URL configured';
    return record(lead, entry, 'NOT_SENT');
  }
  entry.url = target;
  try {
    const { url } = await assertPublicUrl(target, { anyPort: true });
    const res = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'user-agent': 'LeadTriage-Webhook/1.0' },
      body: JSON.stringify(bodyFor(url, leadPayload(lead, event))),
    });
    entry.status = res.status;
    entry.ok = res.status >= 200 && res.status < 300;
    if (!entry.ok) entry.error = `Destination responded HTTP ${res.status}`;
    await res.body?.cancel().catch(() => {});
  } catch (e) {
    entry.error = e.name === 'TimeoutError' ? 'Timed out after 8s' : (e.cause?.code || e.message);
  }
  return record(lead, entry, entry.ok ? 'DELIVERED' : 'FAILED');
}

function record(lead, entry, webhook_status) {
  const log = [...(lead.webhook_log || []), entry].slice(-20);
  const trace = [...(lead.trace || []), { step: 'outbound_webhook', at: entry.at, ok: entry.ok, http_status: entry.status, error: entry.error, event: entry.event }];
  return updateLead(lead.id, { webhook_status, webhook_log: log, trace });
}
