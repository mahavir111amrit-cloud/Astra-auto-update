# Astra Server Training Pipeline

Ye folder server-side training ke liye hai: live dataset se ek chhota next-token model train hota hai aur wahi model `astra-ai.html` browser mein **real forward pass** chalata hai.

## Files

| File | Kaam |
|---|---|
| `train.py` | PyTorch training script — dataset se vocab + model train karke `astra-server-model.json` export karta hai |
| `requirements.txt` | `torch>=2.2.0` |
| `update-dataset.yml` | Updated GitHub Actions workflow — daily dataset refresh + `train.py` + model commit |
| `astra-server-model.json` | Latest trained model export (~1.1 MB, 47 items, vocab 2000, dim 32, context 4) |
| `astra-live-dataset.json` | Wo dataset snapshot jis par ye model train hua (47 items) |

## Model architecture (exactly what `train.py` trains and the app runs)

- Tokenizer: lowercase, regex `[a-z0-9']+`, vocab = top 2000 tokens (min frequency 2) + `<unk>` (id 0) + `<pad>` (id 1).
- Embedding: `[vocab][32]` (flat row-major `token * 32 + d`).
- Linear: `[vocab][32]` weights + `[vocab]` bias.
- Forward: context token ids (last 4, left-padded with `<pad>`) → mean-pool embeddings → linear → softmax next-token logits.
- Fresh run: 8 epochs, lr 0.005, batch 128, Adam. Fine-tune run (jab existing `astra-server-model.json` ho): 4 epochs, lr 0.001, `historyCount + 1`.

## GitHub setup (ek baar karna hai)

GitHub connector workflow files write nahi kar sakta, isliye workflow file manually paste karni hogi:

1. Repo `mahavir111amrit-cloud/Astra-auto-update` kholo.
2. Root mein ye files commit karo: `train.py`, `requirements.txt`, `astra-server-model.json` (aur chaho to `astra-server-model.pt`).
3. Browser mein `.github/workflows/update-dataset.yml` kholo → edit → is folder ki `update-dataset.yml` ka poora content paste karke commit karo.
4. Actions tab → workflow "Update Astra live dataset + train server model" → **Run workflow** se pehli baar manually chalao.

Uske baad daily 03:00 UTC (08:30 IST) par:
`build-live-dataset.mjs` → naya dataset → `python train.py` → naya `astra-server-model.json` → auto commit.

## App commands (astra-ai.html, chat-only)

- `server model load` — `https://raw.githubusercontent.com/mahavir111amrit-cloud/Astra-auto-update/main/astra-server-model.json` fetch + validate + localStorage cache. File na mile to honest 404 message.
- `server model status` — cached metadata (trainedAt, items, epochs, steps, loss, accuracy, mode, vocab size, dim, context).
- `server model generate <prompt>` — real mean-pool → linear → softmax sampling se continuation.
- `server model next <text>` — top-5 next-token probabilities (real forward pass).
- `server model clear` — cache hatao.
- `server training status` — live check: dataset feed updatedAt/items, server model file, workflow (cron + train.py step), last GitHub Actions run, aur final LIVE / NOT LIVE verdict.

Ye server model Mera AI / Astra AI local models (`astra_my_model` / `astra_owner_model`) se alag hai — koi command conflict nahi.

---

## LLM augmentation (`llm-augment.mjs`) — all provider keys

`llm-augment.mjs` runs **before** `train.py`. It reads `astra-live-dataset.json`, and for each available API key in the environment calls that provider's **real** chat API to generate additional Q&A training pairs per dataset item/topic. Generated pairs are strict-JSON validated, deduplicated, bounded (`MAX_ITEMS`, `COUNT`, `MAX_CALLS`), and appended to `astra-live-dataset.json` with `source: "llm-augment:<provider>"` (plus `generatedBy`, `model`, `baseItemId`, `topic`). No key => honest skip (dataset unchanged). Keys are read from env only — never hardcoded, never logged.

Supported providers and the exact GitHub Actions secret names:

| Provider | Secret(s) | Default model | Override env |
|---|---|---|---|
| OpenRouter | `OPENROUTER_API_KEY` | `openai/gpt-4o-mini` | `OPENROUTER_MODEL` |
| Groq | `GROQ_API_KEY` | `llama-3.3-70b-versatile` | `GROQ_MODEL` |
| NVIDIA Build (NIM) | `NVIDIA_API_KEY` | `meta/llama-3.1-70b-instruct` | `NVIDIA_MODEL` |
| Google AI Studio (Gemini) | `GEMINI_API_KEY` | `gemini-2.0-flash` | `GEMINI_MODEL` |
| GitHub Models | `GITHUB_TOKEN` (built-in Actions token, `models: read`) | `openai/gpt-4o-mini` | `GITHUB_MODEL` |
| Cloudflare Workers AI | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | `@cf/meta/llama-3.1-8b-instruct` | `CLOUDFLARE_MODEL` |
| Hugging Face | `HUGGINGFACE_API_KEY` or `HF_TOKEN` | `Qwen/Qwen2.5-7B-Instruct` | `HUGGINGFACE_MODEL` |
| OpenAI | `OPENAI_API_KEY` | `gpt-4o-mini` | `OPENAI_MODEL` |

Limits / env:

| Env | Default | Kaam |
|---|---|---|
| `MAX_ITEMS` | `3` | Kitne base dataset items par augment karna hai (1–50) |
| `AUGMENT_COUNT` (or `COUNT`) | `3` | Har item/provider se kitne Q&A pairs (1–10) |
| `MAX_CALLS` | `24` | Total provider calls ki hard limit (1–100) |
| `AUGMENT_PROVIDER` | empty | Sirf ek provider use karo (empty = sab available keys) |
| `DATASET_PATH` | `astra-live-dataset.json` | Dataset path |

CLI:

```bash
node llm-augment.mjs
node llm-augment.mjs --dataset astra-live-dataset.json --provider gemini --count 3 --max-items 3
```

### GitHub Actions secrets add karna (manual — ek baar)

Repo `mahavir111amrit-cloud/Astra-auto-update` → **Settings → Secrets and variables → Actions → New repository secret**. Ye secrets add karo (jo providers use karne ho):

- `OPENROUTER_API_KEY`
- `GROQ_API_KEY`
- `NVIDIA_API_KEY`
- `GEMINI_API_KEY`
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
- `HUGGINGFACE_API_KEY` (or `HF_TOKEN`)
- `OPENAI_API_KEY`
- `GITHUB_TOKEN` is workflow ke liye GitHub automatically deta hai; alag secret ki zaroorat nahi (agar alag PAT use karna ho to `GITHUB_TOKEN` secret override kar sakte ho).

Jo secret set nahi hoga, us provider ke liye script honestly skip karegi — koi fake pair nahi banega.

### Workflow file paste (manual — GitHub connector workflow files write nahi kar sakta)

Updated workflow `work/server-llm-augment/update-dataset.yml` (repo mein `.github/workflows/update-dataset.yml`) manually paste karo:

1. GitHub par repo → `.github/workflows/update-dataset.yml` → edit (pencil icon).
2. `work/server-llm-augment/update-dataset.yml` ka poora content paste karke commit karo.
3. Actions tab → workflow **"Update Astra live dataset + train server model"** → **Run workflow**.
4. Inputs optional hain: `provider` (empty = all keys), `count` (default 3), `max_items` (default 3).

Workflow order: `build-live-dataset.mjs` → `llm-augment.mjs` (all available provider keys) → `train.py` → commit dataset + model.

Tests:

```bash
node --check llm-augment.mjs
node --check test_llm_augment.mjs
node test_llm_augment.mjs
```
