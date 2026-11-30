"""Batched rank-level emulator of the public Portau web rules."""
from __future__ import annotations

import numpy as np
from numba import njit

BOARD_END = 14
HAND = 14
HAND_SIZE = 22
DECK = 24
STOCK = 80
POINTS = 81
FRESH = 83
DISCARDED = 87
EMPTY = 102
EMPTY_PASSES = 103
OUTCOME = 104
STATE_SIZE = 105
OBS_SIZE = 6 * 13 + 6
ACTIONS = 41
JOKER = 14
RUNNING = 2


@njit(cache=True, inline="always")
def rank(card):
    return (card - 1) % 14 + 1


@njit(cache=True, inline="always")
def draw_random(rng, row):
    x = rng[row]
    x ^= x << np.uint64(13)
    x ^= x >> np.uint64(7)
    x ^= x << np.uint64(17)
    rng[row] = x
    return (x >> np.uint64(11)) * (1.0 / 9007199254740992.0)


@njit(cache=True, inline="always")
def deal(state, side):
    if state[STOCK]:
        state[STOCK] -= 1
        index = state[HAND_SIZE + side]
        state[HAND + side * 4 + index] = state[DECK + state[STOCK]]
        state[HAND_SIZE + side] += 1


@njit(cache=True)
def reset_one(state, rng, row):
    state[:] = 0
    for i in range(56):
        state[DECK + i] = i + 1
    for i in range(55, 0, -1):
        j = int(draw_random(rng, row) * (i + 1))
        state[DECK + i], state[DECK + j] = state[DECK + j], state[DECK + i]
    slot = 1 + int(draw_random(rng, row) * 13)
    for i in range(56):
        if rank(state[DECK + i]) == slot:
            state[slot] = state[DECK + i]
            for j in range(i, 55):
                state[DECK + j] = state[DECK + j + 1]
            break
    state[STOCK] = 55
    for _ in range(4):
        deal(state, 0)
        deal(state, 1)
    state[EMPTY] = 12
    state[OUTCOME] = RUNNING


@njit(cache=True)
def reset_batch(states, rng):
    for row in range(len(states)):
        reset_one(states[row], rng, row)


@njit(cache=True, inline="always")
def place_score(state, slot):
    left = slot - 1
    while left and not state[left]:
        left -= 1
    right = slot + 1
    while right < BOARD_END and not state[right]:
        right += 1
    if not left or right == BOARD_END:
        return 2
    return 7 if slot - left == right - slot else 4


@njit(cache=True)
def fill_scores(state, scores):
    for slot in range(1, BOARD_END):
        if state[slot]:
            scores[slot] = 1 if rank(state[slot]) == JOKER else 0
        else:
            scores[slot] = place_score(state, slot)


@njit(cache=True)
def encode(state, obs, legal):
    obs[:] = 0
    legal[:] = False
    scores = np.zeros(14, np.int16)
    fill_scores(state, scores)
    for slot in range(1, BOARD_END):
        col = (slot - 1) * 6
        if state[slot]:
            obs[col + (rank(state[slot]) == JOKER)] = 1
        obs[col + 2] = scores[slot] / 7
        obs[col + 5] = state[DISCARDED + slot] / 4
    obs[80] = state[DISCARDED + JOKER] / 4
    obs[81] = state[POINTS] / 70
    obs[82] = state[HAND_SIZE] / 4
    obs[83] = not state[STOCK]
    for index in range(state[HAND_SIZE]):
        card_rank = rank(state[HAND + index])
        fresh = state[FRESH + index]
        if card_rank == JOKER:
            obs[78] += 0.25
            obs[79] += 0.25 * fresh
            for slot in range(1, BOARD_END):
                if not state[slot]:
                    legal[12 + slot] = True
        else:
            col = (card_rank - 1) * 6
            obs[col + 3] += 0.25
            obs[col + 4] += 0.25 * fresh
            legal[card_rank - 1] = scores[card_rank] > 0
        if state[POINTS] and state[STOCK] and not fresh:
            legal[25 + card_rank] = True
    legal[40] = not np.any(legal[:40])


@njit(cache=True)
def observe(states, observations, masks):
    for row in range(len(states)):
        encode(states[row], observations[row], masks[row])


@njit(cache=True, inline="always")
def remove(state, side, index):
    base = HAND + 4 * side
    card = state[base + index]
    size = state[HAND_SIZE + side] - 1
    state[HAND_SIZE + side] = size
    for i in range(index, size):
        state[base + i] = state[base + i + 1]
        if not side:
            state[FRESH + i] = state[FRESH + i + 1]
    state[base + size] = 0
    if not side:
        state[FRESH + size] = 0
    return card


@njit(cache=True, inline="always")
def swap_card(state, side, index):
    card = remove(state, side, index)
    if not side:
        state[DISCARDED + rank(card)] += 1
    state[POINTS + side] -= 1
    deal(state, side)
    if not side:
        state[FRESH + state[HAND_SIZE] - 1] = 1


