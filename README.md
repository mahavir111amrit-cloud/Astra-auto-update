# Astra AI — Server-side Auto-Update Setup (Bina App Khole)

Ye folder Astra AI ke **live dataset** ko har roz **server par** update karne ka setup deta hai.
App band ho tab bhi dataset fresh hota rahega; jab aap next time Astra AI kholenge, wo naya
dataset feed pull karke apne corpus me merge karega aur auto-train karega.

> **Seedhi baat (honest limit):** Browser me chalne wali training tab hi hoti hai jab app khula ho.
> App band hone par browser training nahi chal sakti. Server par sirf **dataset regenerate + merge**
> hota hai (real public sources se: GitHub READMEs, Hacker News Algolia, Wikipedia REST). App
> kholte hi naya data merge hota hai aur training trigger hoti hai. App band hone par browser
> notifications bhi nahi aa sakte.

Recommended option: **GitHub Actions** (Option 1). Netlify aur Vercel variants bhi included hain.

---

## Files kya hain

```
astra-auto-update/
├── build-live-dataset.mjs          # REAL fetcher (GitHub READMEs + HN Algolia + Wikipedia REST, old+new merge)
├── package.json                    # type: module; scripts: update, test
├── test_autoupdate.mjs             # tests (mocked fetch, workflow/netlify/vercel checks)
├── README.md                       # ye file
├── astra-feed-hosting.md           # 3 hosting options + limits ki detail
├── .github/workflows/update-dataset.yml   # daily GitHub Actions workflow
├── netlify.toml                    # Netlify scheduled function config
├── netlify/functions/
│   ├── update-dataset.mjs          # daily scheduled function -> Netlify Blobs
│   └── dataset.mjs                 # public JSON endpoint (CORS)
├── vercel.json                     # Vercel cron config
├── api/update-dataset.mjs          # Vercel cron endpoint (+ optional Upstash Redis)
└── public/index.html               # Netlify ke liye chhota placeholder page
```

`build-live-dataset.mjs` original fetcher hi hai (same sources, same schema:
`{version, updatedAt, generator:'astra-reach', items:[{id,source,title,url,text,fetchedAt}]}`),
bas do optional env overrides add kiye gaye hain:

| Env | Kaam |
|-----|------|
| `OUTPUT_DIR` | dataset files kahan likhni hain (default: script ke saath wali folder) |
| `MAX_ITEMS` | total items ki max limit (0/not set = no limit) |

Normal local run:

```bash
node build-live-dataset.mjs          # current folder me astra-live-dataset.json + .txt likhega
node build-live-dataset.mjs ./out    # ya specific folder me
```

---

## Option 1 (RECOMMENDED): GitHub Actions — daily auto-update

GitHub ka server har din workflow chalayega, naya dataset banayega, aur wapas repo me commit kar dega.
Astra AI ko sirf repo ki raw URL deni hai.

### Step 1 — GitHub repo banao aur ye folder push karo

1. GitHub par naya repo banao (naam jaise `astra-dataset`).
   - **Public repo recommended** hai, kyunki `raw.githubusercontent.com` URL bina login ke kaam karta hai.
   - Private repo bhi chalega (Actions + commit ke liye), lekin us raw URL ko Astra AI bina token ke
     fetch nahi kar payega — us case me Netlify/Vercel endpoint use karo (neeche) ya repo public karo.
2. Is `astra-auto-update` folder ke andar ka **saara content** repo root me push karo:

```bash
cd astra-auto-update
git init
git add .
git commit -m "Add Astra AI daily dataset auto-update"
git branch -M main
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```

> Zaroori: `.github/workflows/update-dataset.yml` repo me root ke `.github/` ke andar hona chahiye.
> Workflow ka `build-live-dataset.mjs` root me hi hai, isliye `node build-live-dataset.mjs` seedha chalega.

### Step 2 — Actions enable karo

