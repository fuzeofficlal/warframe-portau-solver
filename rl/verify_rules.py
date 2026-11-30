"""Check the cloud emulator against deterministic trajectories from model.js."""
import json
import subprocess
from pathlib import Path

import numpy as np

from portau_env import (
    BOARD_END, FRESH, HAND, HAND_SIZE, OUTCOME, POINTS, RUNNING, STOCK,
    Table, reset_batch,
)


def snapshot(table):
    s = table.states[0]
    return {
        "board": s[:BOARD_END].tolist(),
        "hands": [s[HAND + 4 * side:HAND + 4 * side + s[HAND_SIZE + side]].tolist()
                  for side in range(2)],
        "scores": s[POINTS:POINTS + 2].tolist(),
        "stock": int(s[STOCK]),
        "fresh": s[FRESH:FRESH + s[HAND_SIZE]].tolist(),
        "result": None if s[OUTCOME] == RUNNING else int(s[OUTCOME]),
    }


def main():
    games = json.loads(subprocess.check_output(["node", str(Path(__file__).with_name("rule_fixtures.cjs"))]))
    table = Table(1, 1)
    count = 0
    for fixture in games:
        table.rng[0] = fixture["seed"]
        reset_batch(table.states, table.rng)
        table.observe()
        assert snapshot(table) == fixture["initial"], fixture["seed"]
        for item in fixture["steps"]:
            legal = np.flatnonzero(table.mask[0]).tolist()
            assert legal == item["legal"], (fixture["seed"], count, legal, item["legal"])
            table.advance(np.array([item["action"]]), reset=False)
            assert snapshot(table) == item["next"], (fixture["seed"], count, snapshot(table), item["next"])
            count += 1
    print(f"Parity passed: {len(games)} complete games, {count} player decisions")


if __name__ == "__main__":
    main()