@njit(cache=True, inline="always")
def discard_hand(state, side):
    base = HAND + 4 * side
    if not side:
        for index in range(state[HAND_SIZE]):
            state[DISCARDED + rank(state[base + index])] += 1
    for index in range(4):
        state[base + index] = 0
    state[HAND_SIZE + side] = 0
    for _ in range(4):
        deal(state, side)


@njit(cache=True, inline="always")
def play_card(state, side, index, slot):
    card = remove(state, side, index)
    old = state[slot]
    if old:
        state[POINTS + side] += 1
        state[HAND + 4 * side + state[HAND_SIZE + side]] = old
        state[HAND_SIZE + side] += 1
    else:
        state[POINTS + side] += place_score(state, slot)
        state[EMPTY] -= 1
        deal(state, side)
    state[slot] = card


@njit(cache=True)
def dealer_best(state, scores):
    best_value = 0
    best_index = -1
    best_slot = 0
    for index in range(state[HAND_SIZE + 1]):
        card_rank = rank(state[HAND + 4 + index])
        if card_rank == JOKER:
            for slot in range(1, BOARD_END):
                if not state[slot] and scores[slot] > best_value:
                    best_value, best_index, best_slot = scores[slot], index, slot
        elif scores[card_rank] > best_value:
            best_value, best_index, best_slot = scores[card_rank], index, card_rank
    return best_value, best_index, best_slot


@njit(cache=True)
def dealer_turn(state, rng, row):
    scores = np.zeros(14, np.int16)
    fill_scores(state, scores)
    score, index, slot = dealer_best(state, scores)
    trade = score == 0 or (score == 2 and draw_random(rng, row) < 0.3) or (
        score == 1 and draw_random(rng, row) < 0.6
    )
    was_empty = not state[STOCK]
    if trade and state[POINTS + 1] and state[STOCK] and state[HAND_SIZE + 1]:
        worst = 11
        discard = 0
        for candidate in range(state[HAND_SIZE + 1]):
            card_rank = rank(state[HAND + 4 + candidate])
            value = 10 if card_rank == JOKER else scores[card_rank]
            if value < worst:
                worst, discard = value, candidate
            if value == 0:
                break
        swap_card(state, 1, discard)
        score, index, slot = dealer_best(state, scores)
    if index >= 0:
        play_card(state, 1, index, slot)
        state[EMPTY_PASSES] = 0
    else:
        discard_hand(state, 1)
        state[EMPTY_PASSES] = state[EMPTY_PASSES] + 1 if was_empty else 0


@njit(cache=True)
def player_turn(state, action):
    if action == 40:
        was_empty = not state[STOCK]
        discard_hand(state, 0)
        state[EMPTY_PASSES] = state[EMPTY_PASSES] + 1 if was_empty else 0
    else:
        desired = action + 1 if action < 13 else JOKER if action < 26 else action - 25
        for index in range(state[HAND_SIZE]):
            if rank(state[HAND + index]) == desired and (action < 26 or not state[FRESH + index]):
                break
        if action >= 26:
            swap_card(state, 0, index)
            return False
        slot = action + 1 if action < 13 else action - 12
        play_card(state, 0, index, slot)
        state[EMPTY_PASSES] = 0
    state[FRESH:FRESH + 4] = 0
    return True


@njit(cache=True)
def step(states, rng, actions, rewards, done, terminal, margins, auto_reset, shaping):
    for row in range(len(states)):
        state = states[row]
        if state[OUTCOME] != RUNNING:
            continue
        before = state[POINTS] - state[POINTS + 1]
        turn_finished = player_turn(state, actions[row])
        if turn_finished and state[EMPTY] and state[EMPTY_PASSES] < 2:
            dealer_turn(state, rng, row)
        margin = state[POINTS] - state[POINTS + 1]
        result = RUNNING
        if not state[EMPTY]:
            result = (margin > 0) - (margin < 0)
        elif margin + 7 * state[EMPTY] < 0:
            result = -1
        elif state[EMPTY_PASSES] >= 2:
            result = 0
        rewards[row] = (margin - before) * shaping
        if result != RUNNING:
            terminal[row], margins[row] = result, margin
            rewards[row] += result
            done[row] = True
            state[OUTCOME] = result
            if auto_reset:
                reset_one(state, rng, row)
        else:
            done[row] = False


@njit(cache=True, inline="always")
def miss(total, good):
    probability = 1.0
    for i in range(min(4, total)):
        probability *= max(0, total - i - good) / (total - i)
    return probability


@njit(cache=True)
def expected_reply(scores, counts, total):
    great = good = edge = steal = 0
    joker_value = 0
    for slot in range(1, BOARD_END):
        score = scores[slot]
        if score == 7:
            great += counts[slot]
        elif score == 4:
            good += counts[slot]
        elif score == 2:
            edge += counts[slot]
        elif score == 1:
            steal += counts[slot]
        joker_value = max(joker_value, score)
    if joker_value == 7:
        great += counts[JOKER]
    elif joker_value == 4:
        good += counts[JOKER]
    elif joker_value == 2:
        edge += counts[JOKER]
    return 7 - 3 * miss(total, great) - 2 * miss(total, great + good) - miss(
        total, great + good + edge
    ) - miss(total, great + good + edge + steal)


