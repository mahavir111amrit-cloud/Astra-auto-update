#!/usr/bin/env node
// llm-augment.mjs — real LLM data augmentation for the Astra live dataset.
// Reads astra-live-dataset.json, asks configured providers (Gemini / OpenAI / NVIDIA)
// for grounded {q,a} training pairs on selected dataset items, validates JSON strictly,
// deduplicates, marks source as "llm:<provider>", and writes astra-live-dataset.json.
// API keys come ONLY from env vars: GEMINI_API_KEY, OPENAI_API_KEY, NVIDIA_API_KEY.
// No key => honest skip (exit 0, dataset untouched).
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PROVIDER_ORDER = ['gemini', 'openai', 'nvidia'];

const PROVIDER_CONFIG = {
  gemini: {
    envKey: 'GEMINI_API_KEY',
    modelEnv: 'GEMINI_MODEL',
    defaultModel: 'gemini-2.0-flash',
    endpoint(model) {
      const m = String(model || '').replace(/^models\//, '');
      return 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(m) + ':generateContent';
    }
  },
  openai: {
    envKey: 'OPENAI_API_KEY',
    modelEnv: 'OPENAI_MODEL',
    defaultModel: 'gpt-4o-mini',
    endpoint() { return 'https://api.openai.com/v1/chat/completions'; }
  },
  nvidia: {
    envKey: 'NVIDIA_API_KEY',
    modelEnv: 'NVIDIA_MODEL',
    defaultModel: 'meta/llama-3.1-8b-instruct',
    endpoint() { return 'https://integrate.api.nvidia.com/v1/chat/completions'; }
  }
};

function sanitize(text, key) {
  let s = String(text == null ? '' : text);
  if (key) {
    const k = String(key);
    if (k.length >= 4) {
      s = s.split(k).join('[redacted]');
      try {
        const e = encodeURIComponent(k);
        if (e !== k) s = s.split(e).join('[redacted]');
      } catch (err) {}
    }
  }
  return s;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dataset' && argv[i + 1]) out.dataset = argv[++i];
    else if (a === '--max-items' && argv[i + 1]) out.maxItems = argv[++i];
    else if (a === '--pairs-per-item' && argv[i + 1]) out.pairsPerItem = argv[++i];
    else if (a === '--provider' && argv[i + 1]) out.provider = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

export function resolveOptions(opts = {}) {
  const env = opts.env || process.env;
  const rawProvider = String(opts.provider != null ? opts.provider : (env.AUGMENT_PROVIDER || 'all')).trim().toLowerCase();
  let selected;
  if (!rawProvider || rawProvider === 'all') selected = PROVIDER_ORDER.slice();
  else if (PROVIDER_ORDER.indexOf(rawProvider) >= 0) selected = [rawProvider];
  else selected = [];
  const maxItems = Math.max(1, Math.min(50, parseInt(opts.maxItems != null ? opts.maxItems : (env.MAX_ITEMS || '5'), 10) || 5));
  const pairsPerItem = Math.max(1, Math.min(10, parseInt(opts.pairsPerItem != null ? opts.pairsPerItem : (env.PAIRS_PER_ITEM || '2'), 10) || 2));
  const maxPairsTotal = Math.max(1, Math.min(200, parseInt(env.MAX_PAIRS_TOTAL || '30', 10) || 30));
  const maxAugmented = Math.max(1, Math.min(500, parseInt(env.LLM_MAX_AUGMENTED || '60', 10) || 60));
  return { env, rawProvider, selected, maxItems, pairsPerItem, maxPairsTotal, maxAugmented };
}

export function buildPrompt(item, count) {
  const title = String(item.title || item.id || 'Untitled').slice(0, 300);
  const context = (title + '\n' + String(item.text || '')).slice(0, 3500);
  return 'Create real training data grounded ONLY in the context below.\n' +
    'Context:\n' + context + '\n\n' +
    'Return ONLY a JSON array of exactly ' + count + ' objects. Each object must have exactly two string keys: "q" (a clear question answerable from the context) and "a" (a concise factual answer from the context).\n' +
    'Rules: no placeholders, no markdown code fences, no text outside the JSON array. If the context is too thin, still return ' + count + ' careful questions and answers that stay strictly within the context.';
}

export function parsePairs(text, maxCount) {
  let s = String(text == null ? '' : text).trim();
  if (!s) return { ok: false, error: 'empty response' };
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = s.indexOf('['), end = s.lastIndexOf(']');
  if (start < 0 || end <= start) return { ok: false, error: 'no JSON array found in response' };
  let arr;
  try { arr = JSON.parse(s.slice(start, end + 1)); }
  catch (e) { return { ok: false, error: 'JSON parse failed: ' + (e && e.message ? e.message : String(e)) }; }
  if (!Array.isArray(arr)) return { ok: false, error: 'response JSON is not an array' };
  const limit = Math.max(1, parseInt(maxCount, 10) || 1);
  const out = [], seen = new Set();
  for (const it of arr) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const q = typeof it.q === 'string' ? it.q.trim() : '';
    const a = typeof it.a === 'string' ? it.a.trim() : '';
    if (q.length < 4 || a.length < 4) continue;
    if (q.length > 2000 || a.length > 6000) continue;
    const k = (q + '\n' + a).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ q, a });
    if (out.length >= limit) break;
  }
  if (!out.length) return { ok: false, error: 'no valid {q,a} pairs in response' };
  return { ok: true, pairs: out, received: arr.length };
}

