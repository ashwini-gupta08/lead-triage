import fs from 'node:fs';
import path from 'node:path';

// Tiny .env loader (no dotenv dependency). Real env vars always win.
const envPath = path.resolve('.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export const cfg = {
  port: num(process.env.PORT, 3000),
  dbPath: process.env.DB_PATH || './data/leads.db',
  llmBaseUrl: (process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/+$/, ''),
  llmKey: process.env.LLM_API_KEY || '',
  llmModel: process.env.LLM_MODEL || 'llama-3.3-70b-versatile',
  llmTimeoutMs: num(process.env.LLM_TIMEOUT_MS, 20000),
  defaultWebhook: process.env.DEFAULT_WEBHOOK_URL || '',
  rateLimitPerMin: num(process.env.RATE_LIMIT_PER_MIN, 60),
  maxRawText: 10000,
  maxBodyBytes: 100 * 1024,
  maxCsvBytes: 512 * 1024,
  maxCsvRows: 100,
  batchConcurrency: 3,
  confidenceThreshold: 0.75,
};
