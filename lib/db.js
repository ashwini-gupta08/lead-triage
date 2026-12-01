import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';

if (cfg.dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(cfg.dbPath)), { recursive: true });
const db = new DatabaseSync(cfg.dbPath);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS leads (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    external_id TEXT,
    raw_text TEXT NOT NULL,
    dedup_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    extracted TEXT,
    enrichment TEXT,
    routing_reason TEXT,
    trace TEXT,
    webhook_status TEXT,
    webhook_log TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status, created_at);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`);

const JSON_COLS = ['extracted', 'enrichment', 'trace', 'webhook_log'];
const COLS = ['id', 'source', 'external_id', 'raw_text', 'dedup_hash', 'status', 'extracted', 'enrichment',
  'routing_reason', 'trace', 'webhook_status', 'webhook_log', 'created_at', 'updated_at'];

function hydrate(r) {
  if (!r) return null;
  const o = { ...r };
  for (const c of JSON_COLS) o[c] = o[c] ? JSON.parse(o[c]) : null;
  return o;
}
const ser = (k, v) => (JSON_COLS.includes(k) && v != null ? JSON.stringify(v) : v ?? null);

export function insertLead(lead) {
  const now = new Date().toISOString();
  const l = { created_at: now, updated_at: now, webhook_status: null, webhook_log: [], ...lead };
  db.prepare(`INSERT INTO leads (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`)
    .run(...COLS.map((c) => ser(c, l[c])));
  return getLead(l.id);
}
export function updateLead(id, patch) {
  const keys = Object.keys(patch).filter((k) => COLS.includes(k) && k !== 'id');
  const set = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
  db.prepare(`UPDATE leads SET ${set} WHERE id = ?`)
    .run(...keys.map((k) => ser(k, patch[k])), new Date().toISOString(), id);
  return getLead(id);
}
export const getLead = (id) => hydrate(db.prepare('SELECT * FROM leads WHERE id = ?').get(id));
export const findByHash = (h) => hydrate(db.prepare('SELECT * FROM leads WHERE dedup_hash = ?').get(h));

export function listLeads({ status, q, limit = 500 } = {}) {
  const where = [], args = [];
  if (status && status !== 'ALL') { where.push('status = ?'); args.push(status); }
  if (q) { where.push('(raw_text LIKE ? OR extracted LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  const sql = `SELECT * FROM leads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`;
  return db.prepare(sql).all(...args, limit).map(hydrate);
}
export function counts() {
  const out = { ALL: 0, AUTO_QUALIFIED: 0, NEEDS_REVIEW: 0, APPROVED: 0, REJECTED: 0 };
  for (const r of db.prepare('SELECT status, COUNT(*) n FROM leads GROUP BY status').all()) {
    out[r.status] = r.n; out.ALL += r.n;
  }
  return out;
}
export function getSetting(key) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : null;
}
export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}
