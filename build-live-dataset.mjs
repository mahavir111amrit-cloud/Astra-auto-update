#!/usr/bin/env node
// build-live-dataset.mjs — regenerate astra-live-dataset.json + .txt from real public sources.
// Node 18+ (built-in fetch). No API keys needed. Honest errors: failed sources are skipped and reported.
// Usage: node build-live-dataset.mjs [outDir]
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = process.argv[2]
  ? path.resolve(process.argv[2])
  : process.env.OUTPUT_DIR
    ? path.resolve(process.env.OUTPUT_DIR)
    : path.dirname(new URL(import.meta.url).pathname);
const MAX_ITEMS = Math.max(0, parseInt(process.env.MAX_ITEMS || '0', 10) || 0); // 0 = no limit (default behaviour)
const USER_AGENT = 'astra-reach-live-dataset/1.0 (+https://github.com/Panniantong/Agent-Reach)';
const MAX_TOTAL_CHARS = 245000;
const MAX_README_CHARS = 17500;
const MAX_HN_CHARS = 2400;
const MAX_WIKI_CHARS = 2600;

const REPOS = [
  'pytorch/pytorch',
  'huggingface/transformers',
  'vllm-project/vllm',
  'ggml-org/llama.cpp',
  'meta-llama/llama-models',
  'openai/openai-python',
  'Panniantong/Agent-Reach',
  'storytold/craft-anything',
  'ollama/ollama',
  'langchain-ai/langchain',
  'huggingface/datasets'
];
const WIKI_TITLES = [
  'Artificial intelligence',
  'PyTorch',
  'Transformer (deep learning architecture)',
  'Large language model',
  'Meta AI',
  'Llama (language model)'
];

const nowIso = () => new Date().toISOString();
const clean = (s) => String(s || '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, ' ').trim();
async function get(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeout || 20000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...(opts.headers || {}) }, signal: ctrl.signal });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text, contentType: r.headers.get('content-type') || '' };
  } catch (e) {
    return { ok: false, status: 0, error: e && e.name === 'AbortError' ? 'timeout' : (e && e.message) || String(e), text: '' };
  } finally { clearTimeout(t); }
}

const items = [];
const errors = [];
let totalChars = 0;
function addItem(item) {
  const text = clean(item.text);
  if (!text) return;
  const remaining = MAX_TOTAL_CHARS - totalChars;
  if (remaining < 200) return;
  const clipped = text.length > remaining ? text.slice(0, remaining) : text;
  items.push({ ...item, text: clipped });
  totalChars += clipped.length;
}

/* 1) GitHub READMEs (raw.githubusercontent.com is public and keyless; API metadata is optional) */
for (const repo of REPOS) {
  let meta = null;
  const api = await get('https://api.github.com/repos/' + repo, { headers: { Accept: 'application/vnd.github+json' } });
  if (api.ok) { try { meta = JSON.parse(api.text); } catch (e) {} }
  let readme = '', branchUsed = '';
  for (const branch of ['main', 'master']) {
    const raw = await get('https://raw.githubusercontent.com/' + repo + '/' + branch + '/README.md');
    if (raw.ok && raw.text.trim()) { readme = raw.text; branchUsed = branch; break; }
  }
  if (!readme) {
    errors.push('github ' + repo + ': README fetch failed' + (api.ok ? '' : ' (API HTTP ' + (api.status || api.error) + ')'));
    continue;
  }
  const header = meta
    ? meta.full_name + ' — ' + (meta.description || '') + '\nStars: ' + meta.stargazers_count + ' · Language: ' + (meta.language || 'n/a') + ' · License: ' + ((meta.license && meta.license.spdx_id) || 'n/a') + '\n\n'
    : repo + ' — README from raw.githubusercontent.com (' + branchUsed + ')\n\n';
  addItem({
    id: 'github:' + repo,
    source: 'github',
    title: repo + ' — ' + (meta && meta.description ? meta.description : 'README'),
    url: 'https://github.com/' + repo,
    text: header + readme.slice(0, MAX_README_CHARS),
    fetchedAt: nowIso()
  });
  console.error('fetched github ' + repo + ' (' + readme.length + ' chars readme)');
}

/* 2) Hacker News front page + newest stories via Algolia public API (new IDs accumulate daily) */
{
  const seenHn = new Set();
  const allHits = [];
  for (const ep of ['https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=8', 'https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=6']) {
    const r = await get(ep);
    if (!r.ok) { errors.push('hackernews ' + ep.split('?')[0].split('/').pop() + ': HTTP ' + (r.status || r.error)); continue; }
    let data = null; try { data = JSON.parse(r.text); } catch (e) { errors.push('hackernews: invalid JSON'); continue; }
    const hits = (data && Array.isArray(data.hits)) ? data.hits : [];
    hits.forEach(h => { if (h && h.objectID && !seenHn.has(h.objectID)) { seenHn.add(h.objectID); allHits.push(h); } });
  }
  {
    const hits = allHits;
    if (!hits.length) errors.push('hackernews: 0 hits');
    hits.slice(0, 14).forEach((h) => {
      const title = clean(h.title || '(untitled)');
      const body = stripHtml(h.story_text || '').slice(0, 900);
      const text = title + '\n' + (body ? body + '\n' : '') + 'Hacker News points: ' + (h.points || 0) + ' · comments: ' + (h.num_comments || 0) + ' · author: ' + (h.author || 'unknown');
      addItem({
        id: 'hn:' + h.objectID,
        source: 'hackernews',
        title,
        url: h.url || ('https://news.ycombinator.com/item?id=' + h.objectID),
        text: text.slice(0, MAX_HN_CHARS),
        fetchedAt: nowIso()
      });
    });
    console.error('fetched hackernews ' + hits.length + ' stories (front page + newest)');
  }
}

