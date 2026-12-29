#!/usr/bin/env node
// Tests for astra-auto-update. Run: node test_autoupdate.mjs  (no npm install needed)
import { readFile, writeFile, mkdtemp, rm, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
const failures = [];
function ok(cond, name) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; failures.push(name); console.log('  FAIL  ' + name); }
}
function section(name) { console.log('\n# ' + name); }
async function read(rel) { return readFile(path.join(ROOT, rel), 'utf8'); }
function runNode(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...(opts.env || {}) } });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
}

/* 1. package.json */
section('package.json');
let pkg = null;
try { pkg = JSON.parse(await read('package.json')); ok(true, 'package.json is valid JSON'); }
catch (e) { ok(false, 'package.json is valid JSON: ' + e.message); }
ok(pkg && pkg.type === 'module', 'package.json has "type": "module"');
ok(pkg && pkg.scripts && pkg.scripts.update === 'node build-live-dataset.mjs', 'package.json update script runs build-live-dataset.mjs');
ok(pkg && pkg.scripts && pkg.scripts.test === 'node test_autoupdate.mjs', 'package.json test script runs test_autoupdate.mjs');
ok(pkg && pkg.dependencies && Boolean(pkg.dependencies['@netlify/blobs']), 'package.json declares @netlify/blobs dependency');

