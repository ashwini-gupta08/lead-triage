import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// ---- mock OpenAI-compatible LLM, scripted by markers in the lead text
const calls = {};
const mock = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  const text = JSON.parse(b).messages.at(-1).content;
  const key = (text.match(/MARK_(\w+)/) || [])[1] || 'default';
  calls[key] = (calls[key] || 0) + 1;
  const reply = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: typeof obj === 'string' ? obj : JSON.stringify(obj) } }] })); };
  if (key === 'FLAKY' && calls[key] === 1) return reply('Sure! here is some prose, not JSON');
  if (key === 'BROKEN') return reply('{"intent": "SALES", "confidence_score": ');
  if (key === 'RATE' && calls[key] === 1) { res.writeHead(429, { 'retry-after': '0' }); return res.end('{}'); }
  if (key === 'SPAM' || /BUY CHEAP/.test(text)) return reply({ intent: 'SPAM', urgency: 'LOW', summary: 'Follower spam', confidence_score: 0.98 });
  if (key === 'LOCAL') return reply({ contact_name: 'Eve', email: 'eve@localhost.localdomain', company_domain: 'localhost', intent: 'SALES', urgency: 'HIGH', summary: 'x', confidence_score: 0.95 });
  if (key === 'HALLU') return reply({ contact_name: 'Ann', email: 'ann@invented.com', company_name: 'Invented Inc', intent: 'SALES', urgency: 'LOW', summary: 'x', confidence_score: 0.9 });
  return reply({ contact_name: 'Neha', email: 'neha@freightpulse.com', company_name: 'FreightPulse', company_domain: 'freightpulse.com', intent: 'SALES', urgency: 'HIGH', budget: null, summary: 'Wants a call about WhatsApp orders', confidence_score: 0.9 });
});
await new Promise((r) => mock.listen(0, r));
process.env.DB_PATH = ':memory:';
process.env.LLM_API_KEY = 'test';
process.env.LLM_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
process.env.RATE_LIMIT_PER_MIN = '10000';
const { createApp } = await import('../server.js');
const app = createApp();
await new Promise((r) => app.listen(0, r));
const base = `http://127.0.0.1:${app.address().port}`;
const post = (p, body, raw) => fetch(base + p, { method: 'POST', headers: { 'content-type': raw ? 'text/csv' : 'application/json' }, body: raw ? body : JSON.stringify(body) });
after(() => { app.close(); mock.close(); });

