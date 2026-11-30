"""Holdout evaluation on independent, reproducible opening deals."""
import argparse
import json
from pathlib import Path

import numpy as np
import torch

from portau_env import RUNNING, Table, reset_batch
from train import Policy, masked


def mixed_seeds(values):
    x = np.asarray(values, dtype=np.uint64) + np.uint64(0x9e3779b97f4a7c15)
    x = (x ^ (x >> np.uint64(30))) * np.uint64(0xbf58476d1ce4e5b9)
    x = (x ^ (x >> np.uint64(27))) * np.uint64(0x94d049bb133111eb)
    x = x ^ (x >> np.uint64(31))
    return np.where(x == 0, np.uint64(1), x)


@torch.inference_mode()
def rollout(checkpoint, seeds, device):
    model = None
    if checkpoint:
        stored = torch.load(checkpoint, map_location=device, weights_only=True)
        model = Policy(stored["width"], stored.get("prior", False)).to(device)
        model.load_state_dict(stored["model"])
        model.eval()
    table = Table(len(seeds), 0, model.prior if model else False)
    table.rng[:] = seeds
    reset_batch(table.states, table.rng)
    table.observe()
    for _ in range(100):
        if (table.terminal != RUNNING).all():
            break
        if model is None:
            actions = table.expert_actions()
        else:
            logits, _ = model(torch.as_tensor(table.obs, device=device))
            logits = masked(logits, torch.as_tensor(table.mask, device=device))
            actions = logits.argmax(-1).cpu().numpy()
        table.advance(actions, reset=False)
    return table.terminal.copy(), table.margin.copy()


def stats(terminal, margin):
    return {"games": len(terminal), "wins": int((terminal == 1).sum()),
            "ties": int((terminal == 0).sum()), "unresolved": int((terminal == RUNNING).sum()),
            "mean_margin": round(float(margin.mean()), 4)}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--checkpoint", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--baseline", type=Path)
    p.add_argument("--count", type=int, default=20000)
    p.add_argument("--seed", type=int, default=7829317)
    args = p.parse_args()
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    seeds = mixed_seeds(np.arange(args.count, dtype=np.uint64) * 2659 + args.seed)
    terminal, margin = rollout(args.checkpoint, seeds, device)
    teacher, teacher_margin = rollout(None, seeds, device)
    result = {"seed": args.seed, "learned": stats(terminal, margin),
              "teacher": stats(teacher, teacher_margin)}
    if args.baseline:
        comparison = json.loads(args.baseline.read_text())
        baseline = comparison["results"]
        paired = np.array([entry["seed"] for entry in baseline], np.uint64)
        if comparison.get("rng") == "splitmix64":
            paired = mixed_seeds(paired)
        learner, learn_margin = rollout(args.checkpoint, paired, device)
        previous = np.array([RUNNING if entry["win"] is None else entry["win"] for entry in baseline])
        prev_margin = np.array([entry["margin"] for entry in baseline])
        difference = (learner == 1).astype(float) - (previous == 1).astype(float)
        mean = difference.mean()
        radius = 1.96 * difference.std(ddof=1) / len(difference)**0.5
        result["paired"] = {
            "learned": stats(learner, learn_margin), "previous_search": stats(previous, prev_margin),
            "wins_gain": int((difference > 0).sum()), "wins_lost": int((difference < 0).sum()),
            "win_rate_delta_ci95": [round(float(mean-radius), 4), round(float(mean+radius), 4)],
        }
    args.out.write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
