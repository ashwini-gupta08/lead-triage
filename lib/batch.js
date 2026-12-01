import crypto from 'node:crypto';
import { processLead } from './pipeline.js';
import { cfg } from './config.js';

const batches = new Map();

export function startBatch(rows) {
  const id = 'b_' + crypto.randomBytes(5).toString('hex');
  const items = rows.map((r) => ({
    line: r.line, external_id: r.external_id,
    status: r.error ? 'failed' : 'queued', error: r.error || null, lead_id: null, lead_status: null, duplicate: false,
  }));
  const batch = { id, created: Date.now(), total: items.length, items, finished: false };
  batches.set(id, batch);
  for (const [k, b] of batches) if (Date.now() - b.created > 3600_000) batches.delete(k); // GC after 1h

  // Bounded worker pool: at most `batchConcurrency` rows in flight => bounded LLM/DNS/HTTP pressure.
  const queue = rows.map((r, i) => i).filter((i) => !rows[i].error);
  const worker = async () => {
    while (queue.length) {
      const i = queue.shift(), item = items[i], row = rows[i];
      item.status = 'processing';
      try {
        const { lead, duplicate } = await processLead({ source: row.source, raw_text: row.raw_text, external_id: row.external_id });
        Object.assign(item, { status: duplicate ? 'duplicate' : 'done', lead_id: lead.id, lead_status: lead.status, duplicate });
      } catch (e) {
        Object.assign(item, { status: 'failed', error: `Unexpected error: ${e.message}` }); // isolate; keep going
      }
    }
  };
  Promise.all(Array.from({ length: cfg.batchConcurrency }, worker)).finally(() => { batch.finished = true; });
  return batch;
}

export function getBatch(id) {
  const b = batches.get(id);
  if (!b) return null;
  const c = { queued: 0, processing: 0, done: 0, duplicate: 0, failed: 0 };
  for (const it of b.items) c[it.status]++;
  return { batch_id: b.id, total: b.total, finished: b.finished, counts: c, items: b.items };
}