test('400s for missing / empty / non-string raw_text', async () => {
  for (const body of [{}, { raw_text: '' }, { raw_text: '   ' }, { raw_text: 42 }, { raw_text: null }, { raw_text: ['a'] }, []]) {
    const r = await post('/api/ingest', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok((await r.json()).message);
  }
  assert.equal((await post('/api/ingest', { raw_text: 'x', source: 'carrier-pigeon' })).status, 400);
});

test('spam is REJECTED', async () => {
  const r = await post('/api/ingest', { source: 'form', raw_text: 'BUY CHEAP FOLLOWERS NOW CLICK HERE!!!' });
  assert.equal(r.status, 201);
  assert.equal((await r.json()).status, 'REJECTED');
});

test('response shape + live enrichment degrades gracefully when DNS/HTTP unavailable', async () => {
  const r = await (await post('/api/ingest', { source: 'email', raw_text: 'fwd: hi, Neha here, FreightPulse (freightpulse.com) neha@freightpulse.com want a call' })).json();
  for (const k of ['lead_id', 'status', 'extracted', 'enrichment', 'routing_reason']) assert.ok(k in r, k);
  assert.ok(Array.isArray(r.extracted.missing_fields)); assert.ok(Array.isArray(r.enrichment.enrichment_errors));
  assert.ok(['AUTO_QUALIFIED', 'NEEDS_REVIEW'].includes(r.status)); // depends on sandbox network
});

test('hallucinated email/company are nulled and listed in missing_fields', async () => {
  const r = await (await post('/api/ingest', { raw_text: 'MARK_HALLU hi it is Ann, call me' })).json();
  assert.equal(r.extracted.email, null); assert.equal(r.extracted.company_name, null);
  assert.ok(r.extracted.missing_fields.includes('email'));
  assert.equal(r.status, 'NEEDS_REVIEW');
});

test('LLM returns prose first -> retried and recovered', async () => {
  const r = await (await post('/api/ingest', { raw_text: 'MARK_FLAKY neha@freightpulse.com FreightPulse' })).json();
  assert.equal(r.extracted.intent, 'SALES'); assert.equal(calls.FLAKY, 2);
});
test('LLM 429 -> backoff retry recovers', async () => {
  const r = await (await post('/api/ingest', { raw_text: 'MARK_RATE hello neha@freightpulse.com' })).json();
  assert.equal(r.extracted.intent, 'SALES'); assert.equal(calls.RATE, 2);
});
test('LLM permanently broken JSON -> lead kept as NEEDS_REVIEW, not dropped', async () => {
  const r = await (await post('/api/ingest', { raw_text: 'MARK_BROKEN contact bob@bobco.com' })).json();
  assert.equal(r.status, 'NEEDS_REVIEW'); assert.match(r.routing_reason, /LLM extraction failed/);
  assert.equal(r.extracted.email, 'bob@bobco.com'); // regex fallback salvaged the email
  const lead = await (await fetch(`${base}/api/leads/${r.lead_id}`)).json();
  assert.equal(lead.trace.find((t) => t.step === 'llm_extraction').attempts.length, 3);
});

test('SSRF: localhost company domain is blocked and recorded, pipeline completes', async () => {
  const r = await (await post('/api/ingest', { raw_text: 'MARK_LOCAL eve@localhost.localdomain site localhost' })).json();
  assert.equal(r.status, 'NEEDS_REVIEW');
  assert.ok(r.enrichment.enrichment_errors.length > 0);
  assert.equal(r.enrichment.website_live, false);
});

test('dedup: same lead twice (whitespace/case differences) returns existing lead', async () => {
  const a = await post('/api/ingest', { source: 'dm', raw_text: 'MARK_D1 Hello there' });
  const b = await post('/api/ingest', { source: 'dm', raw_text: '  mark_d1   HELLO   there ' });
  const ja = await a.json(), jb = await b.json();
  assert.equal(a.status, 201); assert.equal(b.status, 200);
  assert.equal(ja.lead_id, jb.lead_id); assert.equal(jb.duplicate, true);
  const c = await (await post('/api/ingest', { source: 'email', raw_text: 'MARK_D1 Hello there' })).json();
  assert.notEqual(c.lead_id, ja.lead_id); // different source = different lead
});
test('dedup: concurrent identical submissions collapse to one LLM run', async () => {
  const rs = await Promise.all(Array.from({ length: 5 }, () => post('/api/ingest', { raw_text: 'MARK_CONC hello concurrent' }).then((r) => r.json())));
  assert.equal(new Set(rs.map((r) => r.lead_id)).size, 1); assert.equal(calls.CONC, 1);
});

test('CSV batch: bad rows isolated, good rows processed, progress pollable', async () => {
  const csv = 'source,raw_text,external_id\nemail,"Hi, I\'m Aarav from Northstar (northstar.ai) aarav@northstar.ai",r1\nform,BUY CHEAP FOLLOWERS NOW,r2\nbogus,hello,r3\ndm,,r4\nemail,"a,b,c,d",x,y,z\nemail,"MARK_D1 Hello there",r6\ndm,"billing bug MARK_SUP",r7';
  const r = await post('/api/upload', csv, true);
  assert.equal(r.status, 202);
  const { batch_id } = await r.json();
  let b;
  for (let i = 0; i < 100; i++) { b = await (await fetch(`${base}/api/batches/${batch_id}`)).json(); if (b.finished) break; await new Promise((x) => setTimeout(x, 100)); }
  assert.ok(b.finished); assert.equal(b.total, 7);
  assert.deepEqual(b.items.map((i) => i.status), ['done', 'done', 'failed', 'failed', 'failed', 'duplicate', 'done']);
  assert.equal(b.items[1].lead_status, 'REJECTED');
});
test('CSV: bad header -> 400 with clear message', async () => {
  const r = await post('/api/upload', 'a,b\n1,2', true);
  assert.equal(r.status, 400); assert.match((await r.json()).message, /raw_text/);
});

test('review flow: edit, approve triggers webhook (blocked private URL rejected in settings)', async () => {
  const bad = await fetch(base + '/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ webhook_url: 'http://127.0.0.1:9/x' }) });
  assert.equal(bad.status, 400);
  const lead = await (await post('/api/ingest', { raw_text: 'MARK_REV hi neha@freightpulse.com' })).json();
  const id = lead.lead_id;
  const edit = await fetch(`${base}/api/leads/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ extracted: { company_name: 'Edited Co', intent: 'PARTNERSHIP' } }) });
  const e = await edit.json();
  if (lead.status === 'NEEDS_REVIEW') { assert.equal(e.extracted.company_name, 'Edited Co'); assert.equal(e.extracted.intent, 'PARTNERSHIP'); }
  const ap = await fetch(`${base}/api/leads/${id}/approve`, { method: 'POST' });
  if (lead.status === 'NEEDS_REVIEW') {
    const a = await ap.json();
    assert.equal(a.status, 'APPROVED'); assert.equal(a.webhook_status, 'NOT_SENT'); // no URL configured
    assert.equal((await fetch(`${base}/api/leads/${id}/approve`, { method: 'POST' })).status, 409);
  }
});

test('list/filter/export', async () => {
  const all = await (await fetch(`${base}/api/leads`)).json();
  assert.ok(all.counts.ALL >= 5);
  const rej = await (await fetch(`${base}/api/leads?status=REJECTED`)).json();
  assert.ok(rej.leads.every((l) => l.status === 'REJECTED'));
  const csv = await (await fetch(`${base}/api/export.csv?status=REJECTED`)).text();
  assert.equal(csv.split('\r\n').length, rej.leads.length + 1);
  assert.equal((await fetch(`${base}/api/leads?status=NOPE`)).status, 400);
});

test('static: index served, path traversal blocked', async () => {
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/..%2fserver.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e/server.js')).status, 404);
});