function extractText(provider, json) {
  if (!json || typeof json !== 'object') return '';
  if (provider === 'gemini') {
    const cand = Array.isArray(json.candidates) ? json.candidates[0] : null;
    const parts = (cand && cand.content && Array.isArray(cand.content.parts)) ? cand.content.parts : [];
    return parts.map(p => (p && typeof p.text === 'string') ? p.text : '').join('').trim();
  }
  const choice = Array.isArray(json.choices) ? json.choices[0] : null;
  if (!choice) return '';
  if (choice.message) {
    const c = choice.message.content;
    if (typeof c === 'string') return c.trim();
    if (Array.isArray(c)) return c.map(p => (typeof p === 'string' ? p : (p && (p.text || p.content)) || '')).join('').trim();
  }
  return typeof choice.text === 'string' ? choice.text.trim() : '';
}

export async function requestProvider(provider, model, prompt, key, opts = {}) {
  const cfg = PROVIDER_CONFIG[provider];
  if (!cfg) throw new Error('unsupported provider: ' + provider);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const sleepFn = opts.sleepFn || sleep;
  const retries = opts.retries != null ? opts.retries : 3;
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 45000;
  let url = cfg.endpoint(model);
  let headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
  let body;
  if (provider === 'gemini') {
    url += '?key=' + encodeURIComponent(key);
    body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } });
  } else {
    headers['Authorization'] = 'Bearer ' + key;
    body = JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0.3 });
  }
  let lastErr = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const tid = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs) : null;
    let res;
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body, signal: ctrl ? ctrl.signal : undefined });
    } catch (e) {
      if (tid) clearTimeout(tid);
      const msg = (e && e.name === 'AbortError') ? 'timeout' : ((e && e.message) || String(e));
      lastErr = sanitize('network error: ' + msg, key);
      if (attempt < retries) { await sleepFn(800 * Math.pow(2, attempt)); continue; }
      throw new Error(lastErr);
    }
    if (tid) clearTimeout(tid);
    const text = await res.text();
    if (!res.ok) {
      let detail = text;
      try {
        const j = JSON.parse(text);
        if (j && j.error) detail = typeof j.error === 'string' ? j.error : (j.error.message || JSON.stringify(j.error));
        else if (j && j.message) detail = j.message;
      } catch (e) {}
      detail = sanitize(String(detail || res.statusText || ('HTTP ' + res.status)).replace(/\s+/g, ' ').slice(0, 300), key);
      lastErr = 'HTTP ' + res.status + ': ' + detail;
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        let wait = 800 * Math.pow(2, attempt);
        const ra = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : '';
        if (ra && !isNaN(Number(ra))) wait = Math.min(15000, Math.max(0, Number(ra) * 1000));
        await sleepFn(wait);
        continue;
      }
      throw new Error(lastErr);
    }
    let json;
    try { json = JSON.parse(text); }
    catch (e) { throw new Error(sanitize('invalid JSON response from provider: ' + text.slice(0, 160), key)); }
    const out = extractText(provider, json);
    if (!out) throw new Error('provider response had no text content');
    return { text: out, model, provider };
  }
  throw new Error(lastErr || 'provider request failed');
}

function pairKey(q, a) { return String(q || '').trim().toLowerCase() + '\n' + String(a || '').trim().toLowerCase(); }

