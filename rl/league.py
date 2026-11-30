"""Opponent pools over the same game rules, with independent per-seat observations."""
import numpy as np
from numba import njit

from portau_env import (
    ACTIONS, DISCARDED, EMPTY, EMPTY_PASSES, FRESH, HAND, HAND_SIZE, OBS_SIZE,
    OUTCOME, POINTS, RUNNING, Table, dealer_turn, observe, player_turn, reset_one, teacher_batch,
)


@njit(cache=True, inline="always")
def swap_seats(state):
    for index in range(4):
        state[HAND + index], state[HAND + 4 + index] = state[HAND + 4 + index], state[HAND + index]
    state[HAND_SIZE], state[HAND_SIZE + 1] = state[HAND_SIZE + 1], state[HAND_SIZE]
    state[POINTS], state[POINTS + 1] = state[POINTS + 1], state[POINTS]


@njit(cache=True)
def prepare(states, actions, kinds, rng, mirrored, hidden_discards, pending, before):
    pending[:] = False
    for row in range(len(states)):
        state = states[row]
        if state[OUTCOME] != RUNNING:
            continue
        before[row] = state[POINTS] - state[POINTS + 1]
        if not player_turn(state, actions[row]) or not state[EMPTY] or state[EMPTY_PASSES] >= 2:
            continue
        if not kinds[row]:
            dealer_turn(state, rng, row)
            continue
        mirror = mirrored[row]
        mirror[:] = state
        swap_seats(mirror)
        mirror[FRESH:FRESH + 4] = 0
        mirror[DISCARDED:DISCARDED + 15] = hidden_discards[row]
        pending[row] = True


@njit(cache=True)
def update_mirror(states, mirrored, hidden_discards, indices, moves, pending):
    for local in range(len(indices)):
        row = indices[local]
        mirror = mirrored[row]
        if player_turn(mirror, moves[local]):
            public_discards = states[row, DISCARDED:DISCARDED + 15].copy()
            hidden_discards[row] = mirror[DISCARDED:DISCARDED + 15]
            swap_seats(mirror)
            mirror[DISCARDED:DISCARDED + 15] = public_discards
            states[row] = mirror
            pending[row] = False


@njit(cache=True)
def settle(states, rng, kinds, hidden_discards, before, reward, done, terminal, margins, reset, shaping):
    done[:] = False
    for row in range(len(states)):
        state = states[row]
        if state[OUTCOME] != RUNNING:
            continue
        margin = state[POINTS] - state[POINTS + 1]
        result = RUNNING
        if not state[EMPTY]:
            result = (margin > 0) - (margin < 0)
        elif not kinds[row] and margin + 7 * state[EMPTY] < 0:
            result = -1
        elif state[EMPTY_PASSES] >= 2:
            result = 0
        reward[row] = shaping * (margin - before[row])
        if result != RUNNING:
            terminal[row], margins[row] = result, margin
            reward[row] += result
            done[row] = True
            state[OUTCOME] = result
            if reset:
                reset_one(state, rng, row)
                hidden_discards[row] = 0


def policy_observation(states, prior):
    obs = np.empty((len(states), OBS_SIZE + (ACTIONS if prior else 0)), np.float32)
    legal = np.empty((len(states), ACTIONS), np.bool_)
    observe(states, obs[:, :OBS_SIZE], legal)
    if prior:
        teacher_batch(states, legal, np.empty(len(states), np.int64), obs[:, OBS_SIZE:])
    return obs, legal


class LeagueTable(Table):
    def __init__(self, count, seed, opponents, house_fraction=0.55, prior=False, shaping=0.002):
        super().__init__(count, seed, prior=prior, shaping=shaping)
        self.opponents = list(opponents)
        self.kinds = np.zeros(count, np.int16)
        self.opponent_rng = np.random.default_rng(seed ^ 243825)
        self.house_fraction = house_fraction
        self.mirrored = np.empty_like(self.states)
        self.hidden_discards = np.zeros((count, 15), np.int16)
        self.pending = np.zeros(count, np.bool_)
        self.before = np.zeros(count, np.int16)
        self.choose_opponents(np.ones(count, np.bool_))

    def choose_opponents(self, rows):
        size = int(rows.sum())
        kinds = self.opponent_rng.integers(1, len(self.opponents) + 1, size, dtype=np.int16)
        kinds[self.opponent_rng.random(size) < self.house_fraction] = 0
        self.kinds[rows] = kinds

    def advance(self, actions, reset=True):
        prepare(self.states, actions, self.kinds, self.rng, self.mirrored,
                self.hidden_discards, self.pending, self.before)
        for _ in range(5):
            indices = np.flatnonzero(self.pending)
            if not len(indices):
                break
            for kind in np.unique(self.kinds[indices]):
                group = indices[self.kinds[indices] == kind]
                prior, predict = self.opponents[kind - 1]
                obs, legal = policy_observation(self.mirrored[group], prior)
                decisions = np.where(legal, predict(obs), -1e9).argmax(-1)
                update_mirror(self.states, self.mirrored, self.hidden_discards, group, decisions, self.pending)
        assert not self.pending.any(), "An opponent exceeded the four legal card exchanges per turn."
        settle(self.states, self.rng, self.kinds, self.hidden_discards, self.before,
               self.reward, self.done, self.terminal, self.margin, reset, self.shaping)
        if reset and self.done.any():
            self.choose_opponents(self.done)
        self.observe()
