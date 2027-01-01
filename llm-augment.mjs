#!/usr/bin/env node
// llm-augment.mjs — real LLM-generated Q&A augmentation for astra-live-dataset.json
// Uses ONLY env-provided API keys (never hardcoded). No key => honest skip.
// Supported providers: openrouter, groq, nvidia, gemini, github, cloudflare, huggingface, openai.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_ITEMS = 3;
const DEFAULT_COUNT = 3;
const DEFAULT_MAX_CALLS = 24;

export const PROVIDERS = {
  openrouter: {
    name: 'OpenRouter', kind: 'openai',
    envKeys: ['OPENROUTER_API_KEY'], optionalEnv: ['OPENROUTER_MODEL'],
    defaultModel: 'openai/gpt-4o-mini',
    url: 'https://openrouter.ai/api/v1/chat/completions'
  },
  groq: {
    name: 'Groq', kind: 'openai',
    envKeys: ['GROQ_API_KEY'], optionalEnv: ['GROQ_MODEL'],
    defaultModel: 'llama-3.3-70b-versatile',
    url: 'https://api.groq.com/openai/v1/chat/completions'
  },
  nvidia: {
    name: 'NVIDIA Build (NIM)', kind: 'openai',
    envKeys: ['NVIDIA_API_KEY'], optionalEnv: ['NVIDIA_MODEL'],
    defaultModel: 'meta/llama-3.1-70b-instruct',
    url: 'https://integrate.api.nvidia.com/v1/chat/completions'
  },
  gemini: {
    name: 'Google AI Studio (Gemini)', kind: 'gemini',
    envKeys: ['GEMINI_API_KEY'], optionalEnv: ['GEMINI_MODEL'],
    defaultModel: 'gemini-2.0-flash',
    url: 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent'
  },
  github: {
    name: 'GitHub Models', kind: 'openai',
    envKeys: ['GITHUB_TOKEN'], optionalEnv: ['GITHUB_MODEL'],
    defaultModel: 'openai/gpt-4o-mini',
    url: 'https://models.github.ai/inference/chat/completions'
  },
  cloudflare: {
    name: 'Cloudflare Workers AI', kind: 'cloudflare',
    envKeys: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'], optionalEnv: ['CLOUDFLARE_MODEL'],
    defaultModel: '@cf/meta/llama-3.1-8b-instruct',
    url: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/{model}'
  },
  huggingface: {
    name: 'Hugging Face', kind: 'openai',
    envKeys: ['HUGGINGFACE_API_KEY', 'HF_TOKEN'], anyEnvKey: true, optionalEnv: ['HUGGINGFACE_MODEL'],
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    url: 'https://router.huggingface.co/v1/chat/completions'
  },
  openai: {
    name: 'OpenAI', kind: 'openai',
    envKeys: ['OPENAI_API_KEY'], optionalEnv: ['OPENAI_MODEL'],
    defaultModel: 'gpt-4o-mini',
    url: 'https://api.openai.com/v1/chat/completions'
  }
};

export const PROVIDER_ORDER = Object.keys(PROVIDERS);
const nowIso = () => new Date().toISOString();
const normText = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function providerKey(env, cfg) {
  for (const k of cfg.envKeys) {
    const v = env && env[k];
    if (typeof v === 'string' && v.trim()) return { key: v.trim(), envName: k };
  }
  return null;
}

export function availableProviders(env, filter) {
  const wanted = String(filter == null ? '' : filter).trim().toLowerCase();
  const out = [];
  const skipped = [];
  for (const id of PROVIDER_ORDER) {
    if (wanted && id !== wanted) continue;
    const cfg = PROVIDERS[id];
    const found = providerKey(env, cfg);
    if (!found) {
      skipped.push({ provider: id, reason: 'missing env key: ' + cfg.envKeys.join(' or ') });
      continue;
    }
    let accountId = '';
    if (cfg.kind === 'cloudflare') {
      accountId = normText(env.CLOUDFLARE_ACCOUNT_ID);
      if (!accountId) { skipped.push({ provider: id, reason: 'missing env key: CLOUDFLARE_ACCOUNT_ID' }); continue; }
    }
    const model = normText((env && cfg.optionalEnv && cfg.optionalEnv[0] && env[cfg.optionalEnv[0]]) || cfg.defaultModel);
    out.push({ id, cfg, key: found.key, keyEnv: found.envName, model, accountId });
  }
  return { providers: out, skipped };
}