@njit(cache=True)
def teacher_batch(states, masks, teacher, prior=None):
    for row in range(len(states)):
        state, mask = states[row], masks[row]
        if prior is not None:
            prior[row, :] = -30
        if state[OUTCOME] != RUNNING:
            teacher[row] = 40
            continue
        if mask[40]:
            teacher[row] = 40
            if prior is not None:
                prior[row, 40] = 0
            continue
        counts = np.full(15, 4, np.int16)
        counts[0] = 0
        hand_counts = np.zeros(15, np.int16)
        scores = np.zeros(14, np.int16)
        after = np.zeros(14, np.int16)
        fill_scores(state, scores)
        for slot in range(1, BOARD_END):
            if state[slot]:
                counts[rank(state[slot])] -= 1
        for index in range(state[HAND_SIZE]):
            card_rank = rank(state[HAND + index])
            hand_counts[card_rank] += 1
            counts[card_rank] -= 1
        for card_rank in range(1, 15):
            counts[card_rank] -= state[DISCARDED + card_rank]
        total = counts.sum()
        selected = -1
        best = -100.0
        live = 0
        for action in range(26):
            if not mask[action]:
                continue
            slot = action + 1 if action < 13 else action - 12
            card_rank = slot if action < 13 else JOKER
            old = state[slot]
            immediate = scores[slot]
            live = max(live, immediate)
            if state[EMPTY] == 1 and not old:
                value = immediate + 8
            else:
                state[slot] = card_rank
                fill_scores(state, after)
                state[slot] = old
                retained = 0
                flexible = hand_counts[JOKER] - (card_rank == JOKER) + (old != 0)
                for i in range(1, BOARD_END):
                    if hand_counts[i] > (card_rank == i):
                        retained = max(retained, after[i])
                value = immediate + 0.16 * retained - (
                    1.12 if state[EMPTY] <= 2 else 0.75
                ) * expected_reply(after, counts, total) + min(1.5, flexible) * (
                    0.25 if state[EMPTY] <= 2 else 1.25
                )
            if value > best:
                selected, best = action, value
            if prior is not None:
                prior[row, action] = value
        discard = -1
        discard_value = 99.0
        for action in range(26, 40):
            if mask[action]:
                card_rank = action - 25
                value = 12.0 if card_rank == JOKER else scores[card_rank] * (
                    0.16 if hand_counts[card_rank] > 1 else 1.0
                )
                if value < discard_value:
                    discard, discard_value = action, value
        if selected < 0:
            selected = discard
        trade_gain = -1.6
        if best > -100 and discard >= 0 and live < 4 and discard_value < 2 and total:
            improvement = counts[JOKER] * max(0, np.max(scores) - live)
            for slot in range(1, BOARD_END):
                improvement += counts[slot] * max(0, scores[slot] - live)
            trade_gain = improvement / total - 1.12
            if trade_gain > 0:
                selected = discard
        if prior is not None and discard >= 0:
            for action in range(26, 40):
                if mask[action]:
                    card_rank = action - 25
                    value = 12.0 if card_rank == JOKER else scores[card_rank] * (
                        0.16 if hand_counts[card_rank] > 1 else 1.0
                    )
                    prior[row, action] = (0 if best == -100 else best + trade_gain) - 0.35 * (
                        value - discard_value
                    )
        teacher[row] = selected


class Table:
    """Vector of independent games. Only observations and action masks reach a policy."""

    def __init__(self, count, seed, prior=False, shaping=0.007):
        rng = np.random.default_rng(seed)
        self.rng = rng.integers(1, np.iinfo(np.uint64).max, count, dtype=np.uint64)
        self.states = np.zeros((count, STATE_SIZE), np.int16)
        self.prior = prior
        self.shaping = shaping
        self.obs = np.zeros((count, OBS_SIZE + (ACTIONS if prior else 0)), np.float32)
        self.mask = np.zeros((count, ACTIONS), np.bool_)
        self.reward = np.zeros(count, np.float32)
        self.done = np.zeros(count, np.bool_)
        self.terminal = np.full(count, RUNNING, np.int8)
        self.margin = np.zeros(count, np.int16)
        self.expert = np.empty(count, np.int64)
        reset_batch(self.states, self.rng)
        self.observe()

    def observe(self):
        observe(self.states, self.obs[:, :OBS_SIZE], self.mask)
        if self.prior:
            teacher_batch(self.states, self.mask, self.expert, self.obs[:, OBS_SIZE:])
        return self.obs, self.mask

    def advance(self, actions, reset=True):
        step(self.states, self.rng, actions, self.reward, self.done, self.terminal, self.margin, reset, self.shaping)
        self.observe()

    def expert_actions(self):
        if not self.prior:
            teacher_batch(self.states, self.mask, self.expert)
        return self.expert