1. GitHub repo → **Settings → Actions → General** → "Allow all actions and workflows" select karo.
2. Repo → **Actions** tab kholo. Agar workflow disabled dikhe to enable kar do.
3. Workflow file `.github/workflows/update-dataset.yml` me already ye sab hai:
   - `cron: '0 3 * * *'` (daily 03:00 UTC = 08:30 IST) + `workflow_dispatch` (manual run button)
   - `permissions: contents: write` (taaki bot commit kar sake)
   - `concurrency` (do runs ek saath na chalein), `timeout-minutes: 15`
   - `actions/checkout@v4`, `actions/setup-node@v4` (Node 20)
   - `node build-live-dataset.mjs` → `git add astra-live-dataset.json astra-live-dataset.txt` →
     change hone par `github-actions[bot]` ke naam se commit + push
4. **Actions → Update Astra live dataset → Run workflow** se pehla manual run chalao.
   Run green hone ke baad repo me `astra-live-dataset.json` aur `astra-live-dataset.txt` commit ho jayenge.

> GitHub scheduled runs kabhi kabhi 5–20 min late ho sakte hain — ye normal hai.
> Public repo me 60 din koi activity na ho to GitHub schedule pause kar sakta hai; ek manual run
> ya koi push usse wapas on kar dega.

### Step 3 — Raw URL check karo

Browser me kholo:

```
https://raw.githubusercontent.com/<your-username>/<your-repo>/main/astra-live-dataset.json
```

JSON dikhna chahiye jisme `updatedAt`, `generator: "astra-reach"`, aur `items` array ho.

### Step 4 — Astra AI me feed set karo

Astra AI chat me **exact** ye command bhejo (apni raw URL ke saath):

```
dataset feed set https://raw.githubusercontent.com/<your-username>/<your-repo>/main/astra-live-dataset.json
```

Bas! Ab har roz GitHub server par dataset update hoga. Jab bhi aap Astra AI kholenge, app naya
feed pull karega, naye items apne corpus me merge karega, aur auto-train trigger karega.
App band ho to bhi server-side update chalta rahega.

Agar app feed URL ko `astra_dataset_feed_url` me store karta hai, to `dataset feed set` wahi set kar deta hai;
baad me app load par / 30-min interval par / daily auto-train par newer feed merge hota rehta hai.

---

## Option 2: Netlify — scheduled function + Blobs

Netlify par daily `@daily` scheduled function chalega, real fetcher ko child process me run karega,
aur output **Netlify Blobs** me store karega. Ek public JSON endpoint bhi milta hai.

### Setup

1. Netlify site banao aur is folder ko deploy karo (Git repo connect karo, ya `netlify deploy`):

```bash
npm install          # @netlify/blobs dependency install karega
```

2. `netlify.toml` me already configured hai:
   - `[functions] directory = "netlify/functions"`
   - `[functions."update-dataset"] schedule = "@daily"` (daily ~00:00 UTC; exact time Netlify decide karta hai)
   - `publish = "public"` (placeholder page)
3. Deploy ke baad Netlify dashboard → **Functions** me `update-dataset` scheduled dikhega.
   Pehla run chala kar ya manually trigger karke Blobs store `astra-dataset` bhar do
   (Netlify UI se function trigger kar sakte ho; ya deploy ke baad schedule ka wait karo).
4. Public feed endpoint:

```
https://<your-site>.netlify.app/.netlify/functions/dataset
```

Ye CORS (`access-control-allow-origin: *`) ke saath stored JSON deta hai (Blobs me na ho to 404).

5. Astra AI chat me:

```
dataset feed set https://<your-site>.netlify.app/.netlify/functions/dataset
```

### Honest notes (Netlify)

- `@netlify/blobs` dependency zaroori hai (already `package.json` me hai). Netlify runtime me
  `getStore('astra-dataset')` automatically site credentials use karta hai; locally chalane ke liye
  Netlify CLI / env credentials chahiye.
- Scheduled function **sirf deploy ke baad** chalta hai, local `netlify dev` me nahi. Pehla dataset
  generate hone tak endpoint 404 dega.
