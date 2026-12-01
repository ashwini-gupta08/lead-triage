// Strict validation + anti-hallucination grounding for extracted lead data.
export const INTENTS = ['SALES', 'PARTNERSHIP', 'SUPPORT', 'SPAM', 'UNKNOWN'];
export const URGENCIES = ['HIGH', 'MEDIUM', 'LOW'];
export const TRACKED_FIELDS = ['contact_name', 'email', 'company_name', 'company_domain', 'budget'];

const EMAIL_RE = /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]{2,}$/;
const DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*\.[a-z]{2,}$/;
const NULLISH = /^(null|n\/a|na|none|unknown|undefined|not provided|not specified|-)$/i;

const str = (v, max = 300) => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim().replace(/\s+/g, ' ');
  return s && !NULLISH.test(s) ? s.slice(0, max) : null;
};
export function normalizeDomain(v) {
  const s = str(v, 253);
  if (!s) return null;
  const d = s.toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0].replace(/\.$/, '');
  return DOMAIN_RE.test(d) ? d : null;
}
const tokens = (s) => s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);

export function computeMissing(ex) {
  return TRACKED_FIELDS.filter((f) => ex[f] == null);
}

/**
 * @param obj    parsed model output (untrusted)
 * @param raw    original lead text
 * @param opts.trusted  true for human edits: skip grounding against raw text
 * @returns {{ok:true,value,dropped:string[]}|{ok:false,error:string}}
 */
export function validateExtraction(obj, raw, { trusted = false } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'output is not a JSON object' };
  const intent = typeof obj.intent === 'string' ? obj.intent.trim().toUpperCase() : null;
  if (!INTENTS.includes(intent)) return { ok: false, error: `invalid or missing intent: ${JSON.stringify(obj.intent)}` };
  let conf = typeof obj.confidence_score === 'string' ? parseFloat(obj.confidence_score) : obj.confidence_score;
  if (typeof conf !== 'number' || !Number.isFinite(conf)) return { ok: false, error: 'confidence_score missing or not a number' };
  if (conf > 1 && conf <= 100) conf /= 100;
  conf = Math.round(Math.min(1, Math.max(0, conf)) * 100) / 100;

  const urgRaw = typeof obj.urgency === 'string' ? obj.urgency.trim().toUpperCase() : '';
  const urgency = URGENCIES.includes(urgRaw) ? urgRaw : 'MEDIUM';
  const dropped = [];
  const rawLower = (raw || '').toLowerCase();
  const rawDigits = rawLower.replace(/[,\s]/g, '');

  let email = str(obj.email, 254)?.toLowerCase() ?? null;
  if (email && !EMAIL_RE.test(email)) { dropped.push('email (invalid format)'); email = null; }
  if (email && !trusted && !rawLower.includes(email)) { dropped.push('email (not found in source text)'); email = null; }

  let domain = normalizeDomain(obj.company_domain);
  if (obj.company_domain && !domain) dropped.push('company_domain (invalid format)');
  const emailDomain = email ? email.split('@')[1] : null;
  if (domain && !trusted && domain !== emailDomain && !rawLower.includes(domain)) {
    dropped.push('company_domain (not found in source text)'); domain = null;
  }

  const grounded = (field, v) => {
    if (!v || trusted) return v;
    const t = tokens(v);
    if (t.length && !t.some((x) => rawLower.includes(x))) { dropped.push(`${field} (not found in source text)`); return null; }
    return v;
  };
  const contact_name = grounded('contact_name', str(obj.contact_name, 120));
  const company_name = grounded('company_name', str(obj.company_name, 160));

  let budget = str(obj.budget, 80);
  if (budget && !trusted) {
    const run = budget.replace(/[,\s]/g, '').match(/\d+(\.\d+)?/);
    if (!run || !rawDigits.includes(run[0])) { dropped.push('budget (not found in source text)'); budget = null; }
  }

  const value = {
    contact_name, email, company_name, company_domain: domain, intent, urgency, budget,
    summary: str(obj.summary, 400) || str(raw, 140) || '',
    confidence_score: conf,
  };
  value.missing_fields = computeMissing(value);
  return { ok: true, value, dropped };
}
