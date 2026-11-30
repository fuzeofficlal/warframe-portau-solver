"""Rank moves using only a public board and the player's own information."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

RELEASE = Path(__file__).with_name("release")
DEFAULT_MODEL = RELEASE / "counterfactual" / "portau.onnx"
if not DEFAULT_MODEL.is_file():
    DEFAULT_MODEL = RELEASE / "portau.onnx"

OBS_SIZE = 84
ACTIONS = 41
RANKS = range(1, 14)
NAMES = ["", "A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "Joker"]


def normalize_position(position):
    board = list(position["board"])
    if len(board) == 13:
        board.insert(0, 0)
    hand = [{"rank": card["rank"], "fresh": bool(card.get("fresh"))} if isinstance(card, dict)
            else {"rank": card, "fresh": False} for card in position["hand"]]
    return {**position, "board": board, "hand": hand,
            "discarded": list(position.get("discarded", [])), "deckEmpty": bool(position.get("deckEmpty"))}


def encode(position):
    position = normalize_position(position)
    board = position["board"]
    if len(board) != 14 or board[0] or any(value not in (0, 1, 2) for value in board):
        raise ValueError("Board must have 13 slots: 0 empty, 1 regular card, 2 Joker.")
    hand = position["hand"]
    points = position["points"]
    empty_stock = bool(position.get("deckEmpty", False))
    if not 0 <= points <= 100 or len(hand) > 4 or (len(hand) != 4 and not empty_stock):
        raise ValueError("Enter your score and four cards, or mark the stock as empty.")
    if 1 not in board or all(board[1:]):
        raise ValueError("This position needs the opening regular card and at least one empty slot.")

    x = np.zeros(OBS_SIZE, np.float32)
    legal = np.zeros(ACTIONS, np.bool_)
    scores = np.zeros(14, np.int8)
    counts = np.zeros(15, np.int16)
    for slot in RANKS:
        col = 6 * (slot - 1)
        if board[slot]:
            x[col + board[slot] - 1] = 1
            scores[slot] = int(board[slot] == 2)
            counts[14 if board[slot] == 2 else slot] += 1
        else:
            left = next((n for n in range(slot - 1, 0, -1) if board[n]), 0)
            right = next((n for n in range(slot + 1, 14) if board[n]), 14)
            scores[slot] = 2 if left == 0 or right == 14 else 7 if slot-left == right-slot else 4
        x[col + 2] = scores[slot] / 7
    for rank in position.get("discarded", []):
        if not 1 <= rank <= 14:
            raise ValueError("Invalid discarded card rank.")
        counts[rank] += 1
        x[80 if rank == 14 else 6 * (rank - 1) + 5] += 0.25
    for card in hand:
        rank, fresh = card["rank"], bool(card.get("fresh"))
        if not 1 <= rank <= 14:
            raise ValueError("Invalid hand card rank.")
        counts[rank] += 1
        pos = 78 if rank == 14 else 6 * (rank - 1) + 3
        x[pos] += 0.25
        x[pos + 1] += 0.25 * fresh
        if rank == 14:
            for slot in RANKS:
                legal[slot + 12] = board[slot] == 0
        else:
            legal[rank - 1] = scores[rank] > 0
        if points and not empty_stock and not fresh:
            legal[rank + 25] = True
    if np.any(counts > 4):
        raise ValueError("At most four copies of any rank appear in the deck.")
    x[81:84] = [points / 70, len(hand) / 4, empty_stock]
    legal[40] = not legal[:40].any()
    return x, legal


def encode_prior_batch(positions, masks):
    from portau_env import (
        DISCARDED, EMPTY, FRESH, HAND, HAND_SIZE, OUTCOME, POINTS, RUNNING,
        STATE_SIZE, STOCK, teacher_batch,
    )

    states = np.zeros((len(positions), STATE_SIZE), np.int16)
    for row, position in enumerate(positions):
        board = position["board"] if len(position["board"]) == 14 else [0, *position["board"]]
        state = states[row]
        for slot in RANKS:
            state[slot] = 14 if board[slot] == 2 else slot if board[slot] else 0
        state[EMPTY] = sum(board[slot] == 0 for slot in RANKS)
        state[POINTS] = position["points"]
        state[STOCK] = not position.get("deckEmpty")
        state[OUTCOME] = RUNNING
        state[HAND_SIZE] = len(position["hand"])
        for index, card in enumerate(position["hand"]):
            state[HAND + index] = card["rank"] if isinstance(card, dict) else card
            state[FRESH + index] = bool(card.get("fresh")) if isinstance(card, dict) else False
        for rank in position.get("discarded", []):
            state[DISCARDED + rank] += 1
    priors = np.zeros((len(positions), ACTIONS), np.float32)
    teacher_batch(states, masks, np.zeros(len(positions), np.int64), priors)
    return priors


def move_name(action):
    if action < 13:
        return f"Play {NAMES[action + 1]}"
    if action < 26:
        return f"Joker to {NAMES[action - 12]}"
    if action < 40:
        return f"Trade {NAMES[action - 25]}"
    return "Redraw hand"


def session(path, backend, device_id=0, profile_prefix=None):
    import onnxruntime as ort

    provider = {"cpu": "CPUExecutionProvider", "cuda": "CUDAExecutionProvider",
                "directml": "DmlExecutionProvider"}[backend]
    if provider not in ort.get_available_providers():
        raise RuntimeError(f"{provider} unavailable in this onnxruntime installation "
                           f"({ort.get_available_providers()}).")
    settings = ort.SessionOptions()
    if profile_prefix:
        settings.enable_profiling = True
        settings.profile_file_prefix = str(profile_prefix)
    if backend == "directml":
        settings.enable_mem_pattern = False
        settings.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    if backend == "cuda" and hasattr(ort, "preload_dlls"):
        ort.preload_dlls()
    options = {"device_id": device_id}
    if backend == "cuda":
        options["use_tf32"] = 0
    providers = [provider] if backend == "cpu" else [(provider, options), "CPUExecutionProvider"]
    instance = ort.InferenceSession(str(path), sess_options=settings, providers=providers)
    if instance.get_providers()[0] != provider:
        raise RuntimeError(f"ONNX Runtime did not initialize {provider}.")
    return instance


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("position", type=Path)
    parser.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    parser.add_argument("--backend", choices=["cpu", "cuda", "directml"], default="cpu")
    parser.add_argument("--device-id", type=int, default=0)
    args = parser.parse_args()
    position = json.loads(args.position.read_text(encoding="utf-8-sig"))
    x, legal = encode(position)
    runtime = session(args.model, args.backend, args.device_id)
    if runtime.get_inputs()[0].shape[1] == OBS_SIZE + ACTIONS:
        x = np.concatenate((x, encode_prior_batch([position], legal[None])[0]))
    logits = runtime.run(["logits"], {"observation": x[None, :]})[0][0]
    ranked = sorted(np.flatnonzero(legal), key=lambda move: float(logits[move]), reverse=True)
    print(json.dumps({"provider": runtime.get_providers()[0], "moves": [
        {"id": int(move), "action": move_name(move), "policy_score": round(float(logits[move]), 5)}
        for move in ranked[:8]
    ]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
