"""Train a masked policy on cloud rollouts against the Portau web dealer."""
from __future__ import annotations

import argparse
import copy
import json
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

from portau_env import ACTIONS, OBS_SIZE, OUTCOME, RUNNING, Table


class Policy(nn.Module):
    def __init__(self, width=192, prior=False):
        super().__init__()
        self.prior = prior
        self.input_size = OBS_SIZE + (ACTIONS if prior else 0)
        self.trunk = nn.Sequential(
            nn.Linear(self.input_size, width), nn.ReLU(),
            nn.Linear(width, width), nn.ReLU(),
            nn.Linear(width, width), nn.ReLU(),
        )
        self.actor = nn.Linear(width, ACTIONS)
        self.critic = nn.Linear(width, 1)
        for layer in self.trunk:
            if isinstance(layer, nn.Linear):
                nn.init.orthogonal_(layer.weight, np.sqrt(2))
                nn.init.zeros_(layer.bias)
        nn.init.orthogonal_(self.actor.weight, 0.01)
        nn.init.orthogonal_(self.critic.weight, 1)
        nn.init.zeros_(self.actor.bias)
        nn.init.zeros_(self.critic.bias)

    def forward(self, observation):
        hidden = self.trunk(observation)
        logits = self.actor(hidden)
        if self.prior:
            tactical = observation[..., OBS_SIZE:]
            logits = logits + 1.7 * (tactical - tactical.max(dim=-1, keepdim=True).values).clamp(min=-3.0)
        return logits, self.critic(hidden).squeeze(-1)


def tensor(array, device):
    return torch.as_tensor(array, device=device)


def masked(logits, legal):
    return logits.masked_fill(~legal, -1e9)


def opponent_for(model, device):
    model.eval()

    @torch.inference_mode()
    def predict(obs):
        return model(tensor(obs, device))[0].cpu().numpy()

    return model.prior, predict


def restore(path, device):
    checkpoint = torch.load(path, map_location=device, weights_only=True)
    model = Policy(checkpoint["width"], checkpoint.get("prior", False)).to(device)
    model.load_state_dict(checkpoint["model"])
    return model


def atomic_save(path, data):
    temporary = path.with_suffix(".tmp")
    torch.save(data, temporary)
    temporary.replace(path)


def event(destination, phase, **values):
    record = {"phase": phase, **values}
    with (destination / "metrics.jsonl").open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(record, ensure_ascii=False) + "\n")
    print(json.dumps(record, ensure_ascii=False), flush=True)


@torch.inference_mode()
def evaluate(model, rows, seed, device):
    table = Table(rows, seed, model.prior if model else False)
    for _ in range(96):
        if np.all(table.terminal != RUNNING):
            break
        if model is None:
            actions = table.expert_actions()
        else:
            logits, _ = model(tensor(table.obs, device))
            actions = masked(logits, tensor(table.mask, device)).argmax(-1).cpu().numpy()
        table.advance(actions, reset=False)
    return {
        "games": rows,
        "wins": int((table.terminal == 1).sum()),
        "ties": int((table.terminal == 0).sum()),
        "unresolved": int((table.terminal == RUNNING).sum()),
        "mean_margin": round(float(table.margin.mean()), 3),
    }


def imitate(args, model, optimizer, table, device, destination):
    obs, masks, targets = [], [], []
    rng = np.random.default_rng(args.seed + 1)
    for _ in range(args.warm_steps):
        teacher = table.expert_actions()
        assert table.mask[np.arange(args.envs), teacher].all()
        obs.append(table.obs.copy())
        masks.append(table.mask.copy())
        targets.append(teacher.copy())
        explore = rng.random(args.envs) < 0.15
        random_actions = np.argmax(rng.random(table.mask.shape) * table.mask, axis=1)
        table.advance(np.where(explore, random_actions, teacher))
    x = tensor(np.concatenate(obs), device)
    legal = tensor(np.concatenate(masks), device)
    y = tensor(np.concatenate(targets), device)
    for epoch in range(8):
        order = torch.randperm(len(y), device=device)
        for indices in order.split(4096):
            logits, _ = model(x[indices])
            loss = F.cross_entropy(masked(logits, legal[indices]), y[indices])
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
        event(destination, "imitation", epoch=epoch + 1, loss=round(loss.item(), 4), examples=len(y))