export function collectExistingPairs(items) {
  const seen = new Set();
  for (const it of (items || [])) {
    if (!it || typeof it !== 'object') continue;
    if (Array.isArray(it.pairs)) {
      for (const p of it.pairs) {
        if (p && typeof p.q === 'string' && typeof p.a === 'string') seen.add(pairKey(p.q, p.a));
      }
    }
    if (typeof it.text === 'string' && it.text) {
      const blocks = it.text.split(/\n\n+/);
      for (const b of blocks) {
        const m = b.match(/^Q:\s*([\s\S]+?)\nA:\s*([\s\S]+)$/);
        if (m) seen.add(pairKey(m[1], m[2]));
      }
    }
  }
  return seen;
}

export async function augmentDataset(doc, opts = {}) {
  const cfg = resolveOptions(opts);
  const log = opts.log || ((...a) => console.log(...a));
  const nowIso = opts.nowIso || (() => new Date().toISOString());
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const sleepFn = opts.sleepFn || sleep;
  if (!doc || !Array.isArray(doc.items)) {
    return { ok: false, error: 'dataset has no items array', pairsAdded: 0, itemsProcessed: 0, errors: [] };
  }
  if (!cfg.selected.length) {
    return { ok: true, skipped: true, reason: 'unknown provider "' + cfg.rawProvider + '" (allowed: all, gemini, openai, nvidia)', pairsAdded: 0, itemsProcessed: 0, errors: [], doc };
  }
  const available = cfg.selected.filter(p => {
    const key = cfg.env[PROVIDER_CONFIG[p].envKey];
    return typeof key === 'string' && key.trim().length > 0;
  });
  if (!available.length) {
    const names = cfg.selected.map(p => PROVIDER_CONFIG[p].envKey).join(' / ');
    return { ok: true, skipped: true, reason: 'no API key set in env (' + names + ') — skipping LLM augmentation', pairsAdded: 0, itemsProcessed: 0, errors: [], doc };
  }
  const items = doc.items.slice();
  const existingPairs = collectExistingPairs(items);
  const alreadyAugmented = new Set(items.filter(it => it && typeof it.id === 'string' && it.id.indexOf('llm:') === 0).map(it => String(it.augmentedFrom || '')));
  const baseItems = items.filter(it => it && typeof it === 'object' && typeof it.id === 'string' && it.id.indexOf('llm:') !== 0 && String(it.text || '').trim());
  /* Prefer items not yet augmented, then the rest, preserving dataset order. */
  const ordered = baseItems.slice().sort((a, b) => (alreadyAugmented.has(a.id) ? 1 : 0) - (alreadyAugmented.has(b.id) ? 1 : 0));
  const chosen = ordered.slice(0, cfg.maxItems);
  const errors = [];
  let itemsProcessed = 0, pairsAdded = 0, callCount = 0;
  const augmentedById = new Map();

  for (let idx = 0; idx < chosen.length; idx++) {
    if (pairsAdded >= cfg.maxPairsTotal) break;
    const item = chosen[idx];
    const provider = available[idx % available.length];
    const pcfg = PROVIDER_CONFIG[provider];
    const key = String(cfg.env[pcfg.envKey] || '').trim();
    const model = String(cfg.env[pcfg.modelEnv] || pcfg.defaultModel);
    const want = Math.min(cfg.pairsPerItem, cfg.maxPairsTotal - pairsAdded);
    const prompt = buildPrompt(item, want);
    callCount++;
    let text;
    try {
      const r = await requestProvider(provider, model, prompt, key, { fetchImpl, sleepFn, retries: opts.retries, timeoutMs: opts.timeoutMs });
      text = r.text;
    } catch (e) {
      const msg = sanitize((e && e.message) ? e.message : String(e), key);
      errors.push({ item: item.id, provider, error: msg });
      log('llm-augment: skip ' + provider + ' for ' + item.id + ' — ' + msg);
      continue;
    }
    const parsed = parsePairs(text, want);
    if (!parsed.ok) {
      errors.push({ item: item.id, provider, error: parsed.error });
      log('llm-augment: skip ' + provider + ' for ' + item.id + ' — ' + parsed.error);
      continue;
    }
    const fresh = [];
    for (const p of parsed.pairs) {
      const k = pairKey(p.q, p.a);
      if (existingPairs.has(k)) continue;
      existingPairs.add(k);
      fresh.push(p);
      if (fresh.length >= want) break;
    }
    if (!fresh.length) {
      log('llm-augment: ' + provider + ' for ' + item.id + ' returned only duplicate pairs — nothing added');
      continue;
    }
    const id = 'llm:' + provider + ':' + item.id;
    const augItem = {
      id,
      source: 'llm:' + provider,
      title: String(item.title || item.id) + ' — Q&A (' + provider + ')',
      url: item.url || '',
      text: fresh.map(p => 'Q: ' + p.q + '\nA: ' + p.a).join('\n\n'),
      fetchedAt: nowIso(),
      augmentedFrom: item.id,
      model,
      pairs: fresh
    };
    augmentedById.set(id, augItem);
    itemsProcessed++;
    pairsAdded += fresh.length;
    log('llm-augment: ' + provider + ' (' + model + ') added ' + fresh.length + ' pairs for ' + item.id);
  }

  if (pairsAdded === 0) {
    return { ok: true, skipped: true, reason: errors.length ? 'all provider calls failed or returned duplicates' : 'no new pairs generated', providers: available, itemsProcessed: 0, pairsAdded: 0, callCount, errors, doc };
  }

  const byId = new Map(items.map(it => [it.id, it]));
  for (const [id, aug] of augmentedById) byId.set(id, aug);
  const merged = Array.from(byId.values());
  const nonLlm = merged.filter(it => !(it && typeof it.id === 'string' && it.id.indexOf('llm:') === 0));
  const llmItems = merged.filter(it => it && typeof it.id === 'string' && it.id.indexOf('llm:') === 0);
  const keptLlm = llmItems.slice(-cfg.maxAugmented);
  const nextDoc = Object.assign({}, doc, { updatedAt: nowIso(), items: nonLlm.concat(keptLlm) });
  return { ok: true, skipped: false, providers: available, itemsProcessed, pairsAdded, callCount, errors, doc: nextDoc };
}

