"""Evaluate both seating assignments on the same withheld opening deals."""
import argparse
import json
from pathlib import Path

import numpy as np
import torch

from evaluate import mixed_seeds, stats
from league import LeagueTable
from portau_env import RUNNING, reset_batch
from train import opponent_for, restore


def play(left, right, seeds, device):
    prior, predict = opponent_for(left, device)
    table = LeagueTable(len(seeds), 44032, [opponent_for(right, device)], house_fraction=0, prior=prior)
    table.rng[:] = seeds
    reset_batch(table.states, table.rng)
    table.observe()
    for _ in range(100):
        live = table.terminal == RUNNING
        if not live.any():
            break
        actions = np.zeros(len(seeds), np.int64)
        actions[live] = np.where(table.mask[live], predict(table.obs[live]), -1e9).argmax(-1)
        table.advance(actions, reset=False)
    return table.terminal.copy(), table.margin.copy()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--new", type=Path, required=True)
    parser.add_argument("--old", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--games-per-seat", type=int, default=12000)
    args = parser.parse_args()
    device = torch.device("cuda")
    new, old = restore(args.new, device), restore(args.old, device)
    seeds = mixed_seeds(np.arange(args.games_per_seat, dtype=np.uint64) * 3571 + 1994519)
    first, margin_first = play(new, old, seeds, device)
    reverse, margin_reverse = play(old, new, seeds, device)
    second = np.where(reverse == RUNNING, RUNNING, -reverse)
    result = {
        "new_first": stats(first, margin_first), "new_second": stats(second, -margin_reverse),
        "combined": stats(np.concatenate((first, second)), np.concatenate((margin_first, -margin_reverse))),
    }
    args.out.write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
