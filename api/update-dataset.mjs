// Vercel cron endpoint: runs daily at 03:00 UTC (see vercel.json).
// Runs the REAL build-live-dataset.mjs fetcher, then optionally persists the feed
// in Upstash Redis (REST API) when UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
// are set. GET returns the stored (or freshly generated) feed with CORS.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, '../build-live-dataset.mjs');
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KEY = process.env.ASTRA_DATASET_KEY || 'astra:live-dataset';

export const config = { maxDuration: 60 };

function runFetcher(outDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, outDir], {
      env: { ...process.env, OUTPUT_DIR: outDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('exit', code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`build-live-dataset.mjs exited with ${code}\n${stderr}\n${stdout}`));
    });
  });
}

async function redis(command, ...args) {
  const res = await fetch(`${REDIS_URL.replace(/\/$/, '')}/${command}/${args.map(encodeURIComponent).join('/')}`, {
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
  });
  if (!res.ok) throw new Error(`Upstash ${command} failed: HTTP ${res.status}`);
  return res.json();
}

async function generateDataset() {
  const outDir = await mkdtemp(path.join(tmpdir(), 'astra-dataset-'));
  try {
    await runFetcher(outDir);
    const json = await readFile(path.join(outDir, 'astra-live-dataset.json'), 'utf8');
    return json;
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

export default async function handler(req, res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const hasRedis = Boolean(REDIS_URL && REDIS_TOKEN);
  try {
    // On GET with Upstash configured, serve the stored dataset without regenerating.
    if (req.method === 'GET' && hasRedis) {
      const stored = await redis('get', KEY);
      if (stored && stored.result) {
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('cache-control', 'public, max-age=300');
        return res.status(200).send(stored.result);
      }
    }

    // Cron (GET) or manual POST: regenerate using the real fetcher.
    const json = await generateDataset();
    const doc = JSON.parse(json);
    if (hasRedis) {
      await redis('set', KEY, json);
    }
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'public, max-age=300');
    if (req.method === 'GET') return res.status(200).send(json);
    return res.status(200).json({
      ok: true,
      updatedAt: doc.updatedAt,
      items: Array.isArray(doc.items) ? doc.items.length : 0,
      stored: hasRedis
    });
  } catch (err) {
    console.error('[astra] update-dataset failed:', err);
    return res.status(500).json({ ok: false, error: String(err && err.message || err) });
  }
}
