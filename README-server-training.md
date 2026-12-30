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