export async function runFromFile(opts = {}) {
  const args = parseArgs(opts.argv || process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node llm-augment.mjs [--dataset astra-live-dataset.json] [--max-items N] [--pairs-per-item N] [--provider all|gemini|openai|nvidia]');
    return { ok: true, help: true };
  }
  const datasetPath = path.resolve(args.dataset || opts.env?.DATASET || 'astra-live-dataset.json');
  let doc;
  try {
    doc = JSON.parse(await readFile(datasetPath, 'utf8'));
  } catch (e) {
    return { ok: false, error: 'could not read dataset ' + datasetPath + ': ' + (e && e.message ? e.message : String(e)) };
  }
  const res = await augmentDataset(doc, {
    env: opts.env || process.env,
    fetchImpl: opts.fetchImpl,
    sleepFn: opts.sleepFn,
    provider: args.provider,
    maxItems: args.maxItems,
    pairsPerItem: args.pairsPerItem,
    log: opts.log
  });
  if (!res.ok) return res;
  if (res.skipped) return res;
  const tmp = datasetPath + '.tmp';
  await writeFile(tmp, JSON.stringify(res.doc, null, 2), 'utf8');
  await rename(tmp, datasetPath);
  return res;
}

const isMain = (() => {
  try { return process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href; }
  catch (e) { return false; }
})();

if (isMain) {
  runFromFile({ env: process.env }).then(res => {
    if (!res.ok) { console.error('llm-augment: ' + res.error); process.exit(1); }
    if (res.help) process.exit(0);
    if (res.skipped) {
      console.log('llm-augment: skipped — ' + res.reason);
      if (res.errors && res.errors.length) console.log('llm-augment: errors: ' + res.errors.map(e => e.provider + '@' + e.item + ': ' + e.error).join(' | '));
      process.exit(0);
    }
    console.log('llm-augment: done — providers=' + res.providers.join(',') + ' items=' + res.itemsProcessed + ' pairsAdded=' + res.pairsAdded + ' calls=' + res.callCount + (res.errors.length ? (' errors=' + res.errors.length) : ''));
    if (res.errors.length) console.log('llm-augment: skipped errors: ' + res.errors.map(e => e.provider + '@' + e.item + ': ' + e.error).join(' | '));
    process.exit(0);
  }).catch(e => {
    console.error('llm-augment: fatal — ' + ((e && e.message) ? e.message : String(e)));
    process.exit(1);
  });
}
