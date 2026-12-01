import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DB_PATH = ':memory:';
const { route } = await import('../lib/route.js');
const { validateExtraction } = await import('../lib/validate.js');
const { isPrivateIp, assertPublicUrl } = await import('../lib/ssrf.js');
const { parseCsv, parseLeadsCsv, toCsv } = await import('../lib/csv.js');

const ex = (o = {}) => ({ contact_name: 'N', email: 'n@co.com', company_name: 'Co', company_domain: 'co.com', intent: 'SALES', urgency: 'HIGH', budget: null, summary: 's', confidence_score: 0.9, missing_fields: [], ...o });
const en = (o = {}) => ({ domain_valid: true, is_free_email: false, website_live: true, website_status_code: 200, enrichment_errors: [], ...o });

test('route: auto-qualified for verified sales lead', () => assert.equal(route(ex(), en()).status, 'AUTO_QUALIFIED'));
test('route: spam rejected', () => assert.equal(route(ex({ intent: 'SPAM' }), en()).status, 'REJECTED'));
test('route: gibberish (UNKNOWN, low conf, no email) rejected', () => assert.equal(route(ex({ intent: 'UNKNOWN', confidence_score: 0.1, email: null }), en()).status, 'REJECTED'));
test('route: free email -> review (even with high confidence)', () => assert.equal(route(ex({ email: 'x@gmail.com' }), en({ is_free_email: true, website_live: false })).status, 'NEEDS_REVIEW'));
test('route: support -> review', () => assert.equal(route(ex({ intent: 'SUPPORT' }), en()).status, 'NEEDS_REVIEW'));
test('route: low confidence -> review', () => assert.equal(route(ex({ confidence_score: 0.74 }), en()).status, 'NEEDS_REVIEW'));
test('route: boundary 0.75 qualifies', () => assert.equal(route(ex({ confidence_score: 0.75 }), en()).status, 'AUTO_QUALIFIED'));
test('route: no email -> review', () => assert.equal(route(ex({ email: null }), en()).status, 'NEEDS_REVIEW'));
test('route: failed enrichment -> review', () => assert.equal(route(ex(), en({ domain_valid: false, website_live: false })).status, 'NEEDS_REVIEW'));
test('route: business email ok but site dead still qualifies', () => assert.equal(route(ex(), en({ website_live: false })).status, 'AUTO_QUALIFIED'));
test('route: llm failure -> review regardless', () => assert.equal(route(ex({ intent: 'SPAM' }), en(), { llm_failed: true, error: 'x' }).status, 'NEEDS_REVIEW'));

const RAW = 'Hi I am Rohan from Acme Logistics (rohan@acmelogistics.io) budget $8k';
test('validate: grounds fields and nulls hallucinations', () => {
  const r = validateExtraction({ intent: 'sales', confidence_score: 0.9, email: 'ceo@made-up.com', contact_name: 'Rohan', company_name: 'Zeta Corp', budget: '$99,000', company_domain: 'acmelogistics.io' }, RAW);
  assert.ok(r.ok);
  assert.equal(r.value.email, null); assert.equal(r.value.company_name, null); assert.equal(r.value.budget, null);
  assert.equal(r.value.contact_name, 'Rohan'); assert.equal(r.value.company_domain, 'acmelogistics.io'); assert.equal(r.value.intent, 'SALES');
  assert.deepEqual(r.value.missing_fields, ['email', 'company_name', 'budget']);
});
test('validate: rejects bad enum / missing confidence / non-object', () => {
  assert.equal(validateExtraction({ intent: 'MAYBE', confidence_score: 1 }, RAW).ok, false);
  assert.equal(validateExtraction({ intent: 'SALES' }, RAW).ok, false);
  assert.equal(validateExtraction('nope', RAW).ok, false);
  assert.equal(validateExtraction([], RAW).ok, false);
});
test('validate: clamps and normalises confidence', () => {
  assert.equal(validateExtraction({ intent: 'SALES', confidence_score: 85 }, RAW).value.confidence_score, 0.85);
  assert.equal(validateExtraction({ intent: 'SALES', confidence_score: -3 }, RAW).value.confidence_score, 0);
});
test('validate: "null"/"N/A" strings become null', () => {
  const r = validateExtraction({ intent: 'SALES', confidence_score: 0.5, contact_name: 'N/A', budget: 'null' }, RAW);
  assert.equal(r.value.contact_name, null); assert.equal(r.value.budget, null);
});

test('ssrf: private ranges', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.16.5.5', '172.31.255.255', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111']) assert.ok(!isPrivateIp(ip), ip);
});
test('ssrf: blocks bad URLs before any request', async () => {
  for (const u of ['http://localhost/', 'http://127.0.0.1:8080/', 'http://169.254.169.254/latest/meta-data', 'file:///etc/passwd', 'ftp://x.com', 'http://user:pw@example.com', 'http://[::1]/', 'http://example.com:22/', 'http://foo.internal/', 'not a url'])
    await assert.rejects(assertPublicUrl(u), undefined, u);
});

test('csv: quotes, commas, newlines, CRLF, BOM', () => {
  const { rows } = parseCsv('\uFEFFsource,raw_text\r\nemail,"Hi, ""Bob""\nline2"\r\ndm,plain\r\n');
  assert.deepEqual(rows, [['source', 'raw_text'], ['email', 'Hi, "Bob"\nline2'], ['dm', 'plain']]);
});
test('csv: header validation and per-row isolation', () => {
  assert.match(parseLeadsCsv('a,b\n1,2').error, /Missing required/);
  assert.match(parseLeadsCsv('').error, /empty/);
  const r = parseLeadsCsv('source,raw_text,external_id\nemail,hello,1\nbogus,hello,2\ndm,,3\nemail,a,b,c,d\nform,"ok",4');
  assert.deepEqual(r.rows.map((x) => !!x.error), [false, true, true, true, false]);
});
test('csv export neutralises formula injection', () => assert.equal(toCsv(['a'], [{ a: '=HYPERLINK("x")' }]).split('\r\n')[1], `"'=HYPERLINK(""x"")"`));
