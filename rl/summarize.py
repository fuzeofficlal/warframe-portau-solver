"""Summarize training and paired evaluations from their saved artifacts."""
import argparse
import json
import math
import statistics
from pathlib import Path


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def paired(before, after, key="win"):
    reference = {row["seed"]: row["win"] for row in before}
    assert len(reference) == len(after) and reference.keys() == {row["seed"] for row in after}
    delta = [int(row[key] == 1) - int(reference[row["seed"]] == 1) for row in after]
    n = len(delta)
    mean = statistics.mean(delta)
    radius = 1.96 * statistics.stdev(delta) / math.sqrt(n)
    return {
        "games": n, "baseline_wins": sum(result == 1 for result in reference.values()),
        "candidate_wins": sum(row[key] == 1 for row in after),
        "new_wins": sum(value == 1 for value in delta),
        "lost_wins": sum(value == -1 for value in delta),
        "win_rate_delta_ci95": [round(mean-radius, 6), round(mean+radius, 6)],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("training_root", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    root = args.training_root
    releases = root / "delivery"
    versions = {}
    for name in ("run-v1", "run-v2", "aggressive", "distilled", "league"):
        events = [json.loads(line) for line in (root/name/"metrics.jsonl").read_text().splitlines()]
        validations = [item for item in events if item["phase"] == "validation"]
        versions[name] = {
            "best_validation": max(validations, key=lambda item: (item["wins"], item["mean_margin"])),
            "transitions": max(item.get("transitions", 0) for item in events),
            "frozen_snapshots": sum(item["phase"] == "league_snapshot" for item in events),
        }
    original = load(releases/"mixed-baseline.json")["results"]
    ensemble = load(releases/"mixed-ensemble.json")["results"]
    confirm = load(releases/"confirm-baseline.json")["results"]
    confirm_ensemble = load(releases/"confirm-ensemble.json")["results"]
    report = {
        "hardware": "NVIDIA L4", "stages": versions,
        "dataset": load(root/"lessons.log"),
        "total_gpu_decisions": sum(stage["transitions"] for stage in versions.values()),
        "standalone": load(releases/"mixed-heldout.json"),
        "learned_rollout_search": paired(original, load(releases/"mixed-hybrid.json")["results"], "hybrid"),
        "tie_break_first": paired(original, ensemble),
        "tie_break_confirmation": paired(confirm, confirm_ensemble),
        "tie_break_combined": paired(original+confirm, ensemble+confirm_ensemble),
        "league_against_distilled": load(releases/"league-vs-distilled.json"),
        "league_against_v1": load(releases/"league-vs-v1.json"),
        "league_on_house": load(releases/"league-heldout.json"),
        "distilled_on_same_house_deals": load(releases/"distilled-heldout-2.json"),
    }
    args.out.write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
