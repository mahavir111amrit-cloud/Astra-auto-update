# Astra Server Training Pipeline

Ye folder server-side training ke liye hai: live dataset se ek chhota next-token model train hota hai aur wahi model `astra-ai.html` browser mein **real forward pass** chalata hai.

## Files

| File | Kaam |
|---|---|
| `train.py` | PyTorch training script — dataset se vocab + model train karke `astra-server-model.json` export karta hai (existing model ho to weights reuse karke fast fine-tune) |
| `requirements.txt` | `torch>=2.2.0` |
| `llm-augment.mjs` | Real LLM Q&A augmentation — sirf env keys se, koi key na ho to honest skip, duplicate pairs skip |
| `update-dataset.yml` | Updated GitHub Actions workflow — daily incremental dataset refresh + all-provider LLM augmentation + fast fine-tune `train.py` + model commit (pip cache, 3 epochs default, 25-min timeout) |
| `astra-server-model.json` | Latest trained model export (app isi file ko fetch + validate karta hai) |
| `astra-live-dataset.json` | Live dataset feed (app ka dataset feed URL) |

## Daily workflow (03:00 UTC / 08:30 IST)

`build-live-dataset.mjs` (purane items merge + naye public items) → `llm-augment.mjs` (available provider keys se real Q&A, duplicate skip, MAX_CALLS=24) → `python train.py --epochs 3` (existing model weights reuse karke fast fine-tune) → naya `astra-server-model.json` + `.pt` → auto commit.

Workflow mein pip cache, concurrency lock aur 25-min timeout set hai. Koi provider key na ho to augmentation honestly skip hota hai (koi fake pair nahi).

## GitHub setup (ek baar karna hai)

GitHub connector workflow files write nahi kar sakta, isliye workflow file manually paste karni hogi:

1. Repo `mahavir111amrit-cloud/Astra-auto-update` kholo.
2. Root mein `train.py`, `requirements.txt`, `llm-augment.mjs`, `astra-server-model.json` already committed hain.
3. Browser mein `.github/workflows/update-dataset.yml` kholo → edit → `work/server-llm-augment/update-dataset.yml` ka poora content paste karke commit karo.
4. Actions tab → workflow "Update Astra live dataset + train server model" → **Run workflow** se pehli baar manually chalao.

### Optional Actions secrets (sirf augmentation ke liye)

Settings → Secrets and variables → Actions mein jo providers use karne ho unki keys add karo: `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, `GEMINI_API_KEY`, `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, `HUGGINGFACE_API_KEY` (ya `HF_TOKEN`), `OPENAI_API_KEY`. `GITHUB_TOKEN` GitHub automatically deta hai. Jo key set nahi hogi us provider ke liye augmentation honestly skip hogi.

## App side — Astra Repo Connect

App mein Connectors view se one-click `repo connect` (ya chat commands) repo ko Reach source + dataset feed URL set karta hai, `astra-server-model.json` sync karta hai, aur daily automatic update + incremental fast fine-tune (sirf naye/changed items, purane weights reuse) chalata hai. Commands: `repo connect`, `repo status`, `repo sync`, `repo train`, `repo disconnect`, `repo auto on|off|status`, `auto train on|off|status`.

Ye server model Mera AI / Astra AI local models (`astra_my_model` / `astra_owner_model`) se alag hai — koi command conflict nahi.

## LLM augmentation provider table

| Provider | Secret(s) | Default model | Override env |
|---|---|---|---|
| OpenRouter | `OPENROUTER_API_KEY` | `openai/gpt-4o-mini` | `OPENROUTER_MODEL` |
| Groq | `GROQ_API_KEY` | `llama-3.3-70b-versatile` | `GROQ_MODEL` |
| NVIDIA Build (NIM) | `NVIDIA_API_KEY` | `meta/llama-3.1-70b-instruct` | `NVIDIA_MODEL` |
| Google AI Studio (Gemini) | `GEMINI_API_KEY` | `gemini-2.0-flash` | `GEMINI_MODEL` |
| GitHub Models | `GITHUB_TOKEN` (built-in) | `openai/gpt-4o-mini` | `GITHUB_MODEL` |
| Cloudflare Workers AI | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | `@cf/meta/llama-3.1-8b-instruct` | `CLOUDFLARE_MODEL` |
| Hugging Face | `HUGGINGFACE_API_KEY` or `HF_TOKEN` | `Qwen/Qwen2.5-7B-Instruct` | `HUGGINGFACE_MODEL` |
| OpenAI | `OPENAI_API_KEY` | `gpt-4o-mini` | `OPENAI_MODEL` |

## Tests

```bash
node --check llm-augment.mjs
node --check test_llm_augment.mjs
node test_llm_augment.mjs
```
