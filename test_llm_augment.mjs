#!/usr/bin/env node
// Tests for llm-augment.mjs. Run: node test_llm_augment.mjs (no npm install needed)
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { augmentDataset, parsePairs, requestProvider, resolveOptions, collectExistingPairs, parseArgs } from './llm-augment.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
const failures = [];
function ok(cond, name, extra) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  FAIL  ' + name + (extra ? ' — ' + extra : '')); }
}
function eq(a, b, name) { return ok(a === b, name, 'got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b)); }
function section(name) { console.log('\n# ' + name); }
function runNode(args, opts = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...(opts.env || {}) };
    for (const k of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'NVIDIA_API_KEY']) if (!(k in (opts.env || {}))) delete env[k];
    const child = spawn(process.execPath, args, { cwd: opts.cwd || ROOT, env });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
}
function jsonRes(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/* 1. static checks */
section('static checks');
const src = await readFile(path.join(ROOT, 'llm-augment.mjs'), 'utf8');
ok(/GEMINI_API_KEY/.test(src) && /OPENAI_API_KEY/.test(src) && /NVIDIA_API_KEY/.test(src), 'reads the three API keys from env');
ok(/https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\//.test(src), 'Gemini generateContent endpoint present');
ok(/https:\/\/api\.openai\.com\/v1\/chat\/completions/.test(src), 'OpenAI chat/completions endpoint present');
ok(/https:\/\/integrate\.api\.nvidia\.com\/v1\/chat\/completions/.test(src), 'NVIDIA chat/completions endpoint present');
const keyPatterns = [/sk-[A-Za-z0-9_-]{20,}/, /nvapi-[A-Za-z0-9_-]{16,}/, /AIza[0-9A-Za-z_-]{20,}/, /sk-or-v1-[A-Za-z0-9_-]{8,}/, /gsk_[A-Za-z0-9]{16,}/, /Bearer\s+[A-Za-z0-9_-]{20,}/];
keyPatterns.forEach((re, i) => ok(!re.test(src), 'no hardcoded key pattern #' + (i + 1)));
ok(!/openrouter|groq|cloudflare|huggingface|github models/i.test(src), 'no non-approved providers referenced');
ok(/parsePairs/.test(src) && /JSON\.parse/.test(src), 'strict JSON parsing present');
ok(/source: 'llm:' \+ provider/.test(src), 'augmented items mark source llm:<provider>');
ok(/alreadyAugmented/.test(src) && /collectExistingPairs/.test(src), 'rotation + dedupe logic present');
ok(/retries/.test(src) && /429/.test(src) && /retry-after/i.test(src), 'retry + rate-limit handling present');

const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
ok(pkg.scripts && pkg.scripts.augment === 'node llm-augment.mjs', 'package.json augment script');
ok(pkg.scripts && pkg.scripts.test === 'node test_autoupdate.mjs' && pkg.scripts.update === 'node build-live-dataset.mjs', 'existing package.json scripts intact');
const readme = await readFile(path.join(ROOT, 'README-server-training.md'), 'utf8');
ok(/GEMINI_API_KEY/.test(readme) && /OPENAI_API_KEY/.test(readme) && /NVIDIA_API_KEY/.test(readme), 'README documents all three GitHub secrets');
ok(/Settings.*Secrets.*Actions/i.test(readme), 'README explains where to add GitHub Actions secrets');
ok(/llm-augment\.mjs/.test(readme) && /train\.py/.test(readme), 'README wires llm-augment before train.py');
ok(/update-dataset\.yml/.test(readme) && /paste/i.test(readme), 'README notes manual workflow paste');
const wfPath = '.github/workflows/update-dataset.yml';
const wf = existsSync(path.join(ROOT, wfPath)) ? await readFile(path.join(ROOT, wfPath), 'utf8') : '';
ok(/build-live-dataset\.mjs/.test(wf) && /train\.py/.test(wf), 'workflow still builds dataset and trains model');
if (/llm-augment/.test(wf)) {
  ok(/secrets\.GEMINI_API_KEY/.test(wf) && /secrets\.OPENAI_API_KEY/.test(wf) && /secrets\.NVIDIA_API_KEY/.test(wf), 'workflow passes all three keys from GitHub secrets');
  ok(/run:\s*node llm-augment\.mjs/.test(wf), 'workflow runs llm-augment.mjs');
  ok(wf.indexOf('node llm-augment.mjs') < wf.indexOf('python train.py'), 'workflow runs llm-augment before train.py');
  ok(/workflow_dispatch:/.test(wf) && /provider:/.test(wf) && /max_items:/.test(wf), 'workflow_dispatch supports provider/max_items inputs');
}

/* 2. parsePairs strictness */
section('parsePairs');
let p = parsePairs('```json\n[{"q":"What is AI?","a":"AI is the simulation of human intelligence."},{"q":"What is ML?","a":"ML is a subset of AI that learns from data."}]\n```', 2);
ok(p.ok && p.pairs.length === 2 && p.pairs[0].q === 'What is AI?', 'parses fenced JSON array of pairs');
p = parsePairs('[{"q":"short","a":"x"}]', 5);
ok(!p.ok, 'rejects too-short q/a values');
p = parsePairs('not json at all', 3);
ok(!p.ok && /no JSON array/.test(p.error), 'rejects non-JSON text honestly');
p = parsePairs('[{"q":"Valid question here?","a":"Valid answer here."},{"q":"Valid question here?","a":"Valid answer here."}]', 5);
ok(p.ok && p.pairs.length === 1, 'deduplicates identical pairs');
p = parsePairs('[{"q":"Q one valid?","a":"A one valid."},{"q":"Q two valid?","a":"A two valid."},{"q":"Q three valid?","a":"A three valid."}]', 2);
ok(p.ok && p.pairs.length === 2, 'caps to requested count');
p = parsePairs('[{"q":"Valid question here?","a":"Valid answer here.","extra":1}]', 2);
ok(p.ok && p.pairs.length === 1, 'accepts object with q/a keys');

/* 3. resolveOptions bounds */
section('options');
const o1 = resolveOptions({ env: {}, provider: 'openai', maxItems: '999', pairsPerItem: '99' });
eq(o1.selected.join(','), 'openai', 'provider selection single');
ok(o1.maxItems === 50 && o1.pairsPerItem === 10, 'bounds maxItems/pairsPerItem');
const o2 = resolveOptions({ env: { AUGMENT_PROVIDER: 'all' } });
eq(o2.selected.join(','), 'gemini,openai,nvidia', 'default provider list is gemini/openai/nvidia');
const o3 = resolveOptions({ env: {}, provider: 'groq' });
ok(o3.selected.length === 0, 'unknown provider rejected');

/* 4. mocked fetch: no key -> honest skip */
section('no key skip');
const baseDoc = () => ({
  version: 1, updatedAt: '2026-01-01T00:00:00.000Z', generator: 'astra-reach',
  items: [
    { id: 'wiki:1', source: 'wikipedia', title: 'Transformer', url: 'https://en.wikipedia.org/wiki/Transformer', text: 'A transformer is a deep learning architecture based on attention. It processes sequences in parallel.', fetchedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'github:2', source: 'github', title: 'PyTorch', url: 'https://github.com/pytorch/pytorch', text: 'PyTorch is an open source machine learning framework with tensor computation and autograd.', fetchedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'wiki:3', source: 'wikipedia', title: 'Photosynthesis', url: 'https://en.wikipedia.org/wiki/Photosynthesis', text: 'Photosynthesis converts light energy into chemical energy in plants.', fetchedAt: '2026-01-01T00:00:00.000Z' }
  ]
});
let calls = [];
let fetchImpl = async (url, opts) => { calls.push({ url, opts }); throw new Error('unexpected fetch'); };
let res = await augmentDataset(baseDoc(), { env: {}, fetchImpl, log: () => {} });
ok(res.ok && res.skipped && /no API key set/.test(res.reason), 'honest skip when no keys set', res.reason);
eq(calls.length, 0, 'zero network calls when no keys');
eq(res.doc.items.length, 3, 'dataset untouched when skipped');

/* 5. mocked fetch: all three providers round-robin */
section('augment with gemini/openai/nvidia');
const keys = { GEMINI_API_KEY: 'gem-test-key-AAA111', OPENAI_API_KEY: 'sk-test-key-BBB222', NVIDIA_API_KEY: 'nvapi-test-key-CCC333' };
calls = [];
fetchImpl = async (url, opts) => {
  calls.push({ url, opts });
  if (url.indexOf('generativelanguage.googleapis.com') >= 0) {
    return jsonRes({ candidates: [{ content: { parts: [{ text: JSON.stringify([
      { q: 'Transformer kis par based hai?', a: 'Transformer attention mechanism par based hai.' },
      { q: 'Transformer sequences kaise process karta hai?', a: 'Ye sequences ko parallel process karta hai.' }
    ]) }] } }] });
  }
  if (url === 'https://api.openai.com/v1/chat/completions') {
    return jsonRes({ choices: [{ message: { content: '```json\n' + JSON.stringify([
      { q: 'PyTorch kya hai?', a: 'PyTorch ek open source machine learning framework hai.' },
      { q: 'PyTorch mein autograd kya karta hai?', a: 'Autograd gradients automatically compute karta hai.' }
    ]) + '\n```' } }] });
  }
  if (url === 'https://integrate.api.nvidia.com/v1/chat/completions') {
    return jsonRes({ choices: [{ message: { content: JSON.stringify([
      { q: 'Photosynthesis kya hai?', a: 'Photosynthesis light energy ko chemical energy mein badalta hai.' },
      { q: 'Photosynthesis plants mein kahan hota hai?', a: 'Ye plants ke chloroplasts mein hota hai.' }
    ]) } }] });
  }
  throw new Error('unexpected url ' + url);
};
res = await augmentDataset(baseDoc(), { env: keys, fetchImpl, log: () => {}, maxItems: '3', pairsPerItem: '2', nowIso: () => '2026-01-02T00:00:00.000Z' });
ok(res.ok && !res.skipped, 'augment succeeds', res.error);
eq(calls.length, 3, 'one call per selected item');
eq(res.itemsProcessed, 3, 'three items processed');
eq(res.pairsAdded, 6, 'six pairs added');
ok(res.doc.items.length === 6, 'dataset has 3 base + 3 augmented items');
const gemCall = calls.find(c => c.url.indexOf('generativelanguage.googleapis.com') >= 0);
ok(gemCall.url.indexOf('/models/gemini-2.0-flash:generateContent?key=' + encodeURIComponent(keys.GEMINI_API_KEY)) >= 0, 'Gemini endpoint + key query');
ok(JSON.parse(gemCall.opts.body).contents[0].parts[0].text.indexOf('Transformer') >= 0, 'Gemini prompt includes item context');
const oaCall = calls.find(c => c.url === 'https://api.openai.com/v1/chat/completions');
ok(oaCall.opts.headers.Authorization === 'Bearer ' + keys.OPENAI_API_KEY, 'OpenAI Bearer header');
eq(JSON.parse(oaCall.opts.body).model, 'gpt-4o-mini', 'OpenAI default model');
ok(JSON.parse(oaCall.opts.body).messages[0].content.indexOf('PyTorch') >= 0, 'OpenAI prompt includes item context');
const nvCall = calls.find(c => c.url === 'https://integrate.api.nvidia.com/v1/chat/completions');
ok(nvCall.opts.headers.Authorization === 'Bearer ' + keys.NVIDIA_API_KEY, 'NVIDIA Bearer header');
eq(JSON.parse(nvCall.opts.body).model, 'meta/llama-3.1-8b-instruct', 'NVIDIA default model');
const augGem = res.doc.items.find(it => it.id === 'llm:gemini:wiki:1');
ok(augGem && augGem.source === 'llm:gemini' && augGem.augmentedFrom === 'wiki:1' && augGem.pairs.length === 2 && /^Q: /.test(augGem.text), 'Gemini item marked source + pairs');
const augOa = res.doc.items.find(it => it.id === 'llm:openai:github:2');
ok(augOa && augOa.source === 'llm:openai' && augOa.pairs.length === 2, 'OpenAI item marked source + pairs');
const augNv = res.doc.items.find(it => it.id === 'llm:nvidia:wiki:3');
ok(augNv && augNv.source === 'llm:nvidia' && augNv.pairs.length === 2, 'NVIDIA item marked source + pairs');
ok(res.doc.updatedAt === '2026-01-02T00:00:00.000Z', 'dataset updatedAt refreshed');
ok(res.doc.items.filter(it => it.id.indexOf('llm:') !== 0).length === 3, 'original items preserved');
const serialized = JSON.stringify(res);
ok(!serialized.includes(keys.GEMINI_API_KEY) && !serialized.includes(keys.OPENAI_API_KEY) && !serialized.includes(keys.NVIDIA_API_KEY), 'keys never present in output/doc');

/* 6. dedupe on second run */
section('dedupe + rotation');
calls = [];
const second = await augmentDataset(res.doc, { env: keys, fetchImpl, log: () => {}, maxItems: '3', pairsPerItem: '2' });
ok(second.ok && second.skipped && second.pairsAdded === 0, 'second identical run adds no duplicate pairs', second.reason);
const third = await augmentDataset(res.doc, { env: { OPENAI_API_KEY: keys.OPENAI_API_KEY }, provider: 'openai', fetchImpl, log: () => {}, maxItems: '1', pairsPerItem: '1' });
ok(third.ok && third.skipped, 'single provider with duplicate response skipped', third.reason);

/* 7. single provider selection only calls that provider */
section('provider selection');
calls = [];
fetchImpl = async (url, opts) => {
  calls.push({ url, opts });
  return jsonRes({ choices: [{ message: { content: JSON.stringify([{ q: 'New unique question one?', a: 'New unique answer one.' }]) } }] });
};
res = await augmentDataset(baseDoc(), { env: keys, provider: 'nvidia', fetchImpl, log: () => {}, maxItems: '1', pairsPerItem: '1' });
ok(res.ok && !res.skipped && res.pairsAdded === 1, 'provider=nvidia single call succeeds', res.error);
eq(calls.length, 1, 'only one provider call');
ok(calls[0].url === 'https://integrate.api.nvidia.com/v1/chat/completions', 'only NVIDIA endpoint called');

/* 8. malformed response + HTTP error with redaction + retry 429 */
section('errors + retries');
calls = [];
fetchImpl = async (url, opts) => { calls.push({ url, opts }); return jsonRes({ choices: [{ message: { content: 'plain text not json' } }] }); };
res = await augmentDataset(baseDoc(), { env: { OPENAI_API_KEY: keys.OPENAI_API_KEY }, provider: 'openai', fetchImpl, log: () => {}, maxItems: '1' });
ok(res.ok && res.skipped && res.errors.length === 1, 'malformed response skipped honestly');
eq(res.pairsAdded, 0, 'malformed response adds nothing');

calls = [];
fetchImpl = async (url, opts) => { calls.push({ url, opts }); return jsonRes({ error: { message: 'bad key ' + keys.GEMINI_API_KEY } }, 401); };
res = await augmentDataset(baseDoc(), { env: { GEMINI_API_KEY: keys.GEMINI_API_KEY }, provider: 'gemini', fetchImpl, log: () => {}, retries: 0, maxItems: '1' });
ok(res.ok && res.skipped && res.errors.length === 1, 'HTTP 401 skipped honestly');
ok(res.errors[0].error.indexOf(keys.GEMINI_API_KEY) < 0 && res.errors[0].error.indexOf('[redacted]') >= 0, 'key redacted in error', res.errors[0].error);
eq(calls.length, 1, '401 not retried');

calls = [];
let attempt = 0;
fetchImpl = async (url, opts) => {
  calls.push({ url, opts });
  attempt++;
  if (attempt === 1) return jsonRes({ error: { message: 'rate limited' } }, 429, { 'retry-after': '0' });
  return jsonRes({ candidates: [{ content: { parts: [{ text: JSON.stringify([{ q: 'Retry question works?', a: 'Retry answer works.' }]) }] } }] });
};
res = await augmentDataset(baseDoc(), { env: { GEMINI_API_KEY: keys.GEMINI_API_KEY }, provider: 'gemini', fetchImpl, log: () => {}, sleepFn: async () => {}, maxItems: '1' });
ok(res.ok && !res.skipped && res.pairsAdded === 1, '429 retried then succeeded', res.error);
eq(calls.length, 2, 'retry made two calls');

calls = [];
fetchImpl = async () => { throw new TypeError('fetch failed'); };
res = await augmentDataset(baseDoc(), { env: { OPENAI_API_KEY: keys.OPENAI_API_KEY }, provider: 'openai', fetchImpl, log: () => {}, sleepFn: async () => {}, retries: 1, maxItems: '1' });
ok(res.ok && res.skipped && res.errors.length === 1 && /network error/.test(res.errors[0].error), 'network error skipped honestly');
eq(calls.length, 0, 'network error recorded without url calls counter (mock threw before push)');

/* 9. bounds: maxItems + maxPairsTotal + maxAugmented trim */
section('bounds');
calls = [];
fetchImpl = async (url, opts) => {
  calls.push({ url, opts });
  const n = calls.length;
  return jsonRes({ choices: [{ message: { content: JSON.stringify([{ q: 'Bounded question number ' + n + '?', a: 'Bounded answer number ' + n + '.' }]) } }] });
};
res = await augmentDataset(baseDoc(), { env: { OPENAI_API_KEY: keys.OPENAI_API_KEY }, provider: 'openai', fetchImpl, log: () => {}, maxItems: '2', pairsPerItem: '1' });
ok(res.ok && calls.length === 2 && res.pairsAdded === 2, 'maxItems bounds provider calls');

const many = baseDoc();
for (let i = 0; i < 8; i++) many.items.push({ id: 'extra:' + i, source: 'test', title: 'Extra ' + i, url: '', text: 'Extra text content number ' + i + ' for augmentation.', fetchedAt: '2026-01-01T00:00:00.000Z' });
const manyWithLlm = Object.assign({}, many, { items: many.items.concat(Array.from({ length: 5 }, (_, i) => ({ id: 'llm:gemini:old:' + i, source: 'llm:gemini', title: 'old ' + i, text: 'Q: old q ' + i + '?\nA: old a ' + i + '.', pairs: [{ q: 'old q ' + i + '?', a: 'old a ' + i + '.' }] }))) });
calls = [];
fetchImpl = async (url, opts) => {
  calls.push({ url, opts });
  const n = calls.length;
  return jsonRes({ choices: [{ message: { content: JSON.stringify([{ q: 'Cap question number ' + n + '?', a: 'Cap answer number ' + n + '.' }]) } }] });
};
res = await augmentDataset(manyWithLlm, { env: { OPENAI_API_KEY: keys.OPENAI_API_KEY, LLM_MAX_AUGMENTED: '6' }, provider: 'openai', fetchImpl, log: () => {}, maxItems: '3', pairsPerItem: '1' });
ok(res.ok && res.doc.items.filter(it => it.id.indexOf('llm:') === 0).length === 6, 'LLM_MAX_AUGMENTED trims old llm items', String(res.doc.items.filter(it => it.id.indexOf('llm:') === 0).length));

/* 10. CLI: missing dataset, no-key skip with file untouched */
section('CLI');
const tmp = await mkdtemp(path.join(tmpdir(), 'astra-llm-test-'));
try {
  const missing = await runNode(['llm-augment.mjs', '--dataset', path.join(tmp, 'nope.json')], { env: {} });
  ok(missing.code === 1 && /could not read dataset/.test(missing.stderr + missing.stdout), 'CLI missing dataset exits 1 honestly', missing.stdout + missing.stderr);
  const dsPath = path.join(tmp, 'astra-live-dataset.json');
  const dsText = JSON.stringify(baseDoc(), null, 2);
  await writeFile(dsPath, dsText, 'utf8');
  const skip = await runNode(['llm-augment.mjs', '--dataset', dsPath], { env: {} });
  ok(skip.code === 0 && /skipped/.test(skip.stdout), 'CLI no-key run exits 0 with honest skip', skip.stdout + skip.stderr);
  const after = await readFile(dsPath, 'utf8');
  ok(after === dsText, 'CLI no-key run leaves dataset file untouched');
} finally {
  await rm(tmp, { recursive: true, force: true });
}

console.log('\nLLM AUGMENT TEST RESULTS: ' + passed + ' passed / ' + failed + ' failed / ' + (passed + failed) + ' total');
if (failed) { console.log('\nFAILURES:'); failures.forEach(f => console.log(' - ' + f)); process.exit(1); }