def distill(args, model, optimizer, device, destination):
    from infer import encode, encode_prior_batch

    examples, features, masks, labels = [], [], [], []
    with args.teacher_data.open(encoding="utf-8") as stream:
        for line in stream:
            position = json.loads(line)
            observation, legal = encode(position)
            values = np.full(ACTIONS, -100.0, dtype=np.float32)
            for target in position["targets"]:
                if legal[target["move"]]:
                    values[target["move"]] = target["win"] + 0.12 * target["tie"]
            if (values == -100.0).all():
                continue
            weights = np.exp((values - values.max()) / 0.09)
            labels.append(weights / weights.sum())
            features.append(observation)
            masks.append(legal)
            examples.append(position)
    x = np.stack(features)
    legal = np.stack(masks)
    if model.prior:
        x = np.column_stack((x, encode_prior_batch(examples, legal)))
    x = tensor(x, device)
    legal = tensor(legal, device)
    y = tensor(np.stack(labels), device)
    for epoch in range(args.distill_epochs):
        for ids in torch.randperm(len(y), device=device).split(2048):
            logits, _ = model(x[ids])
            loss = -(y[ids] * F.log_softmax(masked(logits, legal[ids]), dim=-1)).sum(-1).mean()
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 0.6)
            optimizer.step()
        event(destination, "search_distillation", epoch=epoch + 1, examples=len(y), loss=round(loss.item(), 4))


def ppo(args, model, optimizer, table, device, destination, start, best):
    shape = (args.horizon, args.envs)
    obs = torch.empty((*shape, model.input_size), device=device)
    legal = torch.empty((*shape, ACTIONS), dtype=torch.bool, device=device)
    actions = torch.empty(shape, dtype=torch.long, device=device)
    values = torch.empty(shape, device=device)
    log_probs = torch.empty_like(values)
    rewards = torch.empty_like(values)
    alive = torch.empty_like(values)
    advantages = torch.empty_like(values)

    for update in range(1, args.updates + 1):
        if time.monotonic() - start > args.seconds:
            break
        fraction = 1 - (update - 1) / args.updates
        optimizer.param_groups[0]["lr"] = args.lr * (0.35 + 0.65 * fraction)
        completed = wins = 0
        with torch.no_grad():
            for t in range(args.horizon):
                obs[t].copy_(tensor(table.obs, device))
                legal[t].copy_(tensor(table.mask, device))
                logits, values[t] = model(obs[t])
                distribution = torch.distributions.Categorical(logits=masked(logits, legal[t]))
                moves = distribution.sample()
                actions[t] = moves
                log_probs[t] = distribution.log_prob(moves)
                table.advance(moves.cpu().numpy())
                rewards[t].copy_(tensor(table.reward, device))
                alive[t].copy_(tensor(~table.done, device))
                completed += int(table.done.sum())
                wins += int((table.terminal[table.done] == 1).sum())
            _, next_value = model(tensor(table.obs, device))
            lag = torch.zeros(args.envs, device=device)
            for t in reversed(range(args.horizon)):
                temporal = rewards[t] + 0.998 * alive[t] * next_value - values[t]
                lag = temporal + 0.998 * 0.96 * alive[t] * lag
                advantages[t] = lag
                next_value = values[t]
            targets = (advantages + values).flatten()
        flat_obs = obs.reshape(-1, model.input_size)
        flat_mask = legal.reshape(-1, ACTIONS)
        flat_actions = actions.flatten()
        flat_probs = log_probs.flatten()
        flat_adv = advantages.flatten()
        flat_adv = (flat_adv - flat_adv.mean()) / (flat_adv.std() + 1e-8)
        kl = torch.tensor(0.0, device=device)
        for _ in range(4):
            for ids in torch.randperm(len(targets), device=device).split(args.minibatch):
                logits, predicted = model(flat_obs[ids])
                policy = torch.distributions.Categorical(logits=masked(logits, flat_mask[ids]))
                change = policy.log_prob(flat_actions[ids]) - flat_probs[ids]
                ratio = change.exp()
                a = flat_adv[ids]
                gain = torch.minimum(ratio * a, ratio.clamp(0.8, 1.2) * a)
                entropy = policy.entropy().mean()
                value_loss = F.smooth_l1_loss(predicted, targets[ids])
                exploration = args.entropy_end + (args.entropy_start - args.entropy_end) * fraction
                loss = -gain.mean() + 0.75 * value_loss - exploration * entropy
                optimizer.zero_grad(set_to_none=True)
                loss.backward()
                torch.nn.utils.clip_grad_norm_(model.parameters(), 0.6)
                optimizer.step()
                with torch.no_grad():
                    kl = (ratio - 1 - change).mean()
            if kl.item() > 0.028:
                break
        elapsed = time.monotonic() - start
        event(destination, "ppo", update=update, transitions=update * args.envs * args.horizon,
              sampled_win=round(wins / max(1, completed), 4), kl=round(kl.item(), 4),
              elapsed_s=round(elapsed, 1))
        if args.league and update % args.league_refresh == 0 and update < args.updates:
            table.opponents.append(opponent_for(copy.deepcopy(model), device))
            event(destination, "league_snapshot", update=update, frozen_opponents=len(table.opponents))
        if update % args.eval_every == 0 or update == args.updates or elapsed > args.seconds:
            best = checkpoint(args, model, destination, device, update, best)
    return best