/* 3) Wikipedia summaries via REST API */
for (const title of WIKI_TITLES) {
  const r = await get('https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.replace(/ /g, '_')));
  if (!r.ok) { errors.push('wikipedia ' + title + ': HTTP ' + (r.status || r.error)); continue; }
  let d = null; try { d = JSON.parse(r.text); } catch (e) { errors.push('wikipedia ' + title + ': invalid JSON'); continue; }
  const extract = clean(d.extract || '');
  if (!extract) { errors.push('wikipedia ' + title + ': empty extract'); continue; }
  addItem({
    id: 'wiki:' + (d.pageid || title),
    source: 'wikipedia',
    title: d.title || title,
    url: (d.content_urls && d.content_urls.desktop && d.content_urls.desktop.page) || ('https://en.wikipedia.org/wiki/' + encodeURIComponent(title.replace(/ /g, '_'))),
    text: extract.slice(0, MAX_WIKI_CHARS),
    fetchedAt: nowIso()
  });
  console.error('fetched wikipedia ' + title);
}

/* 4) Merge with the existing dataset: keep all old items, add new ones, update same-id entries */
let oldItems = [];
try {
  const prev = JSON.parse(await readFile(path.join(OUT_DIR, 'astra-live-dataset.json'), 'utf8'));
  if (prev && Array.isArray(prev.items)) oldItems = prev.items.filter(x => x && typeof x === 'object' && x.id && x.text);
} catch (e) { /* first run: no old dataset */ }
const byId = new Map();
for (const it of oldItems) byId.set(it.id, it);
let added = 0, updated = 0;
for (const it of items) {
  if (byId.has(it.id)) { byId.set(it.id, { ...byId.get(it.id), ...it }); updated++; }
  else { byId.set(it.id, it); added++; }
}
let merged = Array.from(byId.values());
/* keep old items first (oldest preserved), newest appended; enforce ~245KB text cap by trimming only if far over */
let used = 0; const kept = [];
for (const it of merged) {
  const len = String(it.text || '').length;
  if (used + len > MAX_TOTAL_CHARS && kept.length >= 12) continue;
  kept.push(it); used += len;
}
merged = kept;
if (MAX_ITEMS > 0 && merged.length > MAX_ITEMS) merged = merged.slice(-MAX_ITEMS);
const doc = { version: 1, updatedAt: nowIso(), generator: 'astra-reach', items: merged };
const json = JSON.stringify(doc, null, 2);
await writeFile(path.join(OUT_DIR, 'astra-live-dataset.json'), json, 'utf8');
const txt = [
  'ASTRA LIVE DATASET — generated by astra-reach',
  'version: ' + doc.version,
  'updatedAt: ' + doc.updatedAt,
  'items: ' + merged.length + ' · chars: ' + used + ' · new this run: ' + added + ' · updated: ' + updated,
  ''
].concat(merged.map((it, i) => '[' + (i + 1) + '] ' + it.source + ' | ' + it.title + '\nURL: ' + it.url + '\nFetched: ' + it.fetchedAt + '\n\n' + it.text + '\n\n' + '='.repeat(72) + '\n')).join('\n');
await writeFile(path.join(OUT_DIR, 'astra-live-dataset.txt'), txt, 'utf8');
console.log('wrote astra-live-dataset.json (' + Buffer.byteLength(json) + ' bytes, ' + merged.length + ' items, ' + used + ' chars; new=' + added + ', updated=' + updated + ', keptOld=' + (oldItems.length) + ') and astra-live-dataset.txt (' + Buffer.byteLength(txt) + ' bytes)');
if (errors.length) console.log('skipped/errors:\n- ' + errors.join('\n- '));

/* --loop: keep running and refresh once every 24h (old items are kept, new items appended) */
if (process.argv.includes('--loop')) {
  const DAY = 24 * 60 * 60 * 1000;
  console.log('daily auto-update mode: next run in 24h (Ctrl+C to stop)');
  setInterval(() => {
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(process.execPath, [new URL(import.meta.url).pathname, ...(process.argv[2] && !process.argv[2].startsWith('--') ? [process.argv[2]] : [])], { stdio: 'inherit' });
      child.on('exit', () => {});
    });
  }, DAY);
}
