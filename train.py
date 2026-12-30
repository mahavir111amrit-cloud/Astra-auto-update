#!/usr/bin/env python3
"""
Astra server-side training pipeline.

Reads astra-live-dataset.json (the same feed the app uses), builds a word-level
vocabulary from title + text of every item, and trains a small next-token model:

    token ids (context window = 4)
      -> Embedding(V, 32)
      -> mean-pool over the context positions
      -> Linear(32, V) + bias
      -> softmax next-token logits

The trained weights are exported to astra-server-model.json (flat arrays) so
astra-ai.html can run the exact same forward pass in the browser:

    embedding: [V * dim]   row-major, token id * dim + d
    weights:   [V * dim]   row-major, vocab id * dim + d
    bias:      [V]

If a previous astra-server-model.json exists in the working directory the
script fine-tunes it (mode = "finetune", historyCount + 1, lower LR) instead
of starting from scratch (mode = "fresh").
"""
import argparse
import json
import math
import os
import random
import re
import time
from collections import Counter

import torch
import torch.nn as nn
import torch.nn.functional as F

TOKEN_RE = re.compile(r"[a-z0-9']+")
UNK_ID = 0
PAD_ID = 1
SPECIALS = ["<unk>", "<pad>"]

DEFAULT_CONFIG = {
    "dim": 32,
    "context": 4,
    "maxVocab": 2000,
    "minFreq": 2,
    "seed": 1337,
    "batchSize": 128,
    "learningRate": 0.005,
    "epochs": 8,
}
FINETUNE_CONFIG = {
    "epochs": 4,
    "learningRate": 0.001,
}


def tokenize(text):
    return TOKEN_RE.findall(str(text or "").lower())


def item_text(it):
    # Title + text (same order the dataset builder stores them).
    return (str(it.get("title") or "") + "\n" + str(it.get("text") or ""))


def build_vocab(items, max_vocab, min_freq):
    counts = Counter()
    for it in items:
        counts.update(tokenize(item_text(it)))
    ranked = [w for w, c in counts.most_common() if c >= min_freq]
    ranked = ranked[: max(0, max_vocab - len(SPECIALS))]
    vocab = SPECIALS + ranked
    index = {w: i for i, w in enumerate(vocab)}
    return vocab, index, counts


def encode(text, index):
    return [index.get(w, UNK_ID) for w in tokenize(text)]


def build_windows(items, index, context):
    windows = []
    for it in items:
        ids = encode(item_text(it), index)
        if len(ids) < 2:
            continue
        for i in range(1, len(ids)):
            ctx = ids[max(0, i - context):i]
            if len(ctx) < context:
                ctx = [PAD_ID] * (context - len(ctx)) + ctx
            windows.append((ctx, ids[i]))
    return windows


class AstraLM(nn.Module):
    def __init__(self, vocab_size, dim, context):
        super().__init__()
        self.vocab_size = vocab_size
        self.dim = dim
        self.context = context
        self.embedding = nn.Embedding(vocab_size, dim)
        self.linear = nn.Linear(dim, vocab_size)

    def forward(self, ctx_ids):
        # ctx_ids: [batch, context]
        emb = self.embedding(ctx_ids)            # [batch, context, dim]
        pooled = emb.mean(dim=1)                 # mean-pool over context
        return self.linear(pooled)               # [batch, vocab]


def evaluate(model, windows, batch_size):
    model.eval()
    total_loss = 0.0
    correct = 0
    total = 0
    with torch.no_grad():
        for i in range(0, len(windows), batch_size):
            batch = windows[i:i + batch_size]
            x = torch.tensor([w[0] for w in batch], dtype=torch.long)
            y = torch.tensor([w[1] for w in batch], dtype=torch.long)
            logits = model(x)
            loss = F.cross_entropy(logits, y, reduction="sum")
            total_loss += float(loss.item())
            correct += int((logits.argmax(dim=1) == y).sum().item())
            total += len(batch)
    if total == 0:
        return 0.0, 0.0
    return total_loss / total, correct / total


