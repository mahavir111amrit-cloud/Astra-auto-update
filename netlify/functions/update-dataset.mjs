// Netlify scheduled function (runs daily, configured in netlify.toml as "@daily").
// It runs the REAL build-live-dataset.mjs fetcher in a child process, then stores
// the generated JSON + TXT in Netlify Blobs. The dataset.mjs function serves it.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getStore } from '@netlify/blobs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, '../../build-live-dataset.mjs');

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

function openStore() {
  // In the Netlify runtime, getStore auto-detects site ID + token.
  // If you run locally, set NETLIFY_BLOBS_TOKEN (and SITE_ID is auto-provided on Netlify).
  return getStore('astra-dataset');
}

export default async function updateDataset() {
  const outDir = await mkdtemp(path.join(tmpdir(), 'astra-dataset-'));
  try {
    const logs = await runFetcher(outDir);
    const json = await readFile(path.join(outDir, 'astra-live-dataset.json'), 'utf8');
    const txt = await readFile(path.join(outDir, 'astra-live-dataset.txt'), 'utf8');
    const doc = JSON.parse(json);
    const store = openStore();
    await store.set('astra-live-dataset.json', json);
    await store.set('astra-live-dataset.txt', txt);
    await store.set('meta', JSON.stringify({
      updatedAt: doc.updatedAt,
      items: Array.isArray(doc.items) ? doc.items.length : 0
    }));
    console.log(`[astra] dataset updated: ${doc.items.length} items at ${doc.updatedAt}`);
    if (logs.stderr) console.log(logs.stderr.trim());
    return new Response(JSON.stringify({
      ok: true,
      updatedAt: doc.updatedAt,
      items: doc.items.length
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  } catch (err) {
    console.error('[astra] update-dataset failed:', err);
    return new Response(JSON.stringify({ ok: false, error: String(err && err.message || err) }), {
      status: 500,
      headers: { 'content-type': 'application/json' }
    });
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
