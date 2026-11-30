"""Verify house parity and observable-only inputs in the mixed league."""
import numpy as np

from league import LeagueTable, policy_observation
from portau_env import HAND, POINTS, Table


def forbidden_opponent(_):
    raise AssertionError("A house-only table called a learned opponent.")


def main():
    base = Table(128, 492501)
    league = LeagueTable(128, 492501, [(False, forbidden_opponent)],
                         house_fraction=1, shaping=0.007)
    for _ in range(96):
        action = base.expert_actions().copy()
        base.advance(action)
        league.advance(action)
        for attribute in ("states", "obs", "mask", "rewards", "done", "terminal", "margin", "rng"):
            field = attribute if attribute != "rewards" else "reward"
            np.testing.assert_array_equal(getattr(base, field), getattr(league, field))
    mod = base.states.copy()
    mod[:, HAND + 4:HAND + 8] = 0
    mod[:, POINTS + 1] = 999
    x, mask = policy_observation(base.states, False)
    next_x, next_mask = policy_observation(mod, False)
    np.testing.assert_array_equal(x, next_x)
    np.testing.assert_array_equal(mask, next_mask)
    print("League checks: 12,288 house decisions match; unseen hand and score do not enter the policy.")


if __name__ == "__main__":
    main()