def checkpoint(args, model, destination, device, update, best):
    result = evaluate(model, args.validation, 38849671, device)
    item = {"model": model.state_dict(), "width": args.width, "update": update, "prior": model.prior,
            "result": result, "obs_size": model.input_size, "actions": ACTIONS}
    atomic_save(destination / "latest.pt", item)
    key = result["wins"], result["mean_margin"]
    if key > best:
        atomic_save(destination / "best.pt", item)
        best = key
    event(destination, "validation", update=update, best_wins=best[0], **result)
    return best


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--envs", type=int, default=1024)
    parser.add_argument("--horizon", type=int, default=48)
    parser.add_argument("--warm-steps", type=int, default=70)
    parser.add_argument("--updates", type=int, default=120)
    parser.add_argument("--seconds", type=int, default=1100)
    parser.add_argument("--validation", type=int, default=4096)
    parser.add_argument("--eval-every", type=int, default=8)
    parser.add_argument("--minibatch", type=int, default=8192)
    parser.add_argument("--width", type=int, default=192)
    parser.add_argument("--seed", type=int, default=7061432)
    parser.add_argument("--lr", type=float, default=0.00035)
    parser.add_argument("--resume", type=Path)
    parser.add_argument("--device", choices=["cuda", "cpu"], default="cuda")
    parser.add_argument("--tactical-prior", action="store_true")
    parser.add_argument("--teacher-data", type=Path)
    parser.add_argument("--distill-epochs", type=int, default=12)
    parser.add_argument("--entropy-start", type=float, default=0.018)
    parser.add_argument("--entropy-end", type=float, default=0.006)
    parser.add_argument("--shaping", type=float, default=0.007)
    parser.add_argument("--league", type=Path, nargs="+")
    parser.add_argument("--house-fraction", type=float, default=0.55)
    parser.add_argument("--league-refresh", type=int, default=50)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    start = time.monotonic()
    torch.manual_seed(args.seed)
    if args.device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("A CUDA training runtime is required for this run")
    device = torch.device(args.device)
    if args.device == "cpu":
        torch.set_num_threads(2)
    torch.set_float32_matmul_precision("high")
    model = Policy(args.width, args.tactical_prior).to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=0.0001)
    event(args.out, "startup", device=(torch.cuda.get_device_name() if args.device == "cuda" else "Colab CPU"),
          torch=torch.__version__,
          envs=args.envs, limit_s=args.seconds, seed=args.seed)
    if args.league:
        from league import LeagueTable
        opponents = [opponent_for(restore(path, device), device) for path in args.league]
        table = LeagueTable(args.envs, args.seed, opponents, args.house_fraction,
                            args.tactical_prior, args.shaping)
        event(args.out, "league", frozen_opponents=len(opponents), house_fraction=args.house_fraction)
    else:
        table = Table(args.envs, args.seed, args.tactical_prior, args.shaping)
    if args.resume:
        data = torch.load(args.resume, map_location=device, weights_only=True)
        model.load_state_dict(data["model"])
    elif args.warm_steps:
        imitate(args, model, optimizer, table, device, args.out)
    reference = evaluate(None, args.validation, 38849671, device)
    event(args.out, "teacher", **reference)
    best = checkpoint(args, model, args.out, device, 0, (-1, -100.0))
    if args.teacher_data:
        distill(args, model, optimizer, device, args.out)
        best = checkpoint(args, model, args.out, device, -1, best)
    best = ppo(args, model, optimizer, table, device, args.out, start, best)
    event(args.out, "complete", best_wins=best[0], seconds=round(time.monotonic() - start, 1))


if __name__ == "__main__":
    main()
