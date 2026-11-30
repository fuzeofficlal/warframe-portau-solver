"""Re-rank moves by simulating public-belief worlds with a learned continuation policy."""
from __future__ import annotations

import argparse
import json
import subprocess
from pathlib import Path

import numpy as np

from infer import ACTIONS, DEFAULT_MODEL, OBS_SIZE, encode, encode_prior_batch, move_name, normalize_position, session
from portau_env import (
    DECK, DISCARDED, EMPTY, FRESH, HAND, HAND_SIZE, OUTCOME, POINTS, RUNNING,
    STATE_SIZE, STOCK, Table,
)


class PublicBelief:
    def __enter__(self):
        self.child = subprocess.Popen(
            ["node", str(Path(__file__).with_name("public_belief.cjs"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
        )
        return self

    def draw(self, position, samples, seed):
        request = json.dumps({"position": position, "samples": samples, "seed": seed})
        self.child.stdin.write(request + "\n")
        self.child.stdin.flush()
        response = json.loads(self.child.stdout.readline())
        return response.get("worlds"), response.get("belief")

    def __exit__(self, *_):
        self.child.stdin.close()
        self.child.wait(timeout=5)
        self.child.stdout.close()


def initial_states(worlds, position):
    states = np.zeros((len(worlds), STATE_SIZE), np.int16)
    for index, (board, deck, own, other, score, dealer_score, fresh, empty) in enumerate(worlds):
        state = states[index]
        state[:14] = board
        state[DECK:DECK + len(deck)] = deck
        state[HAND:HAND + len(own)] = own
        state[HAND + 4:HAND + 4 + len(other)] = other
        state[HAND_SIZE:HAND_SIZE + 2] = [len(own), len(other)]
        state[FRESH:FRESH + len(own)] = fresh
        state[POINTS:POINTS + 2] = [score, dealer_score]
        state[STOCK] = len(deck)
        state[EMPTY] = empty
        state[OUTCOME] = RUNNING
        for rank in position.get("discarded", []):
            state[DISCARDED + rank] += 1
    return states


def search(position, predict, prior, belief, samples=128, width=5, seed=678537):
    position = normalize_position(position)
    obs, legal = encode(position)
    if prior:
        obs = np.concatenate((obs, encode_prior_batch([position], legal[None])[0]))
    logits = predict(obs[None])[0]
    ordered = np.flatnonzero(legal)
    ordered = ordered[np.argsort(-logits[ordered], kind="stable")]
    # Retain the top learned candidates and at least one direct play if one exists.
    candidate = ordered[:width]
    plays = ordered[ordered < 26]
    if len(plays) and not (candidate < 26).any():
        candidate = np.append(candidate, plays[0])
    worlds, posterior = belief.draw(position, samples, seed)
    if not worlds:
        return int(candidate[0]), [], posterior
    count = len(worlds)
    original = initial_states(worlds, position)
    table = Table(count * len(candidate), seed, prior=prior)
    table.states[:] = np.tile(original, (len(candidate), 1))
    randoms = np.random.default_rng(seed).integers(1, np.iinfo(np.uint64).max, count, dtype=np.uint64)
    table.rng[:] = np.tile(randoms, len(candidate))
    table.observe()
    actions = np.repeat(candidate, count)
    allowed = table.mask[np.arange(len(actions)), actions]
    table.states[~allowed, OUTCOME] = 0
    table.advance(actions, reset=False)
    for _ in range(65):
        live = table.states[:, OUTCOME] == RUNNING
        if not live.any():
            break
        likelihood = predict(table.obs[live])
        choice = np.where(table.mask[live], likelihood, -1e9).argmax(-1)
        actions[live] = choice
        table.advance(actions, reset=False)
    outcomes = table.states[:, OUTCOME].reshape(len(candidate), count)
    points = table.margin.reshape(len(candidate), count)
    reports = []
    available = allowed.reshape(len(candidate), count)
    for action, valid, outcome, margin in zip(candidate, available, outcomes, points):
        if valid.any():
            reports.append({
                "id": int(action), "action": move_name(action), "availability": float(valid.mean()),
                "win": float((outcome[valid] == 1).mean()), "tie": float((outcome[valid] == 0).mean()),
                "margin": float(margin[valid].mean()), "policy_score": float(logits[action]),
            })
    reports.sort(key=lambda row: (
        row["availability"] >= 0.98,
        row["win"], row["tie"],
        row["margin"], row["policy_score"],
    ), reverse=True)
    winner = reports[0]["id"] if reports else int(candidate[0])
    return winner, reports, posterior


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("position", type=Path)
    parser.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    parser.add_argument("--backend", choices=["cpu", "cuda", "directml"], default="cpu")
    parser.add_argument("--device-id", type=int, default=0)
    parser.add_argument("--samples", type=int, default=256)
    parser.add_argument("--width", type=int, default=12)
    args = parser.parse_args()
    if not 32 <= args.samples <= 8192 or not 1 <= args.width <= ACTIONS:
        parser.error("samples must be 32–8192 and width 1–41")
    position = json.loads(args.position.read_text(encoding="utf-8-sig"))
    runtime = session(args.model, args.backend, args.device_id)

    def predict(data):
        return runtime.run(["logits"], {"observation": data})[0]

    prior = runtime.get_inputs()[0].shape[1] == OBS_SIZE + ACTIONS
    with PublicBelief() as belief:
        choice, rows, posterior = search(position, predict, prior, belief, args.samples, args.width)
    print(json.dumps({
        "provider": runtime.get_providers()[0], "recommended": move_name(choice),
        "moves": rows, "belief": posterior,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
