#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, PROVIDER_ORDER, availableProviders, parsePairs, callProvider, augmentDataset, runCli } from './llm-augment.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const failures = [];
function ok(cond, name, extra) {
  if (cond) { pass++; return true; }
  fail++; failures.push(name + (extra ? ' — ' + extra : '')); return false;
}
function eq(a, b, name) { return ok(a === b, name, 'got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b)); }
function jsonRes(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
}
function findFile(candidates) { for (const c of candidates) if (fs.existsSync(c)) return c; return ''; }

const src = fs.readFileSync(path.join(HERE, 'llm-augment.mjs'), 'utf8');
const expected = ['openrouter', 'groq', 'nvidia', 'gemini', 'github', 'cloudflare', 'huggingface', 'openai'];
eq(PROVIDER_ORDER.join(','), expected.join(','), '8 providers in order');
for (const id of expected) ok(!!PROVIDERS[id], 'provider definition: ' + id);
ok(PROVIDERS.cloudflare.envKeys.includes('CLOUDFLARE_API_TOKEN') && PROVIDERS.cloudflare.envKeys.includes('CLOUDFLARE_ACCOUNT_ID'), 'cloudflare env keys');
ok(PROVIDERS.huggingface.envKeys.includes('HUGGINGFACE_API_KEY') && PROVIDERS.huggingface.envKeys.includes('HF_TOKEN'), 'huggingface env keys');
['OPENROUTER_API_KEY', 'GROQ_API_KEY', 'NVIDIA_API_KEY', 'GEMINI_API_KEY', 'GITHUB_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'HUGGINGFACE_API_KEY', 'HF_TOKEN', 'OPENAI_API_KEY'].forEach(k => ok(src.includes(k), 'env key name referenced: ' + k));
const keyPatterns = [/sk-or-v1-[A-Za-z0-9_-]{8,}/, /gsk_[A-Za-z0-9]{16,}/, /nvapi-[A-Za-z0-9_-]{16,}/, /AIza[0-9A-Za-z_-]{20,}/, /hf_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /Bearer\s+[A-Za-z0-9_-]{20,}/, /sk-[A-Za-z0-9_-]{20,}/];
keyPatterns.forEach((re, i) => ok(!re.test(src), 'no embedded key pattern #' + (i + 1)));
ok(!/\bdemo\b/i.test(src), 'no demo wording');

/* parsePairs */
let p = parsePairs(JSON.stringify([{ q: 'What is X?', a: 'X is a thing.' }, { q: 'What is Y?', a: 'Y is another.' }]));
ok(p.ok && p.pairs.length === 2, 'parsePairs valid array');
p = parsePairs('```json\n' + JSON.stringify([{ q: 'Q1?', a: 'A1.' }]) + '\n```');
ok(p.ok && p.pairs.length === 1, 'parsePairs strips code fences');
p = parsePairs('Here: [{"q":"Q","a":"A"}]');
ok(!p.ok && /parse fail/.test(p.error), 'parsePairs rejects prose + JSON');
p = parsePairs('{"q":"Q","a":"A"}');
ok(!p.ok, 'parsePairs rejects non-array');
p = parsePairs('[{"q":"Q"}]');
ok(!p.ok, 'parsePairs rejects missing a');
p = parsePairs('[{"q":"placeholder","a":"placeholder"}]');
ok(!p.ok, 'parsePairs rejects placeholder');
p = parsePairs('[{"q":"Q","a":"A"},{"q":"Q","a":"A"}]');
ok(p.ok && p.pairs.length === 1, 'parsePairs dedupes within response');
p = parsePairs('not json');
ok(!p.ok, 'parsePairs rejects invalid JSON');

/* availableProviders */
const allEnv = {
  OPENROUTER_API_KEY: 'k-or', GROQ_API_KEY: 'k-groq', NVIDIA_API_KEY: 'k-nv', GEMINI_API_KEY: 'k-gem',
  GITHUB_TOKEN: 'k-gh', CLOUDFLARE_API_TOKEN: 'k-cf', CLOUDFLARE_ACCOUNT_ID: 'acct-1',
  HUGGINGFACE_API_KEY: 'k-hf', OPENAI_API_KEY: 'k-oai'
};
let av = availableProviders({}, '');
eq(av.providers.length, 0, 'availableProviders empty env => 0');
eq(av.skipped.length, 8, 'availableProviders empty env => 8 honest skips');
av = availableProviders(allEnv, '');
eq(av.providers.length, 8, 'availableProviders all env => 8');
eq(av.skipped.length, 0, 'availableProviders all env => no skips');
const hfOnly = availableProviders({ HF_TOKEN: 'k-hf' }, 'huggingface');
ok(hfOnly.providers.length === 1 && hfOnly.providers[0].key === 'k-hf', 'HF_TOKEN alias works');
const cfNoAcct = availableProviders({ CLOUDFLARE_API_TOKEN: 'k-cf' }, 'cloudflare');
ok(cfNoAcct.providers.length === 0 && cfNoAcct.skipped.length === 1, 'cloudflare requires account id');
const filtered = availableProviders(allEnv, 'openai');
ok(filtered.providers.length === 1 && filtered.providers[0].id === 'openai', 'provider filter works');

/* no-key honest skip */
function baseDataset() {
  return {
    version: 1, updatedAt: '2026-01-01T00:00:00.000Z', generator: 'astra-reach',
    items: [
      { id: 'github:a/b', source: 'github', title: 'Repo A', url: 'https://github.com/a/b', text: 'Alpha beta gamma delta content about neural networks.', fetchedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'wiki:x', source: 'wikipedia', title: 'Topic X', url: 'https://en.wikipedia.org/wiki/X', text: 'X is a topic in computer science and machine learning.', fetchedAt: '2026-01-01T00:00:00.000Z' }
    ]
  };
}
let calls = [];
let fetchImpl = async () => { throw new Error('unexpected fetch'); };
{
  const ds = baseDataset();
  const before = JSON.stringify(ds);
  const s = await augmentDataset(ds, { env: {}, fetchImpl: async (...a) => { calls.push(a); return jsonRes({}); }, logger: () => {} });
  ok(s.ok && s.added === 0 && s.calls === 0 && s.providersSkipped.length === 8, 'no keys => honest skip, zero calls');
  ok(/skip/i.test(s.note || ''), 'no keys => skip note');
  eq(JSON.stringify(ds), before, 'no keys => dataset unchanged');
  eq(calls.length, 0, 'no keys => fetch never called');
}

/* all 8 providers mocked fetch simulation */
function providerFromUrl(url) {
  if (url.includes('openrouter.ai')) return 'openrouter';
  if (url.includes('api.groq.com')) return 'groq';
  if (url.includes('integrate.api.nvidia.com')) return 'nvidia';
  if (url.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (url.includes('models.github.ai')) return 'github';
  if (url.includes('api.cloudflare.com')) return 'cloudflare';
  if (url.includes('router.huggingface.co')) return 'huggingface';
  if (url.includes('api.openai.com')) return 'openai';
  return 'unknown';
}
function mockProviderResponse(pid, url, opts, n) {
  const pairs = [];
  for (let i = 0; i < n; i++) pairs.push({ q: pid + ' question ' + (i + 1) + ' about topic?', a: pid + ' answer ' + (i + 1) + ' with real facts.' });
  const txt = JSON.stringify(pairs);
  if (pid === 'gemini') return jsonRes({ candidates: [{ content: { parts: [{ text: txt }] } }] });
  if (pid === 'cloudflare') return jsonRes({ success: true, result: { response: txt } });
  return jsonRes({ choices: [{ message: { role: 'assistant', content: txt } }] });
}
{
  const ds = baseDataset();
  calls = [];
  fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts: opts || {} });
    const pid = providerFromUrl(String(url));
    return mockProviderResponse(pid, String(url), opts, 2);
  };
  const s = await augmentDataset(ds, { env: allEnv, maxItems: 1, count: 2, maxCalls: 8, fetchImpl, retryBaseMs: 0, logger: () => {} });
  eq(s.added, 16, 'all providers added 16 pairs');
  eq(s.calls, 8, 'all providers 8 calls');
  eq(s.providersUsed.length, 8, 'all 8 providers used');
  eq(s.errors.length, 0, 'all providers no errors');
  eq(ds.items.length, 18, 'dataset grew by 16 items');
  eq(calls.length, 8, 'fetch called 8 times');
  ok(!JSON.stringify(s).includes('k-or') && !JSON.stringify(s).includes('k-oai'), 'summary never includes keys');
  const expectedUrls = {
    openrouter: 'https://openrouter.ai/api/v1/chat/completions',
    groq: 'https://api.groq.com/openai/v1/chat/completions',
    nvidia: 'https://integrate.api.nvidia.com/v1/chat/completions',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=k-gem',
    github: 'https://models.github.ai/inference/chat/completions',
    cloudflare: 'https://api.cloudflare.com/client/v4/accounts/acct-1/ai/run/@cf/meta/llama-3.1-8b-instruct',
    huggingface: 'https://router.huggingface.co/v1/chat/completions',
    openai: 'https://api.openai.com/v1/chat/completions'
  };
  for (const pid of expected) {
    const c = calls.find(x => providerFromUrl(x.url) === pid);
    ok(!!c, 'call made for ' + pid);
    if (!c) continue;
    eq(c.url, expectedUrls[pid], 'endpoint exact ' + pid);
    const headers = c.opts.headers || {};
    const body = JSON.parse(c.opts.body);
    if (pid === 'gemini') {
      ok(c.url.includes('?key=k-gem'), 'gemini key query');
      ok(body.contents && body.contents[0].parts[0].text.includes('Repo A'), 'gemini contents/parts prompt');
      ok(!headers.Authorization, 'gemini no auth header');
    } else if (pid === 'cloudflare') {
      eq(headers.Authorization, 'Bearer k-cf', 'cloudflare bearer');
      ok(Array.isArray(body.messages) && body.messages[0].content.includes('Repo A'), 'cloudflare messages prompt');
    } else {
      eq(headers.Authorization, 'Bearer ' + { openrouter: 'k-or', groq: 'k-groq', nvidia: 'k-nv', github: 'k-gh', huggingface: 'k-hf', openai: 'k-oai' }[pid], 'bearer auth ' + pid);
      ok(body.model && Array.isArray(body.messages) && body.messages[0].content.includes('Repo A'), 'openai-compatible body ' + pid);
    }
  }
  const gen = ds.items.filter(it => String(it.source || '').startsWith('llm-augment:'));
  eq(gen.length, 16, 'generated items have source llm-augment:<provider>');
  expected.forEach(pid => eq(gen.filter(it => it.source === 'llm-augment:' + pid).length, 2, '2 items source marked ' + pid));
  ok(gen.every(it => it.id.startsWith('llmqa:') && it.text.startsWith('Q: ') && it.text.includes('\nA: ') && it.generatedBy && it.model && it.baseItemId && it.topic && it.url), 'generated item schema fields present');
  ok(new Set(ds.items.map(it => it.id)).size === ds.items.length, 'all item ids unique');
  ok(ds.llmAugment && ds.llmAugment.added === 16 && ds.llmAugment.providers.length === 8, 'dataset llmAugment metadata recorded');
  ok(ds.updatedAt !== '2026-01-01T00:00:00.000Z', 'dataset updatedAt advanced');

  /* dedup on second run */
  const beforeSecond = ds.items.length;
  const s2 = await augmentDataset(ds, { env: allEnv, maxItems: 1, count: 2, maxCalls: 8, fetchImpl, retryBaseMs: 0, logger: () => {} });
  eq(s2.added, 0, 'second run dedupes all pairs');
  ok(s2.skippedPairs >= 16, 'second run skippedPairs counted', String(s2.skippedPairs));
  eq(ds.items.length, beforeSecond, 'second run adds no duplicate items');
}

/* bad JSON provider adds nothing */
{
  const ds = baseDataset();
  const before = JSON.stringify(ds);
  const s = await augmentDataset(ds, { env: { GROQ_API_KEY: 'k-groq' }, maxItems: 1, count: 2, fetchImpl: async () => jsonRes({ choices: [{ message: { content: 'sorry no json' } }] }), retryBaseMs: 0, logger: () => {} });
  ok(s.added === 0 && s.errors.length === 1 && /parse fail/.test(s.errors[0].error), 'bad JSON => honest parse error, nothing added');
  eq(JSON.stringify(ds), before, 'bad JSON => dataset unchanged');
}

/* retries + rate limit handling */
{
  let n = 0;
  const sleeps = [];
  const prov = availableProviders({ GROQ_API_KEY: 'k-retry' }, 'groq').providers[0];
  const res = await callProvider(prov, 'hello', {
    retryBaseMs: 10,
    sleep: async (ms) => { sleeps.push(ms); },
    fetchImpl: async () => {
      n++;
      if (n === 1) return jsonRes({ error: { message: 'rate limit' } }, 429, { 'retry-after': '1' });
      if (n === 2) return jsonRes({ error: { message: 'server' } }, 500);
      return jsonRes({ choices: [{ message: { content: 'ok after retry' } }] });
    }
  });
  ok(res.ok && res.text === 'ok after retry' && res.attempts === 3 && n === 3, '429/500 retries succeed on 3rd attempt');
  ok(sleeps.length === 2, 'retry sleeps twice', JSON.stringify(sleeps));
  let n401 = 0;
  const res401 = await callProvider(prov, 'hello', {
    retryBaseMs: 0, sleep: async () => {},
    fetchImpl: async () => { n401++; return jsonRes({ error: { message: 'bad key k-retry' } }, 401); }
  });
  ok(!res401.ok && res401.attempts === 1 && n401 === 1, '401 not retried');
  ok(res401.error.includes('[redacted]') && !res401.error.includes('k-retry'), 'error redacts key');
}

/* bounds: MAX_ITEMS and count */
{
  const ds = baseDataset();
  ds.items.push({ id: 'extra:1', source: 'github', title: 'Extra 1', url: 'https://x/1', text: 'extra text one about transformers', fetchedAt: '2026-01-01T00:00:00.000Z' });
  ds.items.push({ id: 'extra:2', source: 'github', title: 'Extra 2', url: 'https://x/2', text: 'extra text two about pytorch', fetchedAt: '2026-01-01T00:00:00.000Z' });
  let nCalls = 0;
  const s = await augmentDataset(ds, {
    env: { GROQ_API_KEY: 'k-groq' }, maxItems: 2, count: 1, fetchImpl: async () => {
      nCalls++;
      return jsonRes({ choices: [{ message: { content: JSON.stringify([{ q: 'unique q ' + nCalls + '?', a: 'unique a ' + nCalls + '.' }, { q: 'extra q ' + nCalls + '?', a: 'extra a ' + nCalls + '.' }]) } }] });
    }, retryBaseMs: 0, logger: () => {}
  });
  eq(nCalls, 2, 'MAX_ITEMS bounds calls to 2 items');
  eq(s.added, 2, 'count=1 bounds pairs per call to 1');
}

/* provider filter */
{
  const ds = baseDataset();
  calls = [];
  let pn = 0;
  const s = await augmentDataset(ds, {
    env: allEnv, maxItems: 2, count: 1, provider: 'openai', fetchImpl: async (url, opts) => {
      pn++;
      calls.push({ url: String(url), opts: opts || {} });
      return jsonRes({ choices: [{ message: { content: JSON.stringify([{ q: 'filtered q ' + pn + '?', a: 'filtered a ' + pn + '.' }]) } }] });
    }, retryBaseMs: 0, logger: () => {}
  });
  ok(s.calls === 2 && s.providersUsed.length === 1 && s.providersUsed[0] === 'openai' && s.added === 2, 'provider filter only uses openai', JSON.stringify({calls:s.calls,used:s.providersUsed,added:s.added}));
  ok(calls.every(c => c.url.includes('api.openai.com')), 'provider filter only calls openai endpoint');
}

/* CLI no-key honest skip leaves file unchanged */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-augment-'));
  const dsPath = path.join(tmp, 'astra-live-dataset.json');
  const ds = baseDataset();
  fs.writeFileSync(dsPath, JSON.stringify(ds, null, 2));
  const before = fs.readFileSync(dsPath, 'utf8');
  const origLog = console.log;
  console.log = () => {};
  let s;
  try { s = await runCli(['--dataset', dsPath], {}); } finally { console.log = origLog; }
  ok(s.ok && s.added === 0 && s.calls === 0, 'CLI no keys honest skip');
  eq(fs.readFileSync(dsPath, 'utf8'), before, 'CLI no keys leaves dataset file unchanged');
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* workflow + README docs */
{
  const wf = findFile([path.join(HERE, 'update-dataset.yml'), path.join(HERE, '.github/workflows/update-dataset.yml')]);
  ok(!!wf, 'workflow file present');
  if (wf) {
    const w = fs.readFileSync(wf, 'utf8');
    ok(w.includes('node build-live-dataset.mjs'), 'workflow runs build-live-dataset');
    ok(w.includes('node llm-augment.mjs'), 'workflow runs llm-augment');
    ok(w.includes('python train.py'), 'workflow runs train.py');
    ok(w.indexOf('node llm-augment.mjs') < w.indexOf('python train.py'), 'workflow order: llm-augment before train.py');
    ok(w.includes('workflow_dispatch:') && w.includes('provider:') && w.includes('count:') && w.includes('max_items:'), 'workflow_dispatch inputs provider/count/max_items');
    ['OPENROUTER_API_KEY', 'GROQ_API_KEY', 'NVIDIA_API_KEY', 'GEMINI_API_KEY', 'GITHUB_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'HUGGINGFACE_API_KEY', 'HF_TOKEN', 'OPENAI_API_KEY'].forEach(k => ok(w.includes(k + ': ${{ secrets.' + k + ' }}'), 'workflow maps secret env: ' + k));
    ok(w.includes('models: read'), 'workflow permissions models read');
    ok(w.includes('--provider "$AUGMENT_PROVIDER"') && w.includes('--count "$AUGMENT_COUNT"'), 'workflow quotes dispatch inputs safely');
  }
  const readme = findFile([path.join(HERE, 'README-server-training.md'), path.join(HERE, '../README-server-training.md')]);
  ok(!!readme, 'README-server-training.md present');
  if (readme) {
    const r = fs.readFileSync(readme, 'utf8');
    ok(r.includes('llm-augment.mjs'), 'README documents llm-augment');
    ['OPENROUTER_API_KEY', 'GROQ_API_KEY', 'NVIDIA_API_KEY', 'GEMINI_API_KEY', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'HUGGINGFACE_API_KEY', 'HF_TOKEN', 'OPENAI_API_KEY'].forEach(k => ok(r.includes(k), 'README documents secret: ' + k));
    ok(/Actions secrets|repository secret/i.test(r), 'README documents GitHub Actions secrets setup');
    ok(/paste/i.test(r), 'README documents manual workflow paste');
  }
}

console.log(JSON.stringify({ pass, fail, total: pass + fail, failures }, null, 2));
if (fail > 0) process.exit(1);
