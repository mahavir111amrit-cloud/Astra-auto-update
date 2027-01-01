# Astra Server Training Pipeline

Ye folder server-side training ke liye hai: live dataset se ek chhota next-token model train hota hai aur wahi model `astra-ai.html` browser mein **real forward pass** chalata hai.

## Files

| File | Kaam |
|---|---|
| `llm-augment.mjs` | Optional LLM data augmentation — Gemini / OpenAI / NVIDIA API se dataset items par grounded Q&A pairs generate karke dataset mein add karta hai (sirf env keys se) |
| `test_llm_augment.mjs` | `llm-augment.mjs` ke tests (mocked fetch, no keys hardcoded) |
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
`build-live-dataset.mjs` → naya dataset → `llm-augment.mjs` (agar API keys set hain) → `python train.py` → naya `astra-server-model.json` → auto commit.

## LLM data augmentation (API keys — sirf 3 providers)

`llm-augment.mjs` dataset ke selected items par real provider API se grounded Q&A pairs banata hai, JSON strictly validate karta hai, duplicates skip karta hai, aur naye items ko `source: "llm:<provider>"` mark karke `astra-live-dataset.json` mein append karta hai. Supported providers sirf: **Gemini (`google/gemini`)**, **OpenAI**, **NVIDIA**.

### GitHub Actions secrets kaise add karein (ek baar)

1. Repo `mahavir111amrit-cloud/Astra-auto-update` kholo.
2. **Settings → Secrets and variables → Actions → New repository secret** par jao.
3. Ye secrets add karo (jo provider chahiye wahi; sab optional hain):
   - `GEMINI_API_KEY` — Google AI Studio / Gemini API key
   - `OPENAI_API_KEY` — OpenAI API key
   - `NVIDIA_API_KEY` — NVIDIA Build / NIM API key (`nvapi-...`)
4. Koi key add nahi ki to `llm-augment.mjs` honestly skip karta hai (exit 0) aur dataset untouched rehta hai — pipeline fail nahi hota. Keys kabhi code/file/log mein embed nahi hoti, sirf env vars se aati hain aur error messages mein redact hoti hain.

### Optional env / workflow_dispatch controls

| Env / input | Default | Kaam |
|---|---|---|
| `AUGMENT_PROVIDER` / input `provider` | `all` | `all`, `gemini`, `openai`, `nvidia` |
| `MAX_ITEMS` / input `max_items` | `5` | kitne dataset items par LLM call ho (1–50) |
| `PAIRS_PER_ITEM` | `2` | har item par kitne Q&A pairs (1–10) |
| `MAX_PAIRS_TOTAL` | `30` | ek run mein max total pairs |
| `LLM_MAX_AUGMENTED` | `60` | dataset mein max `llm:*` items rakhe jaate hain (purane trim) |
| `GEMINI_MODEL` / `OPENAI_MODEL` / `NVIDIA_MODEL` | `gemini-2.0-flash` / `gpt-4o-mini` / `meta/llama-3.1-8b-instruct` | model override |

Workflow mein `llm-augment.mjs` step `python train.py` se pehle chalta hai, isliye naye LLM-generated pairs usi din ke server model training mein include ho jaate hain. Workflow file (`.github/workflows/update-dataset.yml`) GitHub App se write nahi ho sakti — updated YAML manually paste karni hogi (repo mein workflow file kholo → edit → paste → commit).

Local test:

```bash
node --check llm-augment.mjs
node test_llm_augment.mjs
```

## App commands (astra-ai.html, chat-only)

- `server model load` — `https://raw.githubusercontent.com/mahavir111amrit-cloud/Astra-auto-update/main/astra-server-model.json` fetch + validate + localStorage cache. File na mile to honest 404 message.
- `server model status` — cached metadata (trainedAt, items, epochs, steps, loss, accuracy, mode, vocab size, dim, context).
- `server model generate <prompt>` — real mean-pool → linear → softmax sampling se continuation.
- `server model next <text>` — top-5 next-token probabilities (real forward pass).
- `server model clear` — cache hatao.
- `server training status` — live check: dataset feed updatedAt/items, server model file, workflow (cron + train.py step), last GitHub Actions run, aur final LIVE / NOT LIVE verdict.

Ye server model Mera AI / Astra AI local models (`astra_my_model` / `astra_owner_model`) se alag hai — koi command conflict nahi.
