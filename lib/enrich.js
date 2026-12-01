import dns from 'node:dns/promises';
import { assertPublicUrl } from './ssrf.js';
import { normalizeDomain } from './validate.js';

export const FREE_EMAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.in', 'yahoo.co.in', 'ymail.com', 'outlook.com',
  'hotmail.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'mail.com',
  'gmx.com', 'zoho.com', 'yandex.com', 'rediffmail.com', 'rocketmail.com']);

const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), ms))]);

async function checkDomain(domain) {
  try {
    const mx = await withTimeout(dns.resolveMx(domain), 4000, 'MX lookup');
    if (mx.length) return { valid: true, via: 'MX' };
  } catch (e) { if (/timed out/.test(e.message)) throw e; }
  try {
    const a = await withTimeout(dns.resolve4(domain), 4000, 'A lookup');
    if (a.length) return { valid: true, via: 'A' };
  } catch (e) { if (/timed out/.test(e.message)) throw e; }
  return { valid: false };
}

async function fetchPage(startUrl) {
  let url = startUrl;
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicUrl(url); // re-validated on every redirect hop
    const res = await fetch(url, {
      redirect: 'manual', signal: AbortSignal.timeout(5000),
      headers: { 'user-agent': 'LeadTriageBot/1.0 (+enrichment)', accept: 'text/html,*/*;q=0.5' },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel().catch(() => {});
      url = new URL(res.headers.get('location'), url).toString();
      continue;
    }
    let title = null;
    if (res.body && /html/i.test(res.headers.get('content-type') || '')) {
      const reader = res.body.getReader();
      let buf = '', size = 0;
      const dec = new TextDecoder();
      while (size < 65536) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length; buf += dec.decode(value, { stream: true });
        if (/<\/title>/i.test(buf)) break;
      }
      await reader.cancel().catch(() => {});
      const m = buf.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (m) title = m[1].replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim().slice(0, 200) || null;
    } else await res.body?.cancel().catch(() => {});
    return { status: res.status, title, finalUrl: url };
  }
  throw new Error('too many redirects');
}

/** Live DNS + HTTP enrichment. Never throws; failures are recorded in enrichment_errors. */
export async function enrich(ex) {
  const out = {
    domain_valid: false, is_free_email: false, website_live: false, website_status_code: null,
    website_title: null, checked_domain: null, website_url: null, enrichment_errors: [],
  };
  const err = (m) => out.enrichment_errors.push(m);

  const emailDomain = ex.email ? ex.email.split('@')[1]?.toLowerCase() : null;
  out.is_free_email = !!emailDomain && FREE_EMAIL.has(emailDomain);

  const dnsTarget = emailDomain || normalizeDomain(ex.company_domain);
  out.checked_domain = dnsTarget;
  if (!dnsTarget) err('no email or domain available to verify');
  else {
    try {
      const r = await checkDomain(dnsTarget);
      out.domain_valid = r.valid;
      if (!r.valid) err(`DNS: ${dnsTarget} has no MX or A records`);
    } catch (e) { err(`DNS: ${e.message}`); }
  }

  const site = normalizeDomain(ex.company_domain) || (emailDomain && !out.is_free_email ? emailDomain : null);
  if (!site) err('website: no company domain to check');
  else {
    let lastErr = null;
    for (const scheme of ['https', 'http']) {
      try {
        const r = await fetchPage(`${scheme}://${site}`);
        out.website_status_code = r.status; out.website_title = r.title; out.website_url = r.finalUrl;
        out.website_live = r.status >= 200 && r.status < 400;
        if (!out.website_live) err(`website: ${site} returned HTTP ${r.status}`);
        lastErr = null; break;
      } catch (e) {
        lastErr = e.name === 'TimeoutError' ? 'request timed out after 5s' : (e.cause?.code || e.message);
        if (/^blocked/.test(lastErr)) break; // never downgrade to http after an SSRF block
      }
    }
    if (lastErr) err(`website: ${site} unreachable (${lastErr})`);
  }
  return out;
}