export function buildPrompt(item, count) {
  const topic = normText(item && (item.title || item.id)).slice(0, 200);
  const excerpt = normText(item && item.text).slice(0, 2500);
  return 'Create a real training dataset for the topic: "' + topic + '".\n' +
    'Generate exactly ' + count + ' question-answer pairs grounded in the source excerpt below.\n' +
    'Return ONLY a strict JSON array of objects with string fields "q" and "a". No markdown code fences, no commentary, no placeholders, no duplicate questions.\n' +
    'Source excerpt:\n' + excerpt;
}

export function parsePairs(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false, error: 'empty response' };
  if (s.startsWith('```')) {
    const nl = s.indexOf('\n');
    if (nl >= 0) s = s.slice(nl + 1);
    const end = s.lastIndexOf('```');
    if (end >= 0) s = s.slice(0, end);
    s = s.trim();
  } else if (s.includes('```')) {
    s = s.replace(/```[A-Za-z0-9_-]*/g, '').trim();
  }
  let arr;
  try { arr = JSON.parse(s); } catch (e) { return { ok: false, error: 'strict JSON parse fail: ' + String((e && e.message) || e).slice(0, 160) }; }
  if (!Array.isArray(arr)) return { ok: false, error: 'JSON array expected' };
  const pairs = [];
  const seen = new Set();
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i];
    if (!it || typeof it !== 'object' || Array.isArray(it)) return { ok: false, error: 'pair #' + (i + 1) + ' is not an object' };
    const q = normText(it.q);
    const a = normText(it.a);
    if (!q || !a) return { ok: false, error: 'pair #' + (i + 1) + ' missing q or a' };
    if (/^(placeholder|lorem ipsum|todo|tbd|n\/a|question|answer)$/i.test(q) || /^(placeholder|lorem ipsum|todo|tbd|n\/a)$/i.test(a)) {
      return { ok: false, error: 'pair #' + (i + 1) + ' is placeholder text' };
    }
    const k = q.toLowerCase() + '\n' + a.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    pairs.push({ q, a });
  }
  if (!pairs.length) return { ok: false, error: 'no valid pairs in response' };
  return { ok: true, pairs };
}

function redact(text, key) {
  let s = String(text == null ? '' : text);
  if (key && String(key).length >= 4) s = s.split(String(key)).join('[redacted]');
  return s;
}

function extractOpenAIText(json) {
  if (!json || typeof json !== 'object') return '';
  const c = Array.isArray(json.choices) ? json.choices[0] : null;
  if (!c) return '';
  const msg = c.message;
  if (msg) {
    if (typeof msg.content === 'string') return msg.content.trim();
    if (Array.isArray(msg.content)) return msg.content.map(p => (typeof p === 'string' ? p : (p && p.text) || '')).join('').trim();
  }
  return typeof c.text === 'string' ? c.text.trim() : '';
}

function extractGeminiText(json) {
  if (!json || typeof json !== 'object') return '';
  const c = Array.isArray(json.candidates) ? json.candidates[0] : null;
  if (!c || !c.content || !Array.isArray(c.content.parts)) return '';
  return c.content.parts.map(p => (p && typeof p.text === 'string') ? p.text : '').join('').trim();
}

function extractCloudflareText(json) {
  if (!json || typeof json !== 'object') return '';
  if (json.success === false) {
    const errs = Array.isArray(json.errors) ? json.errors.map(e => (e && e.message) || JSON.stringify(e)).join('; ') : 'Cloudflare success=false';
    throw new Error(errs);
  }
  const r = json.result;
  if (typeof r === 'string') return r.trim();
  if (r && typeof r === 'object') {
    if (typeof r.response === 'string') return r.response.trim();
    if (typeof r.text === 'string') return r.text.trim();
    if (Array.isArray(r.choices) && r.choices[0]) return extractOpenAIText({ choices: r.choices });
  }
  return '';
}

function buildRequest(prov, prompt) {
  const { cfg, key, model, accountId } = prov;
  const headers = { 'Accept': 'application/json', 'Content-Type': 'application/json' };
  if (cfg.kind === 'openai') {
    headers['Authorization'] = 'Bearer ' + key;
    if (prov.id === 'openrouter') headers['X-Title'] = 'Astra Server Training';
    return { url: cfg.url, headers, body: { model, messages: [{ role: 'user', content: prompt }], temperature: 0.4 } };
  }
  if (cfg.kind === 'gemini') {
    const m = String(model).replace(/^models\//, '');
    return { url: cfg.url.replace('{model}', encodeURIComponent(m)) + '?key=' + encodeURIComponent(key), headers, body: { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.4 } } };
  }
  if (cfg.kind === 'cloudflare') {
    headers['Authorization'] = 'Bearer ' + key;
    const modelPath = String(model).split('/').map(seg => encodeURIComponent(seg).replace(/%40/g, '@')).join('/');
    return { url: cfg.url.replace('{accountId}', encodeURIComponent(accountId)).replace('{model}', modelPath), headers, body: { messages: [{ role: 'user', content: prompt }] } };
  }
  throw new Error('unsupported provider kind: ' + cfg.kind);
}

function parseProviderText(prov, json) {
  if (prov.cfg.kind === 'openai') return extractOpenAIText(json);
  if (prov.cfg.kind === 'gemini') return extractGeminiText(json);
  if (prov.cfg.kind === 'cloudflare') return extractCloudflareText(json);
  return '';
}

const sleepDefault = (ms) => new Promise(r => setTimeout(r, ms));

export async function callProvider(prov, prompt, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const sleep = opts.sleep || sleepDefault;
  const retries = opts.retries == null ? 3 : Math.max(1, opts.retries);
  const retryBaseMs = opts.retryBaseMs == null ? 1000 : Math.max(0, opts.retryBaseMs);
  const timeoutMs = opts.timeoutMs == null ? 60000 : opts.timeoutMs;
  const req = buildRequest(prov, prompt);
  let lastErr = 'request failed';
  for (let attempt = 1; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
    try {
      const res = await fetchImpl(req.url, {
        method: 'POST',
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal: ctrl.signal
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text;
        try {
          const j = JSON.parse(text);
          if (j && j.error) msg = typeof j.error === 'string' ? j.error : (j.error.message || JSON.stringify(j.error));
          else if (j && j.errors) msg = JSON.stringify(j.errors);
          else if (j && j.message) msg = j.message;
        } catch (e) {}
        msg = redact(String(msg || res.statusText || '').replace(/\s+/g, ' ').slice(0, 300), prov.key);
        lastErr = 'HTTP ' + res.status + ': ' + msg;
        const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
        if (retryable && attempt < retries) {
          const ra = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
          const wait = isFinite(ra) && ra > 0 ? Math.min(10000, ra * 1000) : retryBaseMs * Math.pow(2, attempt - 1);
          await sleep(wait);
          continue;
        }
        return { ok: false, error: lastErr, status: res.status, attempts: attempt };
      }
      let json;
      try { json = JSON.parse(text); } catch (e) { return { ok: false, error: 'invalid JSON response from provider: ' + redact(text.slice(0, 160), prov.key), attempts: attempt }; }
      let outText = '';
      try { outText = parseProviderText(prov, json); } catch (e) { return { ok: false, error: redact((e && e.message) || String(e), prov.key), attempts: attempt }; }
      if (!outText) return { ok: false, error: 'provider response had no text', attempts: attempt };
      return { ok: true, text: outText, attempts: attempt };
    } catch (e) {
      const isAbort = e && e.name === 'AbortError';
      lastErr = isAbort ? 'timeout after ' + timeoutMs + 'ms' : redact((e && e.message) || String(e), prov.key);
      if (attempt < retries) {
        await sleep(retryBaseMs * Math.pow(2, attempt - 1));
        continue;
      }
      return { ok: false, error: lastErr, attempts: attempt };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: lastErr, attempts: retries };
}

export async function augmentDataset(dataset, opts = {}) {
  const env = opts.env || process.env;
  const log = typeof opts.logger === 'function' ? opts.logger : (() => {});
  const maxItems = Math.max(1, Math.min(50, parseInt(opts.maxItems != null ? opts.maxItems : (env.MAX_ITEMS || DEFAULT_MAX_ITEMS), 10) || DEFAULT_MAX_ITEMS));
  const count = Math.max(1, Math.min(10, parseInt(opts.count != null ? opts.count : (env.AUGMENT_COUNT || env.COUNT || DEFAULT_COUNT), 10) || DEFAULT_COUNT));
  const maxCalls = Math.max(1, Math.min(100, parseInt(opts.maxCalls != null ? opts.maxCalls : (env.MAX_CALLS || DEFAULT_MAX_CALLS), 10) || DEFAULT_MAX_CALLS));
  const filter = opts.provider != null ? opts.provider : (env.AUGMENT_PROVIDER || '');
  const summary = { ok: true, at: nowIso(), providersUsed: [], providersSkipped: [], calls: 0, requests: 0, added: 0, errors: [], skippedPairs: 0, maxItems, count, maxCalls };

  if (!dataset || !Array.isArray(dataset.items)) {
    summary.ok = false; summary.errors.push('dataset.items array missing');
    return summary;
  }
  const { providers, skipped } = availableProviders(env, filter);
  summary.providersSkipped = skipped;
  if (!providers.length) {
    summary.note = 'Koi API key env mein nahi mila — llm-augment skip (dataset unchanged).';
    log(summary.note);
    return summary;
  }

  const candidates = dataset.items
    .filter(it => it && typeof it === 'object' && it.id && normText(it.text) && !String(it.source || '').startsWith('llm-augment:'))
    .slice(0, maxItems);
  if (!candidates.length) {
    summary.note = 'Dataset mein koi readable base item nahi mila — llm-augment skip.';
    log(summary.note);
    return summary;
  }

  const existingIds = new Set(dataset.items.map(it => it && it.id).filter(Boolean));
  const existingPairKeys = new Set();
  for (const it of dataset.items) {
    const t = normText(it && it.text).toLowerCase();
    if (t) existingPairKeys.add(t);
  }
  const seenPairKeys = new Set();

  for (const prov of providers) {
    let providerUsed = false;
    for (const item of candidates) {
      if (summary.calls >= maxCalls) break;
      summary.calls++;
      summary.requests++;
      const prompt = buildPrompt(item, count);
      log('llm-augment: ' + prov.id + ' -> ' + item.id + ' (' + count + ' pairs)');
      const res = await callProvider(prov, prompt, opts);
      if (!res.ok) {
        summary.errors.push({ provider: prov.id, itemId: item.id, error: res.error, attempts: res.attempts });
        log('llm-augment: ' + prov.id + ' FAILED for ' + item.id + ': ' + res.error);
        continue;
      }
      const parsed = parsePairs(res.text);
      if (!parsed.ok) {
        summary.errors.push({ provider: prov.id, itemId: item.id, error: 'parse fail: ' + parsed.error, attempts: res.attempts });
        log('llm-augment: ' + prov.id + ' parse fail for ' + item.id + ': ' + parsed.error);
        continue;
      }
      let addedForCall = 0;
      for (const p of parsed.pairs.slice(0, count)) {
        const pairKey = p.q.toLowerCase() + '\n' + p.a.toLowerCase();
        if (seenPairKeys.has(pairKey)) { summary.skippedPairs++; continue; }
        const text = 'Q: ' + p.q + '\nA: ' + p.a;
        const textNorm = normText(text).toLowerCase();
        if (existingPairKeys.has(textNorm)) { summary.skippedPairs++; continue; }
        const id = 'llmqa:' + prov.id + ':' + sha(pairKey).slice(0, 16);
        if (existingIds.has(id)) { summary.skippedPairs++; continue; }
        seenPairKeys.add(pairKey);
        existingPairKeys.add(textNorm);
        existingIds.add(id);
        dataset.items.push({
          id,
          source: 'llm-augment:' + prov.id,
          title: 'Q&A — ' + normText(item.title || item.id).slice(0, 120),
          url: item.url || '',
          text,
          fetchedAt: nowIso(),
          generatedBy: prov.id,
          model: prov.model,
          baseItemId: item.id,
          topic: normText(item.title || item.id).slice(0, 200)
        });
        summary.added++;
        addedForCall++;
      }
      if (addedForCall > 0) providerUsed = true;
    }
    if (providerUsed) summary.providersUsed.push(prov.id);
  }
  if (summary.added > 0) {
    dataset.updatedAt = nowIso();
    dataset.llmAugment = {
      at: summary.at,
      added: summary.added,
      providers: summary.providersUsed,
      skippedProviders: summary.providersSkipped.map(x => x.provider),
      calls: summary.calls,
      errors: summary.errors.length
    };
  }
  return summary;
}

export function renderTxt(doc) {
  const items = Array.isArray(doc.items) ? doc.items : [];
  const chars = items.reduce((a, it) => a + String(it.text || '').length, 0);
  return [
    'ASTRA LIVE DATASET — generated by astra-reach',
    'version: ' + (doc.version || 1),
    'updatedAt: ' + (doc.updatedAt || ''),
    'items: ' + items.length + ' · chars: ' + chars + ' · new this run: 0 · updated: 0',
    ''
  ].concat(items.map((it, i) => '[' + (i + 1) + '] ' + it.source + ' | ' + it.title + '\nURL: ' + it.url + '\nFetched: ' + it.fetchedAt + '\n\n' + it.text + '\n\n' + '='.repeat(72) + '\n')).join('\n');
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dataset') args.dataset = argv[++i];
    else if (a === '--max-items') args.maxItems = argv[++i];
    else if (a === '--count') args.count = argv[++i];
    else if (a === '--provider') args.provider = argv[++i];
    else if (a === '--max-calls') args.maxCalls = argv[++i];
    else if (a === '--txt') args.txt = argv[++i];
  }
  const datasetPath = path.resolve(args.dataset || env.DATASET_PATH || 'astra-live-dataset.json');
  const txtPath = args.txt ? path.resolve(args.txt) : datasetPath.replace(/\.json$/i, '.txt');
  let dataset;
  try {
    dataset = JSON.parse(await readFile(datasetPath, 'utf8'));
  } catch (e) {
    console.error('llm-augment: dataset read fail (' + datasetPath + '): ' + ((e && e.message) || e));
    return { ok: false, error: 'dataset read fail' };
  }
  const summary = await augmentDataset(dataset, {
    env, maxItems: args.maxItems, count: args.count, provider: args.provider, maxCalls: args.maxCalls,
    logger: (m) => console.log(m)
  });
  if (summary.added > 0) {
    await writeFile(datasetPath, JSON.stringify(dataset, null, 2), 'utf8');
    try { await writeFile(txtPath, renderTxt(dataset), 'utf8'); } catch (e) {}
  }
  console.log('llm-augment summary: added=' + summary.added + ' calls=' + summary.calls + ' providersUsed=' + JSON.stringify(summary.providersUsed) + ' skippedProviders=' + JSON.stringify(summary.providersSkipped.map(x => x.provider)) + ' errors=' + summary.errors.length + (summary.note ? (' note=' + summary.note) : ''));
  if (summary.errors.length) console.log('llm-augment errors:\n- ' + summary.errors.map(e => e.provider + ' / ' + e.itemId + ': ' + e.error).join('\n- '));
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().then((s) => { process.exit(s && s.ok === false ? 1 : 0); }).catch((e) => {
    console.error('llm-augment crash: ' + ((e && e.message) || e));
    process.exit(1);
  });
}
