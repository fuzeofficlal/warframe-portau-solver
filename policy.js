function createPortauPolicy(model, artifact) {
  function floats(encoded) {
    const raw = atob(encoded);
    const bytes = Uint8Array.from(raw, character => character.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    return Float32Array.from({ length: bytes.length / 4 }, (_, index) => view.getFloat32(index * 4, true));
  }

  const layers = artifact.layers.map(layer => ({
    inputs: layer.inputs,
    outputs: layer.outputs,
    weights: floats(layer.weights),
    bias: floats(layer.bias),
  }));

  function tactical(input, board, scores, output) {
    output.fill(-30);
    const counts = new Int16Array(15).fill(4, 1);
    const held = new Int16Array(15);
    const cards = input.hand.map(card => card.rank);
    let empty = 0;
    for (const slot of model.ranks) {
      if (board[slot]) counts[board[slot]]--;
      else empty++;
    }
    for (const rank of cards) {
      held[rank]++;
      counts[rank]--;
    }
    for (const rank of input.discarded) counts[rank]--;
    const total = counts.reduce((sum, n) => sum + n, 0);
    let peak = -100;
    let live = 0;
    for (const move of model.placements(board, cards, scores)) {
      const card = cards[move.index];
      const slot = move.slot;
      const old = board[slot];
      const immediate = scores[slot];
      live = Math.max(live, immediate);
      let value = immediate + 8;
      if (empty !== 1 || old) {
        board[slot] = card;
        const after = model.possibleScores(board);
        board[slot] = old;
        let retained = 0;
        for (const slot of model.ranks) {
          if (held[slot] > Number(card === slot)) retained = Math.max(retained, after[slot]);
        }
        const flexible = held[14] - Number(card === 14) + Number(Boolean(old));
        value = immediate + 0.16 * retained - (empty <= 2 ? 1.12 : 0.75) * model.expectedReply(after, counts, total)
          + Math.min(1.5, flexible) * (empty <= 2 ? 0.25 : 1.25);
      }
      output[actionIndex(move, input.hand)] = value;
      peak = Math.max(peak, value);
    }
    const costs = new Map();
    if (input.points && !input.deckEmpty) {
      for (const card of input.hand) {
        if (card.fresh) continue;
        const rank = card.rank;
        costs.set(rank, rank === 14 ? 12 : scores[rank] * (held[rank] > 1 ? 0.16 : 1));
      }
    }
    if (!costs.size && peak === -100) {
      output[40] = 0;
      return;
    }
    const min = Math.min(...costs.values());
    let tradeGain = -1.6;
    if (peak > -100 && live < 4 && min < 2 && total) {
      let improvement = counts[14] * Math.max(0, Math.max(...scores) - live);
      for (const rank of model.ranks) improvement += counts[rank] * Math.max(0, scores[rank] - live);
      tradeGain = improvement / total - 1.12;
    }
    for (const [rank, cost] of costs) {
      output[25 + rank] = (peak === -100 ? 0 : peak + tradeGain) - 0.35 * (cost - min);
    }
  }

  function observe(input) {
    const observation = new Float32Array(artifact.prior ? 125 : 84);
    const board = Uint8Array.from(input.board, (state, rank) => state === 2 ? model.JOKER : state ? rank : 0);
    const scores = model.possibleScores(board);
    for (const slot of model.ranks) {
      const offset = (slot - 1) * 6;
      if (input.board[slot]) observation[offset + input.board[slot] - 1] = 1;
      observation[offset + 2] = scores[slot] / 7;
    }
    for (const rank of input.discarded) {
      observation[rank === 14 ? 80 : (rank - 1) * 6 + 5] += 0.25;
    }
    for (const entry of input.hand) {
      const offset = entry.rank === 14 ? 78 : (entry.rank - 1) * 6 + 3;
      observation[offset] += 0.25;
      if (entry.fresh) observation[offset + 1] += 0.25;
    }
    observation[81] = input.points / 70;
    observation[82] = input.hand.length / 4;
    observation[83] = Number(Boolean(input.deckEmpty));
    if (artifact.prior) tactical(input, board, scores, observation.subarray(84));
    return observation;
  }

  function logits(observation) {
    let current = observation;
    for (let index = 0; index < layers.length; index++) {
      const layer = layers[index];
      const next = new Float32Array(layer.outputs);
      for (let row = 0; row < layer.outputs; row++) {
        let value = layer.bias[row];
        for (let col = 0; col < layer.inputs; col++) {
          value += layer.weights[row * layer.inputs + col] * current[col];
        }
        next[row] = index < layers.length - 1 ? Math.max(0, value) : value;
      }
      current = next;
    }
    if (artifact.prior) {
      const tactical = observation.subarray(84);
      const peak = Math.max(...tactical);
      for (let index = 0; index < current.length; index++) {
        current[index] += 1.7 * Math.max(-3, tactical[index] - peak);
      }
    }
    return current;
  }

  function actionIndex(move, hand) {
    if (move.type === 'pass') return 40;
    const rank = hand[move.index].rank;
    if (move.type === 'trade') return 25 + rank;
    return rank === 14 ? 12 + move.slot : move.slot - 1;
  }

  function rank(input, moves) {
    const output = logits(observe(input));
    return moves.slice().sort((a, b) => output[actionIndex(b, input.hand)] - output[actionIndex(a, input.hand)]);
  }

  function recommend(input) {
    const board = Uint8Array.from(input.board, (state, slot) => state === 2 ? model.JOKER : state ? slot : 0);
    const hand = input.hand.map(({ rank }, index) => model.cardFor(rank, index));
    const game = {
      board, turn: 'player', over: false, deck: input.deckEmpty ? [] : [true],
      player: { hand, points: input.points, fresh: hand.filter((_, index) => input.hand[index].fresh) },
    };
    const moves = new Map();
    for (const move of model.playerActions(game)) {
      const cardRank = input.hand[move.index]?.rank ?? 0;
      const key = [move.type, cardRank, move.slot].join('/');
      if (!moves.has(key)) moves.set(key, { ...move, rank: cardRank, near: false });
    }
    return rank(input, [...moves.values()]);
  }

  function breakTie(input, moves) {
    const [head, ...rest] = moves;
    if (!head || head.availability < 0.985) return head;
    const close = [head, ...rest.filter(move =>
      move.near && move.availability >= 0.985 && head.win - move.win <= 0.023)];
    if (close.length < 2) return head;
    const output = logits(observe(input));
    const value = move => output[actionIndex(move, input.hand)];
    const favoured = close.reduce((best, move) => value(move) > value(best) ? move : best);
    return value(favoured) - value(head) >= 1.15 ? favoured : head;
  }

  return { rank, recommend, breakTie, logits, observe };
}

if (typeof module === 'object' && module.exports) module.exports = createPortauPolicy;