/* 2. GitHub Actions workflow sanity */
section('GitHub Actions workflow');
const wfPath = '.github/workflows/update-dataset.yml';
const wfExists = existsSync(path.join(ROOT, wfPath));
ok(wfExists, 'workflow file exists at ' + wfPath);
const wf = wfExists ? await read(wfPath) : '';
ok(/on:\s*[\s\S]*?schedule:/.test(wf) && /cron:\s*['"]0 3 \* \* \*['"]/.test(wf), "workflow has daily cron '0 3 * * *'");
ok(/workflow_dispatch/.test(wf), 'workflow supports workflow_dispatch');
ok(/permissions:\s*[\s\S]*?contents:\s*write/.test(wf), 'workflow requests contents: write');
ok(/concurrency:/.test(wf), 'workflow defines concurrency');
ok(/timeout-minutes:\s*\d+/.test(wf), 'job has timeout-minutes');
ok(/actions\/checkout@v4/.test(wf), 'workflow checks out repo (actions/checkout@v4)');
ok(/actions\/setup-node@v4/.test(wf) && /node-version:\s*['"]?20['"]?/.test(wf), 'workflow sets up Node 20');
ok(/run:\s*node build-live-dataset\.mjs/.test(wf), 'workflow runs node build-live-dataset.mjs');
ok(/git config user\.name\s+"?github-actions\[bot\]"?/.test(wf), 'workflow configures github-actions[bot] git user.name');
ok(/git config user\.email/.test(wf), 'workflow configures git user.email');
ok(/git add astra-live-dataset\.json astra-live-dataset\.txt/.test(wf), 'workflow stages both dataset files');
ok(/git diff --cached --quiet/.test(wf), 'workflow commits only if dataset changed');
ok(/git commit/.test(wf) && /git push/.test(wf), 'workflow commits and pushes');

/* 3. Netlify scheduled function config */
section('Netlify scheduled function');
const tomlExists = existsSync(path.join(ROOT, 'netlify.toml'));
ok(tomlExists, 'netlify.toml exists');
const toml = tomlExists ? await read('netlify.toml') : '';
ok(/\[functions\."update-dataset"\]/.test(toml), 'netlify.toml configures update-dataset function');
ok(/schedule\s*=\s*["']@daily["']/.test(toml), "netlify.toml sets schedule = '@daily'");
ok(/\[functions\]\s*[\s\S]*?directory\s*=\s*["']netlify\/functions["']/.test(toml), 'netlify.toml points to netlify/functions');
const nfExists = existsSync(path.join(ROOT, 'netlify/functions/update-dataset.mjs'));
ok(nfExists, 'netlify/functions/update-dataset.mjs exists');
const nf = nfExists ? await read('netlify/functions/update-dataset.mjs') : '';
ok(/from ['"]@netlify\/blobs['"]/.test(nf), 'Netlify function imports @netlify/blobs');
ok(/build-live-dataset\.mjs/.test(nf) && /spawn\(/.test(nf), 'Netlify function runs the real build-live-dataset.mjs');
ok(/export default async function/.test(nf), 'Netlify function has default export');
const dsExists = existsSync(path.join(ROOT, 'netlify/functions/dataset.mjs'));
ok(dsExists, 'netlify/functions/dataset.mjs endpoint exists');
const ds = dsExists ? await read('netlify/functions/dataset.mjs') : '';
ok(/access-control-allow-origin/.test(ds), 'Netlify dataset endpoint sets CORS header');
ok(/export default async function/.test(ds), 'Netlify dataset endpoint has default export');

/* 4. Vercel cron variant */
section('Vercel cron variant');
let vercel = null;
try { vercel = JSON.parse(await read('vercel.json')); ok(true, 'vercel.json is valid JSON'); }
catch (e) { ok(false, 'vercel.json is valid JSON: ' + e.message); }
ok(vercel && Array.isArray(vercel.crons) && vercel.crons.some(c => c.path === '/api/update-dataset' && c.schedule === '0 3 * * *'), "vercel.json has cron path /api/update-dataset at '0 3 * * *'");
const apiExists = existsSync(path.join(ROOT, 'api/update-dataset.mjs'));
ok(apiExists, 'api/update-dataset.mjs exists');
const api = apiExists ? await read('api/update-dataset.mjs') : '';
ok(/export default async function handler/.test(api), 'Vercel API has default handler export');
ok(/build-live-dataset\.mjs/.test(api) && /spawn\(/.test(api), 'Vercel API runs the real build-live-dataset.mjs');
ok(/UPSTASH_REDIS_REST_URL/.test(api) && /UPSTASH_REDIS_REST_TOKEN/.test(api), 'Vercel API supports optional Upstash Redis storage');
ok(/maxDuration/.test(api), 'Vercel API sets maxDuration');

/* 5. README + hosting doc */
section('README and hosting notes');
const readme = await read('README.md');
ok(/dataset feed set/.test(readme), "README contains exact 'dataset feed set' command");
ok(/dataset feed set https:\/\/raw\.githubusercontent\.com\//.test(readme), 'README shows dataset feed set <raw.githubusercontent.com URL>');
ok(/GitHub Actions/.test(readme), 'README covers GitHub Actions');
ok(/Netlify/.test(readme), 'README covers Netlify option');
ok(/Vercel/.test(readme), 'README covers Vercel option');
ok(/Hinglish|Hindi|roz|app kholte/i.test(readme), 'README is written in Hinglish');
const host = await read('astra-feed-hosting.md');
ok(/GitHub Actions/.test(host) && /Netlify/.test(host) && /Vercel/.test(host), 'astra-feed-hosting.md compares all 3 options');
ok(/closed|band|bandh/i.test(host) && /next open|agli baar|next time/i.test(host), 'astra-feed-hosting.md states app-closed limits honestly');

/* 6. Real fetcher with mocked fetch: old + new merge */
section('build-live-dataset.mjs with mocked fetch');
const tmp = await mkdtemp(path.join(tmpdir(), 'astra-test-'));
try {
  const OLD_TIME = '2020-01-01T00:00:00.000Z';
  const oldDoc = {
    version: 1,
    updatedAt: OLD_TIME,
    generator: 'astra-reach',
    items: [
      { id: 'legacy:keep-me', source: 'legacy', title: 'Old kept item', url: 'https://example.com/old', text: 'OLD KEEP TEXT should survive forever.', fetchedAt: OLD_TIME },
      { id: 'github:pytorch/pytorch', source: 'github', title: 'old pytorch title', url: 'https://github.com/pytorch/pytorch', text: 'STALE PYTORCH TEXT', fetchedAt: OLD_TIME }
    ]
  };

  const mockFile = path.join(tmp, 'mock-fetch.mjs');
  await writeFile(mockFile, `
let wikiId = 900;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith('https://api.github.com/repos/')) {
    const repo = u.replace('https://api.github.com/repos/', '');
    return json({ full_name: repo, description: 'Mock repo ' + repo, stargazers_count: 123, language: 'Python', license: { spdx_id: 'MIT' } });
  }
  if (u.startsWith('https://raw.githubusercontent.com/')) {
    return new Response('# Mock README for ' + u + '\\n\\nThis is fresh mocked content.', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  if (u.startsWith('https://hn.algolia.com/api/v1/search?')) {
    return json({ hits: [
      { objectID: '111', title: 'Mock HN Front Story', url: 'https://example.com/hn1', points: 50, num_comments: 10, author: 'alice' },
      { objectID: '112', title: 'Mock HN Second Story', url: 'https://example.com/hn2', points: 20, num_comments: 3, author: 'bob' }
    ] });
  }
  if (u.startsWith('https://hn.algolia.com/api/v1/search_by_date?')) {
    return json({ hits: [
      { objectID: '113', title: 'Mock HN Newest Story', url: 'https://example.com/hn3', points: 5, num_comments: 1, author: 'carol', story_text: '<p>Newest story body</p>' }
    ] });
  }
  if (u.startsWith('https://en.wikipedia.org/api/rest_v1/page/summary/')) {
    const title = decodeURIComponent(u.split('/').pop()).replace(/_/g, ' ');
    return json({ pageid: ++wikiId, title, extract: 'Mock Wikipedia extract for ' + title + '.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(title) } } });
  }
  return new Response('not found', { status: 404 });
};
export {};
`);
  const outDir = path.join(tmp, 'out');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'astra-live-dataset.json'), JSON.stringify(oldDoc, null, 2));
  const run = await runNode(['--import', pathToFileURL(mockFile).href, 'build-live-dataset.mjs', outDir]);
  ok(run.code === 0, 'fetcher exits 0 with mocked fetch (stderr: ' + run.stderr.slice(0, 200).replace(/\n/g, ' ') + ')');

  let newDoc = null;
  try { newDoc = JSON.parse(await readFile(path.join(outDir, 'astra-live-dataset.json'), 'utf8')); ok(true, 'fetcher wrote valid astra-live-dataset.json'); }
  catch (e) { ok(false, 'fetcher wrote valid astra-live-dataset.json: ' + e.message); }

  if (newDoc) {
    ok(newDoc.version === 1 && newDoc.generator === 'astra-reach', 'schema version=1 generator=astra-reach preserved');
    ok(typeof newDoc.updatedAt === 'string' && newDoc.updatedAt !== OLD_TIME && new Date(newDoc.updatedAt) > new Date(OLD_TIME), 'updatedAt advanced beyond old timestamp');
    const byId = new Map((newDoc.items || []).map(i => [i.id, i]));
    ok(byId.has('legacy:keep-me'), 'old item not present in fresh fetch is preserved');
    ok(byId.get('legacy:keep-me') && byId.get('legacy:keep-me').text === 'OLD KEEP TEXT should survive forever.', 'preserved old item text is unchanged');
    const pt = byId.get('github:pytorch/pytorch');
    ok(Boolean(pt) && pt.fetchedAt !== OLD_TIME, 'same-id old item was updated (fetchedAt refreshed)');
    ok(Boolean(pt) && /Mock README for/.test(pt.text), 'same-id old item text replaced with fresh content');
    ok(byId.has('hn:111') && byId.has('hn:112') && byId.has('hn:113'), 'new HN items added from mocked Algolia');
    ok((newDoc.items || []).filter(i => i.source === 'wikipedia').length === 6, 'all 6 Wikipedia items added from mocked REST');
    ok((newDoc.items || []).filter(i => i.source === 'github').length === 11, 'all 11 GitHub repos fetched');
    ok((newDoc.items || []).every(i => i.id && i.source && i.title && i.url && i.text && i.fetchedAt), 'all items match {id,source,title,url,text,fetchedAt} schema');
  }
  const txtPath = path.join(outDir, 'astra-live-dataset.txt');
  let txtOk = false, txt = '';
  try { txt = await readFile(txtPath, 'utf8'); txtOk = true; } catch (e) {}
  ok(txtOk, 'fetcher wrote astra-live-dataset.txt');
  ok(txtOk && /Old kept item/.test(txt) && /Mock HN Front Story/.test(txt), 'TXT feed contains old and new items');
  ok(txtOk && /new this run: 19/.test(txt), 'TXT summary reports 19 new items this run');

  // second run into same dir: old items (including previously new HN/wiki) should remain, new run should update
  const run2 = await runNode(['--import', pathToFileURL(mockFile).href, 'build-live-dataset.mjs', outDir]);
  ok(run2.code === 0, 'second fetcher run exits 0');
  let doc2 = null;
  try { doc2 = JSON.parse(await readFile(path.join(outDir, 'astra-live-dataset.json'), 'utf8')); } catch (e) {}
  ok(doc2 && new Date(doc2.updatedAt) >= new Date(newDoc.updatedAt), 'second run advances/preserves updatedAt');
  ok(doc2 && doc2.items.some(i => i.id === 'legacy:keep-me'), 'second run still preserves old legacy item');
  ok(doc2 && doc2.items.length === (newDoc ? newDoc.items.length : -1), 'second run does not duplicate items');

  // MAX_ITEMS env override (optional feature)
  const outDir3 = path.join(tmp, 'out3');
  await mkdir(outDir3, { recursive: true });
  const run3 = await runNode(['--import', pathToFileURL(mockFile).href, 'build-live-dataset.mjs', outDir3], { env: { MAX_ITEMS: '5' } });
  let doc3 = null;
  try { doc3 = JSON.parse(await readFile(path.join(outDir3, 'astra-live-dataset.json'), 'utf8')); } catch (e) {}
  ok(run3.code === 0 && doc3 && doc3.items.length === 5, 'MAX_ITEMS env caps item count');
} finally {
  await rm(tmp, { recursive: true, force: true });
}

/* summary */
console.log('\n========================================');
console.log(`TOTAL: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
if (failed) {
  console.log('Failed tests:\n- ' + failures.join('\n- '));
  process.exit(1);
}
console.log('ALL TESTS PASSED');
