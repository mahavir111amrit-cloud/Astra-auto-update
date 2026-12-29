# Astra AI Dataset Feed — 3 Hosting Options aur Honest Limits

Astra AI ka live dataset server-side daily update karne ke 3 tareeke. **GitHub Actions recommended**
hai kyunki wo sabse simple, free, aur reliable hai.

## Comparison

| | GitHub Actions (Recommended) | Netlify Scheduled Function | Vercel Cron |
|---|---|---|---|
| Trigger | Daily `0 3 * * *` UTC + manual `workflow_dispatch` | `@daily` (Netlify schedule) | `0 3 * * *` UTC |
| Real fetcher | `node build-live-dataset.mjs` seedha | Child process me wahi script | Child process me wahi script |
| Storage | Repo me commit (`astra-live-dataset.json/.txt`) | Netlify Blobs (`astra-dataset` store) | Optional Upstash Redis; bina uske response-only |
| Public feed URL | `https://raw.githubusercontent.com/<user>/<repo>/main/astra-live-dataset.json` | `https://<site>.netlify.app/.netlify/functions/dataset` | `https://<project>.vercel.app/api/update-dataset` |
| Setup effort | Sabse kam (repo push + Actions on) | Medium (deploy + Blobs + pehla run) | Medium (deploy + optional Upstash) |
| Timeout safety | 15 min job timeout — comfortable | Plan-dependent, often short (~10–30s) | `maxDuration: 60` (plan cap) |
| Extra deps | Koi nahi (Node 20 built-in fetch) | `@netlify/blobs` | Koi nahi (Upstash REST via fetch) |
| Public repo needed? | Haan, raw URL ke liye (private repo raw URL bina token fetch nahi hota) | Nahi | Nahi |

## Option 1 — GitHub Actions (Recommended)

1. Repo banao, is folder ka content root me push karo.
2. Actions enable karo; workflow daily 03:00 UTC par chalta hai (manual Run workflow bhi hai).
3. Workflow: checkout → Node 20 → `node build-live-dataset.mjs` → changed files commit by
   `github-actions[bot]` → push (permissions `contents: write`, concurrency group, 15-min timeout).
4. Raw URL browser me verify karo, phir Astra AI chat me:

```
dataset feed set https://raw.githubusercontent.com/<your-username>/<your-repo>/main/astra-live-dataset.json
```

**Limits / notes**
- GitHub cron runs kabhi delay ho sakte hain (minutes).
- Public repo me 60 din inactivity par scheduled workflow disable ho sakta hai — manual run/push se on.
- Private repo: Actions aur commit chalenge, lekin `raw.githubusercontent.com` URL publicly readable
  nahi hota. Private repo chahiye to Netlify/Vercel endpoint (ya koi proxy) use karo, ya dataset repo
  public rakho (isme sirf public sources ka data hota hai).
- Har run me naya dataset purane items ke saath merge hota hai; same-id items update hote hain.

## Option 2 — Netlify Scheduled Function + Blobs

- `netlify.toml`: `[functions."update-dataset"] schedule = "@daily"`, functions dir `netlify/functions`.
- `netlify/functions/update-dataset.mjs`: real `build-live-dataset.mjs` ko child process me chalata hai,
  output `astra-live-dataset.json` + `.txt` Netlify Blobs store `astra-dataset` me save karta hai.
- `netlify/functions/dataset.mjs`: Blobs se JSON serve karta hai, CORS `*` ke saath.
- Zaroori: `npm install` (ya Netlify build) se `@netlify/blobs` install ho; site deploy ho; Blobs
  store runtime me automatically available hota hai.
- Feed URL: `https://<site>.netlify.app/.netlify/functions/dataset`

**Limits / notes**
- Scheduled function deploy ke baad hi chalta hai, local dev me nahi; pehla run hone tak endpoint 404.
- Function timeout plan-dependent hai; fetcher sequential hai aur kabhi 30s+ le sakta hai. Timeout ho
  to GitHub Actions use karo.
- Netlify Blobs store function ke pehle successful run ke baad hi data rakhega.

## Option 3 — Vercel Cron (+ optional Upstash Redis)

- `vercel.json`: cron `/api/update-dataset` schedule `0 3 * * *`.
- `api/update-dataset.mjs`: real fetcher child process me chalata hai; `maxDuration = 60`.
- Agar `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` env set hain to JSON Upstash Redis me
  `astra:live-dataset` key par store hota hai; GET stored feed return karta hai. Bina env ke har GET
  fresh generate karta hai (persist nahi).
- Feed URL: `https://<project>.vercel.app/api/update-dataset`
- Simple alternative (documented, included nahi): Vercel cron se GitHub `workflow_dispatch` API ko
  trigger karna aur feed GitHub raw URL se lena — par direct handler already fetcher chalata hai, aur
  GitHub Actions khud recommended hai.

**Limits / notes**
- Vercel plan ke hisaab se cron frequency aur function duration caps hote hain; Hobby par daily cron
  allowed hai par lamba function timeout ho sakta hai.
- Bina Upstash ke reliable daily persistence nahi milti.

## Global honest limits (sab options par lagu)

1. **App band = server dataset update only.** Browser me training code chalta hai, isliye app band
   hone par model training nahi hoti. Next time app kholne par wo naya feed pull karke merge karta hai
   aur auto-train (load / 30-min / daily trigger) chalata hai.
2. **App band = koi browser notification nahi.** Notifications ke liye app/tab open ya push service
   chahiye.
3. **Fetcher real public sources use karta hai** — GitHub READMEs, Hacker News Algolia, Wikipedia REST.
   Koi API key nahi chahiye; fail hui source skip hoti hai aur error report hoti hai. Fake items nahi
   banaye jaate.
4. **Astra AI feed URL** `dataset feed set <feed URL>` se set hota hai; feed me naye items aane par hi
   app ke corpus me kuch naya merge hota hai.