- Netlify function ka execution time plan par depend karta hai (aksar ~10–30 sec synchronous,
  background/scheduled limit plan ke hisaab se). Fetcher 11 GitHub repos + HN + Wikipedia sequentially
  fetch karta hai, isliye kabhi 30 sec se zyada lag sakta hai. Agar timeout ho to **GitHub Actions**
  (Option 1) use karo — wahan 15 min ka timeout hai.

---

## Option 3: Vercel — Cron + optional Upstash Redis

Vercel cron daily `/api/update-dataset` hit karega. Handler real fetcher chalata hai; agar
`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` env vars set hain to JSON feed Upstash Redis
me store hota hai, aur `GET` request stored feed return karta hai (CORS ke saath). Bina Upstash ke
bhi endpoint har cron run par fresh JSON generate karke return karta hai (par persist nahi hota,
isliye feed URL ko baar-baar hit karna mehnga/timeout-prone ho sakta hai).

### Setup

1. Is folder ko Vercel par deploy karo (Git repo import ya `vercel`).
2. `vercel.json` me already:

```json
{ "crons": [{ "path": "/api/update-dataset", "schedule": "0 3 * * *" }] }
```

3. (Recommended) Upstash Redis database banao (free tier available) aur Vercel project →
   **Settings → Environment Variables** me add karo:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
   - optional: `ASTRA_DATASET_KEY` (default `astra:live-dataset`)
4. Deploy ke baad feed URL:

```
https://<your-project>.vercel.app/api/update-dataset
```

Pehli baar cron chalne ka wait karo (ya `curl`/browser se GET karo — wo regenerate karke store kar dega).
5. Astra AI chat me:

```
dataset feed set https://<your-project>.vercel.app/api/update-dataset
```

### Honest notes (Vercel)

- Vercel Hobby plan par cron daily allowed hai, lekin function duration limit hoti hai; is liye
  `api/update-dataset.mjs` me `maxDuration = 60` set hai (plan ke hisaab se cap ho sakta hai).
  Timeout/limit issue ho to GitHub Actions recommended hai.
- Upstash env vars ke bina feed persist nahi hota — sirf response milta hai.
- Simple alternative: Vercel cron ko GitHub workflow `workflow_dispatch` par bhejne ke liye ek chhota
  endpoint bana sakte ho jo GitHub API call kare (repo + token env me). Ye variant included nahi hai
  kyunki direct Vercel handler already real fetcher chalata hai; zyada reliable aur simple hai
  **GitHub Actions** hi use karna.

---

## Tests chalao

```bash
node --check build-live-dataset.mjs
node --check test_autoupdate.mjs
node test_autoupdate.mjs
# ya: npm test
```

Tests kya check karte hain:
- `package.json` valid JSON, `type: module`, scripts, `@netlify/blobs` dependency
- workflow YAML me cron `0 3 * * *`, `workflow_dispatch`, `contents: write`, Node 20, run line,
  bot git config, commit-if-changed + push
- Netlify `@daily` schedule config, function default export, Blobs import, CORS endpoint
- `vercel.json` cron parse, handler export, Upstash env support
- README me exact `dataset feed set https://raw.githubusercontent.com/...` command
- **Mocked fetch ke saath real fetcher run**: old dataset preserve hota hai, same-id item update hota
  hai, naye HN/Wikipedia/GitHub items add hote hain, `updatedAt` aage badhta hai, schema sahi rehta
  hai, TXT feed bhi banti hai, aur second run duplicate nahi banata.

---

## Limits — kya possible hai aur kya nahi

- **App band, server on:** dataset daily regenerate + merge hota hai (GitHub/Netlify/Vercel server par).
- **App band, browser training:** nahi ho sakti — browser me hi training code chalta hai. Next open par
  naya feed merge + auto-train hota hai.
- **App band, notifications:** nahi — browser notifications ke liye app/tab open ya push service chahiye.
- **Fetcher sirf real public sources se data leta hai** (GitHub READMEs, HN Algolia, Wikipedia REST);
  koi fake/placeholder item nahi banata. Kuch source fail ho to skip hota hai aur log me report hota hai.
- Dataset ka total text ~245KB cap ke andar rehta hai (script ka existing behaviour).
