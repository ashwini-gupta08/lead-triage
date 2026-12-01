import { SOURCES } from './pipeline.js';
import { cfg } from './config.js';

/** RFC-4180-ish parser: quoted fields, escaped quotes, embedded commas/newlines, CRLF, BOM. */
export function parseCsv(text) {
  const rows = []; let row = [], f = '', q = false, i = 0;
  text = text.replace(/^\uFEFF/, '');
  for (; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"' && f === '') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); f = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else f += c;
  }
  if (q) return { rows, unterminatedQuote: true };
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return { rows };
}

/** @returns {{error?:string, rows?:Array}}  Per-row errors are attached to rows, never thrown. */
export function parseLeadsCsv(text) {
  if (typeof text !== 'string' || !text.trim()) return { error: 'CSV is empty' };
  const { rows, unterminatedQuote } = parseCsv(text);
  if (!rows.length) return { error: 'CSV has no rows' };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = { source: header.indexOf('source'), raw_text: header.indexOf('raw_text'), external_id: header.indexOf('external_id') };
  const missing = ['source', 'raw_text'].filter((k) => idx[k] === -1);
  if (missing.length) return { error: `Missing required column(s): ${missing.join(', ')}. Expected header: source,raw_text[,external_id]` };
  const body = rows.slice(1);
  if (!body.length) return { error: 'CSV has a header but no data rows' };
  if (body.length > cfg.maxCsvRows) return { error: `Too many rows (${body.length}); limit is ${cfg.maxCsvRows} per upload` };

  const out = body.map((r, n) => {
    const row = { line: n + 2, source: null, raw_text: null, external_id: null, error: null };
    if (unterminatedQuote && n === body.length - 1) { row.error = 'Malformed row: unterminated quote'; return row; }
    if (r.length !== header.length) { row.error = `Malformed row: expected ${header.length} columns, found ${r.length}`; return row; }
    row.source = (r[idx.source] || '').trim().toLowerCase();
    row.raw_text = r[idx.raw_text] ?? '';
    row.external_id = idx.external_id >= 0 ? (r[idx.external_id] || '').trim().slice(0, 100) || null : null;
    if (!SOURCES.includes(row.source)) row.error = `Invalid source "${row.source}" (allowed: ${SOURCES.join(', ')})`;
    else if (!row.raw_text.trim()) row.error = 'raw_text is empty';
    else if (row.raw_text.length > cfg.maxRawText) row.error = `raw_text exceeds ${cfg.maxRawText} characters`;
    return row;
  });
  return { rows: out };
}

const CSV_INJECTION = /^[=+\-@\t\r]/;
export function toCsv(headers, records) {
  const cell = (v) => {
    let s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (CSV_INJECTION.test(s)) s = "'" + s; // neutralise spreadsheet formula injection
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(','), ...records.map((r) => headers.map((h) => cell(r[h])).join(','))].join('\r\n');
}