def save_export(path, model, vocab, cfg, meta, history_count):
    flat_embed = model.embedding.weight.detach().cpu().reshape(-1).tolist()
    flat_w = model.linear.weight.detach().cpu().reshape(-1).tolist()
    bias = model.linear.bias.detach().cpu().reshape(-1).tolist()
    out = {
        "format": "astra-server-model",
        "version": 1,
        "trainedAt": meta["trainedAt"],
        "mode": meta["mode"],
        "items": meta["items"],
        "steps": meta["steps"],
        "epochs": meta["epochs"],
        "loss": round(float(meta["loss"]), 5),
        "accuracy": round(float(meta["accuracy"]), 5),
        "valLoss": round(float(meta["valLoss"]), 5),
        "valAccuracy": round(float(meta["valAccuracy"]), 5),
        "historyCount": int(history_count),
        "metadata": {
            "trainedAt": meta["trainedAt"],
            "items": meta["items"],
            "steps": meta["steps"],
            "epochs": meta["epochs"],
            "loss": round(float(meta["loss"]), 5),
            "accuracy": round(float(meta["accuracy"]), 5),
            "valLoss": round(float(meta["valLoss"]), 5),
            "valAccuracy": round(float(meta["valAccuracy"]), 5),
            "mode": meta["mode"],
            "historyCount": int(history_count),
            "datasetUpdatedAt": meta["datasetUpdatedAt"],
            "generator": meta["generator"],
            "vocabSize": len(vocab),
            "trainWindows": meta["trainWindows"],
            "valWindows": meta["valWindows"],
        },
        "config": cfg,
        "vocab": vocab,
        "embedding": flat_embed,
        "weights": flat_w,
        "bias": bias,
    }
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)
    return out


