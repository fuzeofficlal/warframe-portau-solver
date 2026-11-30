"""Paired cloud benchmark of the learned rollout search and the earlier web solver."""
import argparse
import json
from pathlib import Path

import numpy as np
import torch

from evaluate import mixed_seeds, stats
from hybrid import PublicBelief, search
from portau_env import (
    DISCARDED, FRESH, HAND, HAND_SIZE, OUTCOME, POINTS, RUNNING, STOCK, Table, reset_batch,
)
from train import Policy


def visible(state):
    hand = [{"rank": int((state[HAND + i] - 1) % 14 + 1), "fresh": bool(state[FRESH + i])}
            for i in range(state[HAND_SIZE])]
    return {
        "board": [0 if not card else 2 if (card - 1) % 14 + 1 == 14 else 1
                  for card in state[:14]],
        "hand": hand, "points": int(state[POINTS]),
        "discarded": [rank for rank in range(1, 15) for _ in range(state[DISCARDED + rank])],
        "deckEmpty": not state[STOCK],
    }


def move_info(action, hand):
    if action == 40:
        return None
    if action >= 26:
        index = next(i for i, entry in enumerate(hand)
                     if entry["rank"] == action - 25 and not entry["fresh"])
        return {"type": "trade", "index": index}
    rank = action + 1 if action < 13 else 14
    index = next(i for i, entry in enumerate(hand) if entry["rank"] == rank)
    return {"type": "play", "index": index, "slot": action + 1 if action < 13 else action - 12}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--samples", type=int, default=96)
    parser.add_argument("--width", type=int, default=5)
    parser.add_argument("--limit", type=int, default=320)
    args = parser.parse_args()
    device = torch.device("cuda")
    model_data = torch.load(args.checkpoint, weights_only=True, map_location=device)
    model = Policy(model_data["width"], model_data.get("prior", False)).to(device)
    model.load_state_dict(model_data["model"])
    model.eval()

    @torch.inference_mode()
    def predict(data):
        logits, _ = model(torch.as_tensor(data, device=device))
        return logits.cpu().numpy()

    comparison = json.loads(args.baseline.read_text())
    reference = comparison["results"][:args.limit]
    seeds = np.array([row["seed"] for row in reference], dtype=np.uint64)
    if comparison.get("rng") == "splitmix64":
        seeds = mixed_seeds(seeds)
    table = Table(1, 0)
    results = []
    with PublicBelief() as belief:
        for index, reference_row in enumerate(reference):
            seed = reference_row["seed"]
            table.rng[0] = seeds[index]
            reset_batch(table.states, table.rng)
            table.observe()
            evidence = None
            for turn in range(100):
                state = table.states[0]
                if state[OUTCOME] != RUNNING:
                    break
                before = visible(state)
                options = np.flatnonzero(table.mask[0])
                if len(options) > 1:
                    action, _, posterior = search({**before, "evidence": evidence}, predict, model.prior,
                                                   belief, args.samples, args.width, seed ^ (turn * 1009))
                else:
                    action, posterior = int(options[0]), None
                if action not in options:
                    action = int(options[0])
                move = move_info(action, before["hand"])
                evidence = {"before": before, "action": move, "belief": posterior} if move else None
                table.advance(np.array([action]), reset=False)
                if evidence and move["type"] == "play":
                    expected = before["board"].copy()
                    expected[move["slot"]] = 1 if action < 13 else 2
                    evidence["passed"] = visible(state)["board"] == expected
            results.append({"seed": seed, "hybrid": int(table.states[0, OUTCOME]),
                            "margin": int(table.margin[0]), "previous": reference_row["win"]})
            if (index + 1) % 20 == 0:
                wins = sum(row["hybrid"] == 1 for row in results)
                baseline = sum(row["previous"] == 1 for row in results)
                print(f"{index + 1}/{len(reference)} | hybrid {wins} | previous {baseline}", flush=True)
    wins = np.array([row["hybrid"] for row in results])
    before = np.array([row["previous"] == 1 for row in results])
    difference = (wins == 1).astype(float) - before
    mean, radius = difference.mean(), 1.96 * difference.std(ddof=1) / len(results)**0.5
    report = {
        "samples": args.samples, "width": args.width,
        "hybrid": stats(wins, np.array([row["margin"] for row in results])),
        "previous_wins": int(before.sum()), "wins_gain": int((difference > 0).sum()),
        "wins_lost": int((difference < 0).sum()),
        "win_rate_delta_ci95": [round(float(mean-radius), 4), round(float(mean+radius), 4)],
        "results": results,
    }
    args.out.write_text(json.dumps(report, indent=2))
    print(json.dumps({key: value for key, value in report.items() if key != "results"}), flush=True)


if __name__ == "__main__":
    main()
