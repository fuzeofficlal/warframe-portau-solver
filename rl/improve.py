"""Improve a frozen Portau policy with paired, all-action Monte Carlo returns."""
from __future__ import annotations

import argparse
import base64
import copy
import json
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

from evaluate import mixed_seeds, stats
from portau_env import ACTIONS, RUNNING, Table, reset_batch
from train import Policy, atomic_save, event, masked, restore


def read_actor(path, device):
    artifact = json.loads(path.read_text(encoding="ascii"))
    model = Policy(artifact["layers"][0]["outputs"], artifact.get("prior", False)).to(device)
    layers = [layer for layer in model.trunk if isinstance(layer, torch.nn.Linear)] + [model.actor]
    with torch.no_grad():
        for layer, stored in zip(layers, artifact["layers"], strict=True):
            for target, key in [(layer.weight, "weights"), (layer.bias, "bias")]:
                array = np.frombuffer(base64.b64decode(stored[key]), dtype="<f4").copy()
                target.copy_(torch.from_numpy(array).reshape(target.shape))
    return model.eval()


def greedy(model, table, device, active=slice(None)):
    logits, _ = model(torch.as_tensor(table.obs[active], device=device))
    legal = torch.as_tensor(table.mask[active], device=device)
    return masked(logits, legal).argmax(-1).cpu().numpy()


@torch.inference_mode()
def finish(model, table, device):
    moves = np.empty(len(table.states), dtype=np.int64)
    for _ in range(96):
        active = np.flatnonzero(table.terminal == RUNNING)
        if not len(active):
            break
        moves[active] = greedy(model, table, device, active)
        table.advance(moves, reset=False)
    return table.terminal.copy(), table.margin.copy()


@torch.inference_mode()
def evaluate_actor(model, count, seed, device):
    table = Table(count, seed, model.prior, 0)
    table.rng[:] = mixed_seeds(np.arange(count, dtype=np.uint64) * 2659 + seed)
    reset_batch(table.states, table.rng)
    table.observe()
    return finish(model, table, device)


@torch.inference_mode()
def collect(model, envs, steps, seed, device, out, deadline):
    table = Table(envs, seed, model.prior, 0)
    behavior = np.random.default_rng(seed)
    data = []
    alternatives = 0
    for turn in range(steps):
        if turn and time.monotonic() >= deadline:
            break
        choices = greedy(model, table, device)
        useful = np.flatnonzero(table.mask.sum(axis=1) > 1)
        if len(useful):
            obs = table.obs[useful].copy()
            legal = table.mask[useful].copy()
            rows, actions = np.nonzero(legal)
            counterfactuals = Table(len(actions), seed + turn, model.prior, 0)
            counterfactuals.states[:] = table.states[useful[rows]]
            counterfactuals.rng[:] = table.rng[useful[rows]]
            counterfactuals.advance(actions, reset=False)
            outcome, _ = finish(model, counterfactuals, device)
            returns = np.zeros(legal.shape, dtype=np.float32)
            returns[rows, actions] = (outcome == 1) + (outcome == 0) * 0.035
            keep = np.ones(len(useful), dtype=np.bool_)
            keep[rows[outcome == RUNNING]] = False
            data.append((obs[keep], legal[keep], choices[useful[keep]], returns[keep]))
            alternatives += int(legal[keep].sum())
        explore = behavior.random(envs) < 0.16
        random_moves = np.argmax(behavior.random(table.mask.shape) * table.mask, axis=1)
        table.advance(np.where(explore, random_moves, choices))
        if turn in (7, 23, 47, 71, steps - 1):
            event(out, "counterfactuals", step=turn + 1, positions=sum(len(batch[0]) for batch in data),
                  continuations=alternatives)
    return tuple(np.concatenate(items) for items in zip(*data, strict=True))


def compare(reference, candidate):
    old = reference[0] == 1
    new = candidate[0] == 1
    change = new.astype(float) - old.astype(float)
    difference = change.mean()
    radius = 1.96 * change.std(ddof=1) / len(change)**0.5
    return {
        "baseline": stats(*reference), "candidate": stats(*candidate),
        "only_candidate": int((new & ~old).sum()), "only_baseline": int((old & ~new).sum()),
        "win_rate_delta": round(float(difference), 6),
        "paired_ci95": [round(float(difference - radius), 6), round(float(difference + radius), 6)],
    }


def save(path, model, update, result):
    atomic_save(path, {"model": model.state_dict(), "prior": model.prior,
                      "width": model.trunk[0].out_features, "update": update,
                      "result": result, "obs_size": model.input_size, "actions": ACTIONS})