def main():
    ap = argparse.ArgumentParser(description="Train Astra server model on astra-live-dataset.json")
    ap.add_argument("--dataset", default="astra-live-dataset.json")
    ap.add_argument("--model-out", default="astra-server-model.json")
    ap.add_argument("--pt-out", default="astra-server-model.pt")
    ap.add_argument("--epochs", type=int, default=None)
    ap.add_argument("--lr", type=float, default=None)
    ap.add_argument("--seed", type=int, default=None)
    args = ap.parse_args()

    with open(args.dataset, "r", encoding="utf-8") as f:
        dataset = json.load(f)
    items = [it for it in (dataset.get("items") or []) if isinstance(it, dict) and str(it.get("text") or "").strip()]
    if not items:
        raise SystemExit("Dataset mein koi readable item nahi mila — training skip.")

    torch.manual_seed(DEFAULT_CONFIG["seed"] if args.seed is None else args.seed)
    random.seed(DEFAULT_CONFIG["seed"] if args.seed is None else args.seed)

    prev = None
    if os.path.exists(args.model_out):
        try:
            with open(args.model_out, "r", encoding="utf-8") as f:
                prev = json.load(f)
            if prev.get("format") != "astra-server-model" or not isinstance(prev.get("vocab"), list):
                prev = None
        except Exception:
            prev = None

    if prev is not None:
        mode = "finetune"
        cfg = dict(prev.get("config") or DEFAULT_CONFIG)
        vocab = list(prev["vocab"])
        index = {w: i for i, w in enumerate(vocab)}
        epochs = args.epochs if args.epochs is not None else FINETUNE_CONFIG["epochs"]
        lr = args.lr if args.lr is not None else FINETUNE_CONFIG["learningRate"]
        history_count = int(prev.get("historyCount") or 1) + 1
        if args.epochs is not None:
            cfg["epochs"] = epochs
    else:
        mode = "fresh"
        cfg = dict(DEFAULT_CONFIG)
        vocab, index, _counts = build_vocab(items, cfg["maxVocab"], cfg["minFreq"])
        epochs = args.epochs if args.epochs is not None else cfg["epochs"]
        lr = args.lr if args.lr is not None else cfg["learningRate"]
        if args.epochs is not None:
            cfg["epochs"] = epochs
        history_count = 1

    cfg["learningRate"] = lr
    cfg["epochs"] = epochs
    dim = int(cfg["dim"])
    context = int(cfg["context"])
    batch_size = int(cfg["batchSize"])

    windows = build_windows(items, index, context)
    if len(windows) < 10:
        raise SystemExit("Bahut kam training windows (%d) — dataset chhota hai." % len(windows))
    random.shuffle(windows)
    split = max(1, int(len(windows) * 0.9))
    train_w, val_w = windows[:split], windows[split:]
    if not val_w:
        val_w = train_w[: max(1, len(train_w) // 10)]

    model = AstraLM(len(vocab), dim, context)
    if prev is not None:
        # Restore weights when shapes match (vocab + dim same); otherwise keep fresh init.
        try:
            if len(prev["vocab"]) == len(vocab) and int(prev.get("config", {}).get("dim", dim)) == dim:
                with torch.no_grad():
                    model.embedding.weight.copy_(torch.tensor(prev["embedding"], dtype=torch.float32).reshape(len(vocab), dim))
                    model.linear.weight.copy_(torch.tensor(prev["weights"], dtype=torch.float32).reshape(len(vocab), dim))
                    model.linear.bias.copy_(torch.tensor(prev["bias"], dtype=torch.float32).reshape(len(vocab)))
        except Exception as e:
            print("Warning: previous weights restore fail (%s) — fresh init se continue." % e)

    opt = torch.optim.Adam(model.parameters(), lr=lr)
    steps = 0
    print("Training: mode=%s items=%d vocab=%d windows=%d (train %d / val %d) dim=%d context=%d epochs=%d lr=%g" % (
        mode, len(items), len(vocab), len(windows), len(train_w), len(val_w), dim, context, epochs, lr))

    for ep in range(epochs):
        model.train()
        random.shuffle(train_w)
        run_loss = 0.0
        run_n = 0
        for i in range(0, len(train_w), batch_size):
            batch = train_w[i:i + batch_size]
            x = torch.tensor([w[0] for w in batch], dtype=torch.long)
            y = torch.tensor([w[1] for w in batch], dtype=torch.long)
            opt.zero_grad()
            logits = model(x)
            loss = F.cross_entropy(logits, y)
            loss.backward()
            opt.step()
            steps += 1
            run_loss += float(loss.item()) * len(batch)
            run_n += len(batch)
        tr_loss = run_loss / max(1, run_n)
        vl, va = evaluate(model, val_w, batch_size)
        print("epoch %d/%d  train_loss=%.5f  val_loss=%.5f  val_acc=%.5f" % (ep + 1, epochs, tr_loss, vl, va))

    # Final metrics on full train and validation sets (same definitions the export reports).
    train_loss, train_acc = evaluate(model, train_w, batch_size)
    val_loss, val_acc = evaluate(model, val_w, batch_size)

    trained_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    meta = {
        "trainedAt": trained_at,
        "mode": mode,
        "items": len(items),
        "steps": steps,
        "epochs": epochs,
        "loss": train_loss,
        "accuracy": train_acc,
        "valLoss": val_loss,
        "valAccuracy": val_acc,
        "datasetUpdatedAt": dataset.get("updatedAt") or "",
        "generator": dataset.get("generator") or "",
        "trainWindows": len(train_w),
        "valWindows": len(val_w),
    }
    out = save_export(args.model_out, model, vocab, cfg, meta, history_count)
    torch.save({
        "format": "astra-server-model-pt",
        "state_dict": model.state_dict(),
        "vocab": vocab,
        "config": cfg,
        "metadata": out["metadata"],
    }, args.pt_out)
    print("Exported %s (%.1f KB) — trainedAt=%s items=%d steps=%d loss=%.5f acc=%.5f mode=%s history=%d" % (
        args.model_out, os.path.getsize(args.model_out) / 1024.0, trained_at, len(items), steps,
        train_loss, train_acc, mode, history_count))


if __name__ == "__main__":
    main()
