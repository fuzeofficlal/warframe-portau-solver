function createPortauSolver(model) {
  const { ranks, JOKER, cardRank, cardFor, placementScore } = model;

  function seeded(seed) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function validate(input) {
    const filled = ranks.filter(rank => input.board[rank]);
    if (!filled.length) return '先把桌上的牌点出来，开局桌面上至少有一张普通牌。';
    if (!filled.some(rank => input.board[rank] === 1)) return '桌上至少得有一张普通牌，开局那张不能换成 Joker。';
    if (filled.length === 13) return '桌面全满了，这把已经结束了。';
    if (input.hand.length > 4) return '手牌最多 4 张。';
    if (input.hand.length < 4 && !input.deckEmpty) return '手牌还不够 4 张；要是牌堆已经抽空，展开「更多选项」勾上就行。';
    if (input.points === null || !Number.isInteger(input.points) || input.points < 0) return '请填一下你现在的分数。';
    const fresh = input.hand.filter(card => card.fresh).length;
    if (filled.length === 1 && (input.points > 0 || fresh || input.deckEmpty || input.discarded.length)) {
      return '桌上只有开局那张牌时，分数应是 0，也不会有换牌、弃牌或空牌堆。';
    }
    if (input.points + fresh > (filled.length - 1) * 8) return '分数和桌面牌数对不上，核对一下桌上的牌和当前分数。';
    const counts = new Uint8Array(15);
    for (const slot of filled) counts[input.board[slot] === 2 ? JOKER : slot]++;
    for (const entry of input.hand) counts[entry.rank]++;
    for (const rank of input.discarded) counts[rank]++;
    const excess = counts.findIndex(count => count > 4);
    if (excess > 0) return `桌面、手牌加弃牌里，${label(excess)} 超过 4 张了，看看哪张点重了。`;
    return '';
  }

  function label(rank) {
    return { 1: 'A', 11: 'J', 12: 'Q', 13: 'K', 14: 'Joker' }[rank] ?? String(rank);
  }

  function publicCards(input) {
    const board = new Uint8Array(14);
    const used = new Uint8Array(15);
    const allocate = rank => cardFor(rank, used[rank]++);
    for (const slot of ranks) {
      if (input.board[slot]) board[slot] = allocate(input.board[slot] === 2 ? JOKER : slot);
    }
    const hand = input.hand.map(entry => allocate(entry.rank));
    const fresh = hand.filter((_, index) => input.hand[index].fresh);
    const discarded = input.discarded.map(allocate);
    const unseen = model.newDeck().filter(card => Math.floor((card - 1) / 14) >= used[cardRank(card)]);
    return { board, hand, fresh, discarded, unseen };
  }

  // Reconstruct feasible scoring sequences from the public slots and our score.
  // Without an observed history, the skipped turns and historical trades use a prior.
  function estimateHistory(input, cards, random, attempts) {
    const filled = ranks.filter(rank => cards.board[rank]);
    const openings = filled.filter(rank => input.board[rank] === 1);
    const placements = filled.length - 1;
    const fresh = cards.fresh.length;
    const observedDealer = Number.isInteger(input.dealerPoints) ? input.dealerPoints : null;
    const observedHand = Number.isInteger(input.dealerHandSize) && input.dealerHandSize >= 0
      && input.dealerHandSize <= 4 ? input.dealerHandSize : null;
    const observedStock = input.stockCount;
    if (observedDealer !== null && observedHand !== null && Number.isInteger(observedStock)
        && observedStock >= 0 && observedHand + observedStock <= cards.unseen.length) {
      return { histories: [{ score: observedDealer, hand: observedHand, deck: observedStock, weight: 1 }],
        approximate: false };
    }
    if (!placements) return { histories: [{ score: 0, hand: 4, deck: 47, weight: 1 }], approximate: false };
    const minimumStock = input.canTrade === true ? 1 : 0;
    const population = new Map();
    const spareJokers = 4 - filled.filter(rank => input.board[rank] === 2).length
      - cards.hand.filter(card => cardRank(card) === JOKER).length
      - cards.discarded.filter(card => cardRank(card) === JOKER).length;
    let bestPenalty = Infinity;
    for (let sample = 0; sample < attempts; sample++) {
      const opening = openings[Math.floor(random() * openings.length)];
      const order = model.shuffle(filled.filter(rank => rank !== opening), random);
      const base = placements % 2;
      const coin = random();
      const extras = coin < 0.51 ? 0 : coin < 0.8 ? 2 : coin < 0.94 ? 4
        : coin < 0.99 ? 6 : 8 + 2 * Math.floor(random() * 6);
      const turns = placements + base + extras;
      const board = new Uint8Array(14);
      board[opening] = 1;
      const scores = [0, 0];
      const passes = [0, 0];
      const replaced = [];
      let placed = 0;
      let regular = 1;
      let impossiblePasses = 0;
      for (let turn = 0; turn < turns; turn++) {
        const actor = turn % 2;
        if (random() * (turns - turn) < placements - placed) {
          const slot = order[placed++];
          scores[actor] += placementScore(board, slot);
          board[slot] = 1;
          if (input.board[slot] === 1) regular++;
        } else {
          const candidates = order.slice(0, placed).filter(slot => input.board[slot] === 1 && !replaced.includes(slot));
          const discardedInPasses = 4 * (passes[0] + passes[1]);
          const enoughDeadCards = 3 * regular - discardedInPasses >= 4;
          const couldBeDepleted = 47 - placed - discardedInPasses <= scores[0] + scores[1];
          if (candidates.length && replaced.length < spareJokers && (!enoughDeadCards || random() < 0.35)) {
            scores[actor]++;
            replaced.push(candidates[Math.floor(random() * candidates.length)]);
          } else {
            passes[actor]++;
            if (!enoughDeadCards && !couldBeDepleted) impossiblePasses++;
          }
        }
      }
      const ourTrades = scores[0] - input.points;
      const dealerTradeLimit = Math.min(Math.ceil(turns / 2), scores[1]);
      let dealerTrades;
      if (observedDealer === null) {
        dealerTrades = Math.min(dealerTradeLimit, passes[1] ? Math.floor(random() * (passes[1] + 1)) : 0);
        for (let turn = dealerTrades; turn < dealerTradeLimit; turn++) {
          if (random() < 0.13) dealerTrades++;
        }
      } else {
        dealerTrades = Math.max(0, Math.min(dealerTradeLimit, scores[1] - observedDealer));
      }
      const consumed = placements + 4 * (passes[0] + passes[1]) + Math.max(0, ourTrades) + dealerTrades;
      const deck = input.deckEmpty || cards.hand.length < 4 ? 0 : Math.max(minimumStock, 47 - consumed);
      const dealerHand = observedHand ?? (deck ? 4
        : Math.min(4, Math.max(0, 4 - Math.max(0, consumed - 47 - (4 - cards.hand.length)))));
      const shortage = Math.max(0, deck + dealerHand - cards.unseen.length);
      const shortTrades = Math.max(0, fresh - ourTrades);
      const excessTrades = Math.max(0, ourTrades - 4 * (turns / 2) - fresh);
      const visibleDiscards = Math.max(0, cards.discarded.length - 4 * passes[0] - Math.max(0, ourTrades));
      const simulatedScore = scores[1] - dealerTrades;
      const score = observedDealer ?? simulatedScore;
      const wouldBeBlocked = score > input.points + 7 * (13 - filled.length);
      const penalty = 3 * (shortTrades + excessTrades + impossiblePasses + Number(wouldBeBlocked))
        + shortage + visibleDiscards + 3 * Math.abs(score - simulatedScore);
      if (penalty > bestPenalty) continue;
      if (penalty < bestPenalty) {
        population.clear();
        bestPenalty = penalty;
      }
      const possibleDeck = Math.min(deck, Math.max(0, cards.unseen.length - dealerHand));
      const weight = Math.exp(-0.58 * Math.max(0, ourTrades - fresh));
      const key = `${score}/${dealerHand}/${possibleDeck}`;
      const existing = population.get(key);
      if (existing) existing.weight += weight;
      else population.set(key, { score, hand: dealerHand, deck: possibleDeck, weight });
    }
    return { histories: [...population.values()], approximate: bestPenalty !== 0 };
  }

  function world(cards, history, random, points) {
    const unseen = model.shuffle(cards.unseen.slice(), random);
    const dealer = unseen.splice(0, history.hand);
    return {
      board: cards.board.slice(),
      deck: unseen.slice(0, history.deck),
      turn: 'player',
      over: false,
      empty: ranks.filter(rank => !cards.board[rank]).length,
      player: { hand: cards.hand.slice(), points, fresh: cards.fresh.slice(), discarded: cards.discarded.slice() },
      dealer: { hand: dealer, points: history.score, fresh: [] },
    };
  }

  function clone(game) {
    return {
      ...game, board: game.board.slice(), deck: game.deck.slice(),
      player: {
        ...game.player, hand: game.player.hand.slice(), fresh: game.player.fresh.slice(),
        discarded: game.player.discarded.slice(),
      },
      dealer: { ...game.dealer, hand: game.dealer.hand.slice(), fresh: [] },
    };
  }

  function remaining(board, player) {
    const counts = new Uint8Array(15).fill(4, 1);
    for (const rank of ranks) if (board[rank]) counts[cardRank(board[rank])]--;
    for (const card of player.hand) counts[cardRank(card)]--;
    for (const card of player.discarded) counts[cardRank(card)]--;
    return counts;
  }

  // Continuation policy only sees the same information as a human player.
  // Compare immediate payout, newly exposed replies, and the value of retained cards.
  function continuation(game) {
    const { board, player } = game;
    const scores = model.possibleScores(board);
    const plays = model.placements(board, player.hand, scores);
    const trades = game.deck.length ? model.swapOptions(player) : [];
    const counts = remaining(board, player);
    const total = counts.reduce((sum, count) => sum + count, 0);
    let best;
    let bestValue = -Infinity;
    const evaluated = new Set();
    for (const move of plays) {
      const active = player.hand[move.index];
      const joker = cardRank(active) === JOKER;
      const key = move.slot * 2 + Number(joker);
      if (evaluated.has(key)) continue;
      evaluated.add(key);
      const previous = board[move.slot];
      if (game.empty === 1 && !previous) {
        const value = move.points + 8;
        if (value > bestValue) {
          best = move;
          bestValue = value;
        }
        continue;
      }
      board[move.slot] = active;
      const after = model.possibleScores(board);
      board[move.slot] = previous;
      let retained = 0;
      let flexible = previous ? 1 : 0;
      for (let index = 0; index < player.hand.length; index++) {
        if (index === move.index) continue;
        const rank = cardRank(player.hand[index]);
        if (rank === JOKER) flexible++;
        else retained = Math.max(retained, after[rank]);
      }
      const threat = model.expectedReply(after, counts, total);
      const value = move.points - (game.empty <= 2 ? 1.12 : 0.75) * threat
        + 0.16 * retained + Math.min(1.5, flexible) * (game.empty <= 2 ? 0.25 : 1.25);
      if (value > bestValue) {
        best = move;
        bestValue = value;
      }
    }
    if (!trades.length) return best ?? { type: 'pass' };

    let discard = trades[0];
    let discardValue = Infinity;
    for (const trade of trades) {
      const rank = cardRank(player.hand[trade.index]);
      const duplicate = player.hand.some((card, index) => index !== trade.index && cardRank(card) === rank);
      const value = rank === JOKER ? 12 : scores[rank] * (duplicate ? 0.16 : 1);
      if (value < discardValue) {
        discard = trade;
        discardValue = value;
      }
    }
    if (!best) return discard;
    const live = plays.reduce((highest, move) => Math.max(highest, move.points), 0);
    if (live >= 4 || discardValue >= 2 || !total) return best;
    const jokerValue = scores.reduce((highest, points) => Math.max(highest, points), 0);
    let improvement = counts[JOKER] * Math.max(0, jokerValue - live);
    for (const rank of ranks) improvement += counts[rank] * Math.max(0, scores[rank] - live);
    return improvement / total > 1.12 ? discard : best;
  }

  function finish(game, action, random, priorEmptyPasses = 0) {
    let emptyPasses = action.type === 'pass' && !game.deck.length ? priorEmptyPasses + 1 : 0;
    let reply = null;
    model.applyPlayer(game, action);
    for (let step = 0; !game.over && emptyPasses < 2 && step < 160; step++) {
      if (model.forfeit(game)) break;
      const stockWasEmpty = game.deck.length === 0;
      let passed;
      if (game.turn === 'dealer') {
        const { move } = model.runDealer(game, random);
        passed = !move;
        if (reply === null) reply = move?.points ?? 0;
      } else {
        const next = continuation(game);
        passed = next.type === 'pass';
        model.applyPlayer(game, next);
      }
      emptyPasses = passed && stockWasEmpty ? emptyPasses + 1 : 0;
    }
    return { outcome: model.result(game), margin: game.player.points - game.dealer.points, reply };
  }

  function actionKey(action) {
    return `${action.type}/${action.index ?? -1}/${action.slot ?? 0}`;
  }

  function rootActions(cards, input, histories) {
    const unique = new Map();
    const hasDeck = histories.some(entry => entry.deck > 0);
    const noDeck = histories.some(entry => entry.deck === 0);
    const state = { board: cards.board, turn: 'player', player: { ...cards, points: input.points } };
    const candidates = model.playerActions({ ...state, deck: hasDeck ? [true] : [] });
    if (hasDeck && noDeck && !candidates.some(action => action.type === 'play' || action.type === 'pass')) {
      candidates.push({ type: 'pass' });
    }
    for (const action of candidates) {
      const rank = action.index === undefined ? 0 : cardRank(cards.hand[action.index]);
      const key = `${action.type}/${rank}/${action.slot ?? 0}`;
      if (!unique.has(key)) unique.set(key, { ...action, rank });
    }
    return [...unique.values()];
  }

  function observationKey(game) {
    const { board, player } = game;
    const layout = ranks.map(rank => !board[rank] ? 0 : cardRank(board[rank]) === JOKER ? 2 : 1).join('');
    const hand = player.hand.map(card => cardRank(card) * (player.fresh.includes(card) ? -1 : 1)).join(',');
    return `${layout}/${hand}/${player.points}/${Number(!game.deck.length)}`;
  }

  function nextDecision(particle, action) {
    const game = clone(particle.game);
    const rootWasEmpty = !game.deck.length;
    model.applyPlayer(game, action);
    let used = 0;
    let emptyPasses = action.type === 'pass' && rootWasEmpty ? 1 : 0;
    if (game.turn === 'dealer') {
      const dealerRandom = seeded(particle.seed);
      const wasEmpty = !game.deck.length;
      const { move } = model.runDealer(game, () => { used++; return dealerRandom(); });
      emptyPasses = !move && wasEmpty ? emptyPasses + 1 : 0;
    }
    if (game.over || emptyPasses >= 2 || model.offersForfeit(game)) return null;
    return { game, used, emptyPasses };
  }

  function payoff(result) {
    return (result.outcome === 1 ? 1 : result.outcome === 0 ? 0.22 : 0)
      + Math.min(20, Math.max(-20, result.margin)) * 0.006;
  }

  function groupedMoveKey(game, move) {
    const card = move.index === undefined ? 0 : cardRank(game.player.hand[move.index]);
    return `${move.type}/${card}/${move.slot ?? 0}`;
  }

  function groupMoves(game) {
    const seen = new Set();
    const moves = model.playerActions(game);
    return moves.filter(move => {
      const key = groupedMoveKey(game, move);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // Learn the follow-up only from worlds with the same player-visible state.
  // Evaluate it on the other fold so a rollout cannot choose using its own hidden cards.
  function refine(stat, particles, maxGroups) {
    const groups = new Map();
    for (let index = 0; index < particles.length; index++) {
      if (!stat.trials[index]) continue;
      const next = nextDecision(particles[index], stat.action);
      if (!next) continue;
      const key = observationKey(next.game);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ index, ...next });
    }
    const frequent = [...groups.values()].filter(group => group.length >= 12)
      .sort((left, right) => right.length - left.length).slice(0, maxGroups);
    let updates = 0;
    let improvement = 0;
    const changes = [];
    for (const group of frequent) {
      const example = group[0].game;
      const base = actionKey(continuation(example));
      const candidates = groupMoves(example).filter(move => actionKey(move) !== base);
      candidates.sort((left, right) => (right.points ?? 0) - (left.points ?? 0));
      let best = [null, null];
      const gains = [0.10, 0.10];
      for (const action of candidates.slice(0, 9)) {
        const trials = group.map(entry => {
          const random = seeded(particles[entry.index].seed);
          for (let count = 0; count < entry.used; count++) random();
          return finish(clone(entry.game), action, random, entry.emptyPasses);
        });
        const total = [0, 0];
        for (let index = 0; index < group.length; index++) {
          total[index % 2] += payoff(trials[index]) - payoff(stat.trials[group[index].index]);
        }
        for (let fold = 0; fold < 2; fold++) {
          const count = Math.floor((group.length + 1 - fold) / 2);
          const improvement = total[fold] / (count + 4);
          if (improvement > gains[fold]) {
            gains[fold] = improvement;
            best[fold] = trials;
          }
        }
      }
      for (let index = 0; index < group.length; index++) {
        const trial = best[1 - (index % 2)]?.[index];
        if (trial) {
          const sample = group[index].index;
          improvement += payoff(trial) - payoff(stat.trials[sample]);
          if (stat.action.type !== 'trade') trial.reply = stat.trials[sample].reply;
          changes.push({ sample, trial });
          updates++;
        }
      }
    }
    if (improvement <= 0 || !updates) return 0;
    for (const { sample, trial } of changes) stat.trials[sample] = trial;
    return updates;
  }


  function treeReward(result, context) {
    return result.outcome === 1 ? 1 : result.outcome === 0 ? context.tieWeight : 0;
  }

  function treeStep(entry, action) {
    const game = clone(entry.game);
    const random = seeded(entry.seed);
    let used = entry.used;
    for (let index = 0; index < used; index++) random();
    let passes = action.type === 'pass' && !game.deck.length ? entry.passes + 1 : 0;
    model.applyPlayer(game, action);
    if (!game.over && passes < 2 && game.turn === 'dealer') {
      const empty = !game.deck.length;
      const { move } = model.runDealer(game, () => { used++; return random(); });
      passes = !move && empty ? passes + 1 : 0;
    }
    const terminal = game.over || passes >= 2 || model.forfeit(game);
    return {
      game, seed: entry.seed, used, passes,
      result: terminal ? { outcome: model.result(game), margin: game.player.points - game.dealer.points } : null,
    };
  }

  function treeObservation(entry) {
    const { game } = entry;
    // Only facts the player can observe after taking the preceding action.
    return observationKey(game) + '/' + game.player.discarded.map(cardRank).sort((a, b) => a - b).join(',');
  }

  function treeGroups(entries) {
    const groups = new Map();
    for (const entry of entries) {
      const key = treeObservation(entry);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    return groups;
  }

  function treeWorldKey(entry) {
    if (entry.key) return entry.key;
    const { game } = entry;
    const dealer = game.dealer.hand.map(cardRank).join(',');
    const stock = game.deck.map(cardRank).join(',');
    entry.key = [treeObservation(entry), game.dealer.points, dealer, stock,
      entry.seed, entry.used, entry.passes].join(':');
    return entry.key;
  }

  function treeTail(entry, action, context) {
    const key = treeWorldKey(entry) + ':' + actionKey(action);
    const saved = context.tails.get(key);
    if (saved) {
      context.hits++;
      return saved;
    }
    const random = seeded(entry.seed);
    for (let index = 0; index < entry.used; index++) random();
    const result = finish(clone(entry.game), action, random, entry.passes);
    context.tails.set(key, result);
    context.work++;
    return result;
  }

  function treePlan(entries, depth, context) {
    const first = continuation(entries[0].game);
    const fallback = {
      action: first, branches: new Map(),
      value: entries.reduce((value, entry) => value + treeReward(treeTail(entry, first, context), context), 0),
    };
    if (!depth || entries.length < 5 || context.work >= context.limit) return fallback;
    let best = fallback;
    context.nodes++;
    // Try the rollout policy first to establish a lower bound for the remaining actions.
    const game = entries[0].game;
    const firstKey = groupedMoveKey(game, first);
    const actions = [first, ...groupMoves(game).filter(move => groupedMoveKey(game, move) !== firstKey)];
    for (const action of actions) {
      if (context.work >= context.limit) {
        context.limited++;
        break;
      }
      if (context.prune && best.value >= entries.length) {
        context.pruned++;
        break;
      }
      const groups = new Map();
      let value = 0;
      let remaining = 0;
      for (const entry of entries) {
        const next = treeStep(entry, action);
        if (next.result) value += treeReward(next.result, context);
        else {
          const key = treeObservation(next);
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(next);
          remaining++;
        }
      }
      context.work += entries.length;
      const branches = new Map();
      for (const [key, group] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
        // No remaining sampled world can contribute more than one win.
        if (context.prune && value + remaining <= best.value) break;
        const child = treePlan(group, depth - 1, context);
        value += child.value;
        remaining -= group.length;
        branches.set(key, child);
      }
      if (remaining) context.pruned++;
      else if (value > best.value) best = { action, branches, value };
    }
    return best;
  }

  function executeTree(entry, plan, context) {
    if (!plan) return treeTail(entry, continuation(entry.game), context);
    if (!plan.branches.size) return treeTail(entry, plan.action, context);
    const next = treeStep(entry, plan.action);
    return next.result ?? executeTree(next, plan.branches.get(treeObservation(next)), context);
  }

  function refineTree(stat, particles, depth, context) {
    const entries = [];
    for (let index = 0; index < particles.length; index++) {
      if (!stat.trials[index]) continue;
      const next = treeStep({ ...particles[index], used: 0, passes: 0 }, stat.action);
      if (!next.result) entries.push({ ...next, index, fold: particles[index].fold });
    }
    const groups = [...treeGroups(entries).values()].filter(group => group.length >= 10)
      .sort((a, b) => b.length - a.length).slice(0, 28);
    let evaluated = 0;
    for (const group of groups) {
      if (context.work >= context.limit) {
        context.limited++;
        break;
      }
      const folds = [0, 1].map(fold => group.filter(entry => entry.fold === fold));
      if (folds.some(fold => fold.length < 5)) continue;
      const plans = folds.map(fold => treePlan(fold, depth, context));
      for (const entry of group) {
        const trial = executeTree(entry, plans[1 - entry.fold], context);
        stat.trials[entry.index] = { ...trial, reply: stat.trials[entry.index].reply };
        evaluated++;
      }
    }
    return evaluated;
  }

  function summarize(stat) {
    stat.count = 0;
    stat.margin = 0;
    stat.wins = 0;
    stat.ties = 0;
    stat.stalled = 0;
    stat.replies = 0;
    stat.sevenPointReplies = 0;
    for (const result of stat.trials) {
      if (!result) continue;
      stat.count++;
      stat.margin += result.margin;
      if (result.outcome === 1) stat.wins++;
      if (result.outcome === 0) stat.ties++;
      if (result.outcome === null) stat.stalled++;
      if (result.reply !== null) stat.replies++;
      if (result.reply === 7) stat.sevenPointReplies++;
    }
    return stat;
  }

  function compareStats(a, b) {
    return b.wins / b.count - a.wins / a.count || b.ties / b.count - a.ties / a.count
      || b.margin / b.count - a.margin / a.count || (b.action.points ?? 0) - (a.action.points ?? 0);
  }

  function weightedChoice(histories, cumulative, random) {
    const target = random() * cumulative.at(-1);
    let low = 0;
    let high = cumulative.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (cumulative[mid] < target) low = mid + 1;
      else high = mid;
    }
    return histories[low];
  }

  function cumulativeWeights(histories) {
    let mass = 0;
    return histories.map(entry => (mass += entry.weight));
  }

  function boardView(card) {
    return !card ? 0 : cardRank(card) === JOKER ? 2 : 1;
  }

  function beliefRows(histories, tracked) {
    if (!tracked.length) return histories.map(entry => [entry.score, entry.hand, entry.deck, entry.weight]);
    const rows = new Map();
    for (const game of tracked) {
      const row = [game.dealer.points, game.dealer.hand.length, game.deck.length, 1];
      const key = row.slice(0, 3).join('/');
      if (rows.has(key)) rows.get(key)[3]++;
      else rows.set(key, row);
    }
    return [...rows.values()];
  }

  function replayHistory(evidence, prior, cards, random) {
    const rows = evidence.belief?.filter(row => Array.isArray(row) && row.length === 4
      && row.slice(0, 3).every(Number.isInteger) && row[0] >= 0
      && row[1] >= 0 && row[1] <= 4 && row[2] >= 0
      && row[1] + row[2] <= cards.unseen.length && row[3] > 0 && Number.isFinite(row[3]));
    if (rows?.length) return rows.map(([score, hand, deck, weight]) => ({ score, hand, deck, weight }));
    return estimateHistory(prior, cards, random, 7000).histories;
  }

  function trackLastTurn(input, random, samples) {
    const evidence = input.evidence;
    const prior = evidence?.before;
    const action = evidence?.action;
    if (!prior || !['play', 'trade'].includes(action?.type) || validate(prior)) return [];
    const oldCards = publicCards(prior);
    const exchanging = action.type === 'trade';
    const selected = oldCards.hand[action.index];
    const moves = exchanging ? model.swapOptions({ ...oldCards, points: prior.points })
      : model.placements(oldCards.board, oldCards.hand);
    const actual = moves.find(move => move.index === action.index && move.slot === action.slot);
    const ownChange = exchanging ? -1 : actual?.points;
    const discarded = exchanging ? [...prior.discarded, cardRank(selected)] : prior.discarded;
    if (!actual || prior.points + ownChange !== input.points
      || discarded.slice().sort().join(',') !== input.discarded.slice().sort().join(',')) return [];
    const expectedBoard = prior.board.slice();
    if (!exchanging) expectedBoard[action.slot] = boardView(selected);
    const changed = ranks.filter(rank => expectedBoard[rank] !== input.board[rank]);
    if (exchanging || evidence.passed) {
      if (changed.length) return [];
    } else {
      if (changed.length !== 1) return [];
      const previous = expectedBoard[changed[0]];
      const observed = input.board[changed[0]];
      if (observed === 0 || previous === 1 || (previous === 2 && observed !== 1)) return [];
    }
    if (!exchanging && input.hand.some(card => card.fresh)) return [];

    const freshRank = card => card.rank * (card.fresh ? -1 : 1);
    const missing = input.hand.map(freshRank);
    const kept = prior.hand.filter((_, index) => index !== action.index)
      .map(card => exchanging ? freshRank(card) : card.rank);
    if (actual.points === 1) kept.push(JOKER);
    for (const rank of kept) {
      const index = missing.indexOf(rank);
      if (index < 0) return [];
      missing.splice(index, 1);
    }
    if (missing.length > 1 || (actual.points === 1 && missing.length)) return [];
    const drawRank = Math.abs(missing[0] ?? 0);
    if (exchanging && missing[0] !== -drawRank) return [];
    const drawCards = oldCards.unseen.filter(card => cardRank(card) === drawRank);
    if (drawRank && !drawCards.length) return [];
    const histories = replayHistory(evidence, prior, oldCards, random);
    const cumulative = cumulativeWeights(histories);
    const matched = [];
    const desired = Math.min(1400, Math.max(240, samples));
    for (let attempt = 0; attempt < 16000 && matched.length < desired; attempt++) {
      const history = weightedChoice(histories, cumulative, random);
      if (actual.points !== 1 && Boolean(history.deck) !== Boolean(drawRank)) continue;
      let game;
      if (drawRank) {
        const card = drawCards[Math.floor(random() * drawCards.length)];
        game = world({ ...oldCards, unseen: oldCards.unseen.filter(entry => entry !== card) },
          { ...history, deck: history.deck - 1 }, random, prior.points);
        game.deck.push(card);
      } else {
        game = world(oldCards, history, random, prior.points);
      }
      model.applyPlayer(game, actual);
      if (game.over) continue;
      if (!exchanging) model.runDealer(game, random);
      if (game.over || model.offersForfeit(game) || (input.deckEmpty && game.deck.length)) continue;
      if (Number.isInteger(input.dealerPoints) && game.dealer.points !== input.dealerPoints) continue;
      if (Number.isInteger(input.dealerHandSize) && game.dealer.hand.length !== input.dealerHandSize) continue;
      if (Number.isInteger(input.stockCount) && game.deck.length !== input.stockCount) continue;
      if (input.canTrade === true && !game.deck.length) continue;
      if (!ranks.every(rank => boardView(game.board[rank]) === input.board[rank])) continue;
      const hand = game.player.hand.slice();
      game.player.hand = input.hand.map(({ rank, fresh }) => {
        const index = hand.findIndex(card => cardRank(card) === rank && game.player.fresh.includes(card) === fresh);
        return hand.splice(index, 1)[0];
      });
      matched.push(game);
    }
    return matched.length >= 40 ? matched : [];
  }

  // Every returned opponent hand and deck is synthesized from the public observation.
  function samplePublicWorlds(input, samples, seed) {
    const error = validate(input);
    if (error) return { error };
    const random = seeded(seed);
    const cards = publicCards(input);
    const { histories } = estimateHistory(input, cards, random, 7000);
    const tracked = trackLastTurn(input, seeded(seed ^ 0x17cae38b), samples);
    const cumulative = cumulativeWeights(histories);
    const worlds = Array.from({ length: samples }, (_, sample) => tracked.length
      ? tracked[sample < tracked.length ? sample : Math.floor(random() * tracked.length)]
      : world(cards, weightedChoice(histories, cumulative, random), random, input.points));
    return { worlds, belief: beliefRows(histories, tracked) };
  }

  function solve(input, { samples = 650, seed = 813371, progress = () => {}, lookahead = true, tree = false, prune = true } = {}) {
    const error = validate(input);
    if (error) return { error };
    const random = seeded(seed);
    const cards = publicCards(input);
    const { histories, approximate } = estimateHistory(input, cards, random, Math.max(7000, samples * 7));
    const tracked = trackLastTurn(input, seeded(seed ^ 0x17cae38b), samples);
    const actions = rootActions(cards, input, tracked.length ? tracked.map(game => ({ deck: game.deck.length })) : histories);
    const stats = actions.map(action => ({ action, trials: Array(samples) }));
    const particles = [];
    const folds = tree ? new WeakMap() : null;
    const cumulative = cumulativeWeights(histories);
    for (let sample = 0; sample < samples; sample++) {
      const game = tracked.length
        ? tracked[sample < tracked.length ? sample : Math.floor(random() * tracked.length)]
        : world(cards, weightedChoice(histories, cumulative, random), random, input.points);
      const dealerSeed = (random() * 4294967296) >>> 0;
      // A resampled tracked world remains in the same fold as its original.
      if (folds && !folds.has(game)) folds.set(game, sample % 2);
      particles.push({ game, seed: dealerSeed, fold: folds?.get(game) });
      const keys = new Set(model.playerActions(game).map(actionKey));
      for (const stat of stats) {
        if (keys.has(actionKey(stat.action))) {
          stat.trials[sample] = finish(clone(game), stat.action, seeded(dealerSeed));
        }
      }
      if ((sample + 1) % 75 === 0) progress(0.8 * (sample + 1) / samples, 'simulating');
    }
    const sorted = stats.map(summarize).filter(stat => stat.count > 0).sort(compareStats);
    const empty = ranks.filter(rank => !cards.board[rank]).length;
    let refinements = 0;
    const treeStats = tree ? { nodes: 0, pruned: 0, hits: 0, limited: 0, work: 0 } : null;
    if (tree && sorted.length > 1) {
      const depth = empty <= 3 ? 5 : empty <= 6 ? 3 : 2;
      const limit = Math.max(2200, samples * 19);
      for (let index = 0; index < sorted.length; index++) {
        progress(0.8 + 0.19 * index / sorted.length, 'tree');
        const context = { ...treeStats, work: 0, tails: new Map(), limit, prune, tieWeight: 0.5 / samples };
        refinements += refineTree(sorted[index], particles, depth, context);
        for (const key of ['nodes', 'pruned', 'hits', 'limited']) treeStats[key] = context[key];
        treeStats.work += context.work;
        summarize(sorted[index]);
      }
      sorted.sort(compareStats);
    } else if (lookahead && samples >= 300 && sorted.length > 1) {
      const eligible = empty <= 4
        ? sorted.filter(stat => stat.action.type !== 'play' || empty > 1 || stat.action.points === 1).slice(0, 7)
        : sorted.filter(stat => stat.action.type === 'trade').slice(0, 4);
      for (let index = 0; index < eligible.length; index++) {
        progress(0.8 + 0.19 * index / eligible.length, 'lookahead');
        refinements += refine(eligible[index], particles, samples >= 2000 ? 45 : 22);
        summarize(eligible[index]);
      }
      sorted.sort(compareStats);
    }
    const top = sorted[0];
    const results = sorted.map(stat => {
      let pairs = 0;
      let difference = 0;
      let square = 0;
      for (let sample = 0; sample < samples; sample++) {
        if (!top.trials[sample] || !stat.trials[sample]) continue;
        const delta = Number(top.trials[sample].outcome === 1) - Number(stat.trials[sample].outcome === 1);
        pairs++;
        difference += delta;
        square += delta * delta;
      }
      const average = pairs ? difference / pairs : 0;
      const independent = tracked.length ? Math.min(pairs, tracked.length) : pairs;
      const radius = independent > 1
        ? 1.96 * Math.sqrt(Math.max(0, square / pairs - average ** 2) / (independent - 1)) : 1;
      return {
        ...stat.action, count: stat.count, availability: stat.count / samples,
        win: stat.wins / stat.count, tie: stat.ties / stat.count, stalled: stat.stalled / stat.count,
        margin: stat.margin / stat.count, sevenReply: stat.replies ? stat.sevenPointReplies / stat.replies : null,
        near: stat !== top && pairs >= 40 && average - radius <= 0.001,
      };
    });
    return { samples, approximate: approximate && !tracked.length, tracked: tracked.length,
      belief: beliefRows(histories, tracked), refinements, treeStats, results };
  }

  return { validate, label, solve, seeded, samplePublicWorlds };
}

if (typeof module === 'object' && module.exports) module.exports = createPortauSolver;