def improve(args, base, device, reference):
    candidate = copy.deepcopy(base).train()
    optimizer = torch.optim.AdamW(candidate.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    deadline = time.monotonic() + args.seconds
    data = collect(base, args.envs, args.steps, args.seed, device, args.out, deadline)
    inputs, available, anchor, observed_returns = (torch.as_tensor(item, device=device) for item in data)
    anchor = anchor.unsqueeze(1)
    observed_advantage = observed_returns - observed_returns.gather(1, anchor)
    with torch.no_grad():
        frozen_logits = torch.cat([base(batch)[0] for batch in inputs.split(8192)])
        frozen_dist = F.softmax(masked(frozen_logits, available), dim=-1)
    best = (-1, -1000)
    for epoch in range(1, args.epochs + 1):
        candidate.train()
        for ids in torch.randperm(len(inputs), device=device).split(2048):
            logits, _ = candidate(inputs[ids])
            adjustment = logits - frozen_logits[ids]
            relative = adjustment - adjustment.gather(1, anchor[ids])
            residual = relative - args.scale * observed_advantage[ids]
            legal = available[ids]
            mse = (residual.square() * legal).sum(-1) / legal.sum(-1)
            policy_log = F.log_softmax(masked(logits, legal), dim=-1)
            kl = F.kl_div(policy_log, frozen_dist[ids], reduction="batchmean")
            loss = mse.mean() + 0.10 * kl
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(candidate.parameters(), 1.0)
            optimizer.step()
        candidate.eval()
        evaluation = evaluate_actor(candidate, args.validation, args.validation_seed, device)
        comparison = compare(reference, evaluation)
        key = comparison["candidate"]["wins"], comparison["candidate"]["mean_margin"]
        if key > best:
            best = key
            save(args.out / "best.pt", candidate, epoch, comparison["candidate"])
        event(args.out, "validation", epoch=epoch, scale=args.scale,
              positions=len(inputs), loss=round(loss.item(), 4), **comparison)
        if time.monotonic() >= deadline:
            break
    checkpoint = torch.load(args.out / "best.pt", weights_only=True, map_location=device)
    candidate.load_state_dict(checkpoint["model"])
    return candidate, checkpoint["update"], best


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--actor", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--resume", type=Path)
    parser.add_argument("--envs", type=int, default=2048)
    parser.add_argument("--steps", type=int, default=96)
    parser.add_argument("--epochs", type=int, default=24)
    parser.add_argument("--seconds", type=int, default=540)
    parser.add_argument("--seed", type=int, default=6491172)
    parser.add_argument("--scale", type=float, default=8)
    parser.add_argument("--lr", type=float, default=0.00020)
    parser.add_argument("--validation", type=int, default=12288)
    parser.add_argument("--test", type=int, default=24000)
    parser.add_argument("--validation-seed", type=int, default=146830513)
    parser.add_argument("--test-seeds", type=int, nargs=2, default=[29837161, 87100637])
    args = parser.parse_args()
    if not torch.cuda.is_available():
        raise RuntimeError("A Colab CUDA runtime is required for counterfactual training")
    device = torch.device("cuda")
    torch.manual_seed(args.seed)
    torch.set_num_threads(2)
    torch.set_float32_matmul_precision("high")
    args.out.mkdir(parents=True, exist_ok=True)
    event(args.out, "startup", hardware=torch.cuda.get_device_name(), seed=args.seed, limit_s=args.seconds)
    started = time.monotonic()
    deployed = read_actor(args.actor, device)
    base = restore(args.resume, device).eval() if args.resume else deployed
    reference = evaluate_actor(base, args.validation, args.validation_seed, device)
    event(args.out, "frozen_reference", **stats(*reference))
    candidate, update, _ = improve(args, base, device, reference)
    folds = []
    pairs = []
    deployed_games = []
    for seed in args.test_seeds:
        old = evaluate_actor(base, args.test, seed, device)
        new = evaluate_actor(candidate, args.test, seed, device)
        pairs.append((old, new))
        folds.append({"seed": seed, **compare(old, new)})
        if args.resume:
            deployed_games.append(evaluate_actor(deployed, args.test, seed, device))

    def concat(results):
        return tuple(np.concatenate(columns) for columns in zip(*results, strict=True))

    old, new = (concat(results) for results in zip(*pairs, strict=True))
    combined = compare(old, new)
    promotable = combined["paired_ci95"][0] > 0 and all(fold["win_rate_delta"] > 0 for fold in folds)
    report = {"hardware": torch.cuda.get_device_name(), "best_epoch": update, "folds": folds,
              "combined": combined, "promoted": promotable, "seconds": round(time.monotonic() - started, 1)}
    if deployed_games:
        initial = concat(deployed_games)
        report["against_initial"] = {"previous": compare(initial, old), "candidate": compare(initial, new)}
    (args.out / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    event(args.out, "complete", **report)


if __name__ == "__main__":
    main()

