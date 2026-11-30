const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const model = require('./model.js')();
const solver = require('./solver.js')(model);

function position(occupied, ours = [], theirs = [], deck = [], player = 0, dealer = 0) {
  const board = new Uint8Array(14);
  for (const [slot, card] of occupied) board[slot] = card;
  return {
    board, deck: deck.slice(), empty: 13 - occupied.length, turn: 'player', over: false,
    player: { hand: ours.slice(), points: player, fresh: [] },
    dealer: { hand: theirs.slice(), points: dealer, fresh: [] },
  };
}

function observe(game) {
  return {
    board: Array.from(game.board, card => !card ? 0 : model.cardRank(card) === 14 ? 2 : 1),
    hand: game.player.hand.map(card => ({ rank: model.cardRank(card), fresh: game.player.fresh.includes(card) })),
    points: game.player.points,
    discarded: (game.player.discarded ?? []).map(model.cardRank),
    deckEmpty: !game.deck.length,
  };
}

test('opening deck has 56 unique cards, four jokers and eight dealt cards', () => {
  const game = model.startGame(solver.seeded(444));
  const all = [...game.deck, ...game.player.hand, ...game.dealer.hand, ...game.board.filter(Boolean)];
  assert.equal(new Set(all).size, 56);
  assert.equal(all.filter(card => model.cardRank(card) === 14).length, 4);
  assert.equal(game.deck.length, 47);
  assert.equal(game.turn, 'player');
  assert.equal(game.player.points, 0);
  assert.equal(game.dealer.points, 0);
  assert.equal(game.board.filter(Boolean).length, 1);
  assert.notEqual(model.cardRank(game.board.find(Boolean)), 14);
});

test('2 / 4 / 7 points depend on the nearest occupied slots', () => {
  const { board } = position([[3, 3], [9, 9]]);
  assert.equal(model.placementScore(board, 1), 2);
  assert.equal(model.placementScore(board, 5), 4);
  assert.equal(model.placementScore(board, 6), 7);
  board[5] = 14;
  assert.equal(model.placementScore(board, 4), 7);
  assert.equal(model.placementScore(board, 7), 7);
  assert.equal(model.placementScore(board, 6), 4);
});

test('stealing a joker awards one point, keeping four cards without drawing', () => {
  const game = position([[5, 14]], [5, 1, 3, 8], [], [12]);
  const move = model.playerActions(game).find(action => action.slot === 5);
  assert.equal(move.points, 1);
  model.applyPlayer(game, move);
  assert.equal(game.player.points, 1);
  assert.deepEqual(game.deck, [12]);
  assert.deepEqual(game.player.hand, [1, 3, 8, 14]);
  assert.equal(game.empty, 12);
  assert.equal(game.turn, 'dealer');
});

test('single trades spend a point, stay in turn, and protect only newly traded cards', () => {
  const game = position([[5, 5]], [19, 33, 47, 2], [], [9, 6], 5);
  model.applyPlayer(game, { type: 'trade', index: 0 });
  assert.deepEqual(game.player.hand, [33, 47, 2, 6]);
  assert.deepEqual(game.player.fresh, [6]);
  assert.equal(game.player.points, 4);
  assert.equal(game.turn, 'player');
  assert(!model.playerActions(game).some(move => move.type === 'trade' && move.index === 3));
  assert(model.playerActions(game).some(move => move.type === 'play' && move.index === 3));
});

test('whole-hand redraw requires both no playable card and no single trade', () => {
  const game = position([[5, 5], [6, 6]], [19, 33, 47, 20], [], [8, 9, 10, 11, 12], 1);
  assert(model.playerActions(game).every(move => move.type === 'trade'));
  game.player.points = 0;
  assert.deepEqual(model.playerActions(game), [{ type: 'pass' }]);
  model.applyPlayer(game, { type: 'pass' });
  assert.deepEqual(game.player.hand, [12, 11, 10, 9]);
  assert.equal(game.turn, 'dealer');
  assert.deepEqual(game.deck, [8]);
});

test('terminal and forfeit cases follow the website comparisons', () => {
  const game = position(model.ranks.filter(rank => rank !== 6).map(rank => [rank, rank]), [20], [], [], 10, 17);
  assert.equal(model.offersForfeit(game), false);
  model.applyPlayer(game, model.playerActions(game)[0]);
  assert.equal(game.turn, 'over');
  assert.equal(model.result(game), 0);
  const loss = position(model.ranks.filter(rank => rank !== 6).map(rank => [rank, rank]), [20], [], [], 10, 18);
  assert.equal(model.forfeit(loss), true);
  assert.equal(model.result(loss), -1);
});

test('solver enumerates plays, joker placements, and trades without seeing the dealer', () => {
  const game = position([[3, 3], [5, 5], [9, 9]], [4, 7, 12, 14], [], [1], 2);
  game.player.fresh = [12];
  const input = observe(game);
  const result = solver.solve(input, { samples: 160 });
  assert.equal(result.error, undefined);
  assert.equal(result.results.length, 16);
  assert(result.results.some(move => move.type === 'play' && move.rank === 14 && move.slot === 7));
  assert(!result.results.some(move => move.type === 'trade' && move.rank === 12));
  assert(result.results.every(move => move.win + move.tie + move.stalled <= 1.0000001));
  const opening = position([[6, 6]], [5, 7, 11, 14], [], [1]);
  const choice = solver.solve(observe(opening), { samples: 1200 }).results[0];
  assert.equal(choice.rank, 11);
  assert.equal(choice.points, 2);
});

test('solver includes only last card placement and ends without hidden-hand input', () => {
  const filled = model.ranks.filter(rank => rank !== 6).map(rank => [rank, rank]);
  const game = position(filled, [20, 13], [], [], 21);
  const result = solver.solve(observe(game), { samples: 120 });
  assert.deepEqual(result.results.map(move => [move.type, move.slot, move.points]), [['play', 6, 7]]);
  assert.equal(result.results[0].stalled, 0);
});

test('winning chances can favor stealing a joker over immediately scoring four', () => {
  const game = position([[1, 1], [2, 2], [3, 14], [4, 4], [5, 5], [6, 6],
    [7, 7], [10, 10], [11, 11], [12, 28], [13, 13]], [15, 8, 12, 3], [], [9], 18);
  const { results } = solver.solve(observe(game), { samples: 700 });
  const [best] = results;
  const greedy = results.find(move => move.type === 'play' && move.slot === 8);
  assert.equal(best.slot, 12);
  assert.equal(best.points, 1);
  assert.equal(greedy.points, 4);
  assert(best.win - greedy.win > 0.2);
  assert(solver.solve(observe(game), { samples: 650 }).refinements > 0);
  assert.equal(solver.solve(observe(game), { samples: 650, lookahead: false }).refinements, 0);
});

test('recorded public moves and our own redraw update the dealer score belief', () => {
  const before = observe(position([[6, 6]], [5, 7, 11, 14], [], [10]));
  const old = solver.solve(before, { samples: 160 });
  const next = observe(position([[6, 6], [8, 8], [11, 11]], [5, 7, 14, 9], [], [10], 2));
  const evidence = { before, belief: old.belief, action: { type: 'play', index: 2, slot: 11 } };
  const updated = solver.solve({ ...next, evidence }, { samples: 160 });
  assert(updated.tracked >= 40);
  assert(updated.belief.every(row => row[0] === 4));

  const redraw = {
    ...next, points: 1, discarded: [5],
    hand: [{ rank: 7 }, { rank: 14 }, { rank: 9 }, { rank: 4, fresh: true }],
  };
  const afterTrade = solver.solve({
    ...redraw, evidence: { before: next, belief: updated.belief, action: { type: 'trade', index: 0 } },
  }, { samples: 160 });
  assert(afterTrade.tracked >= 40);
  assert(afterTrade.belief.every(row => row[0] === 4));

  next.board[10] = 1;
  assert.equal(solver.solve({ ...next, evidence }, { samples: 160 }).tracked, 0);
});

test('visible replay recognizes a Joker placed and reclaimed on the same slot', () => {
  const source = readFileSync(require('node:path').join(__dirname, 'extension/capture.js'), 'utf8');
  const findTurn = vm.runInNewContext(source + '\nobservePortauTurn');
  const board = Array(14).fill(0);
  board[2] = board[6] = 1;
  const boardIds = Array(14).fill(null);
  boardIds[2] = 'sun-2';
  boardIds[6] = 'sun-6';
  const before = { board, boardIds, hand: [
    { id: 'sun-joker', rank: 14 }, { id: 'core-8', rank: 8 },
  ], points: 4, dealerPoints: 3, dealerHandSize: 4, canPass: false };
  const now = { ...before, board: board.slice(), boardIds: boardIds.slice(), hand: [
    { id: 'core-8', rank: 8 }, { id: 'sun-9', rank: 9 },
  ], points: 11, dealerPoints: 4 };
  now.board[4] = 1;
  now.boardIds[4] = 'bloom-4';
  assert.deepEqual(JSON.parse(JSON.stringify(findTurn(model, before, now))),
    { action: { type: 'play', index: 0, slot: 4 }, dealerPassed: false, dealt: 1 });
});

test('simulated worlds preserve the dealer score when it is publicly observed', () => {
  const game = position([[2, 2], [3, 3], [4, 4]], [10, 5, 8, 11], [], [7], 2);
  for (const dealerPoints of [0, 7]) {
    const worlds = solver.samplePublicWorlds({ ...observe(game), dealerPoints }, 120, 81491).worlds;
    assert.equal(worlds.length, 120);
    assert(worlds.every(world => world.dealer.points === dealerPoints));
  }
  const known = { ...observe(game), dealerPoints: 7, stockCount: 38, dealerHandSize: 4 };
  const { worlds } = solver.samplePublicWorlds(known, 120, 29482);
  assert(worlds.every(world => world.deck.length === 38 && world.dealer.hand.length === 4));
});

test('tree pruning preserves the ranked estimates when both searches finish within their budget', () => {
  const game = position([[1, 15], [2, 44], [3, 17], [4, 4], [5, 33], [6, 48],
    [7, 7], [10, 24], [11, 53], [12, 54]], [20, 34, 10, 14], [], [56], 24);
  const options = { samples: 450, seed: 5707, tree: true };
  const full = solver.solve(observe(game), { ...options, prune: false });
  const pruned = solver.solve(observe(game), options);
  assert.equal(full.treeStats.limited, 0);
  assert.equal(pruned.treeStats.limited, 0);
  assert.deepEqual(pruned.results, full.results);
  assert(pruned.treeStats.pruned > 0);
  assert(pruned.treeStats.hits > 0);
  assert(pruned.treeStats.work < full.treeStats.work);
});

const oraclePath = process.env.PORTAU_ORIGINAL_SCRIPT;
test('official JavaScript parity across all board masks and 4,000 turns', { skip: !oraclePath }, async () => {
  const source = readFileSync(oraclePath, 'utf8');
  const names = new Set('we Te Ee U Ce _e R B V ve ye be z H Pe xe De Re Y Le Be ze L'.split(' '));
  const functions = [...source.matchAll(/\b(?:async )?function ([A-Za-z_$]+)\(/g)];
  const extracted = functions.flatMap((entry, index) => {
    if (!names.has(entry[1])) return [];
    const segment = source.slice(entry.index, functions[index + 1].index);
    return segment.slice(0, segment.lastIndexOf('}') + 1);
  }).join('\n');
  const noop = () => {};
  const context = {
    D: () => false, I: noop, K: noop, P: noop, A: noop, Fe: noop, Se: noop,
    O: noop, he: noop, n: {}, i: model.ranks, se: noop, ce: noop, Q: noop, me: noop,
    setTimeout: noop, CSS: { escape: card => card }, s: { querySelector: noop },
    m: { classList: { contains: () => false } },
    Math: Object.create(Math),
    j(actor) {
      if (context.t.deck.length) context.t[actor].hand.push(context.t.deck.pop());
    },
  };
  vm.createContext(context);
  vm.runInContext(extracted, context);
  const originalCard = card => ({ id: card, rank: model.cardRank(card), joker: model.cardRank(card) === 14 });
  for (let mask = 0; mask < 8192; mask++) {
    const board = new Uint8Array(14);
    const original = {};
    for (const slot of model.ranks) {
      const occupied = mask & (1 << (slot - 1));
      board[slot] = occupied ? slot : 0;
      original[slot] = occupied ? originalCard(slot) : null;
    }
    context.t = { board: original };
    for (const slot of model.ranks) {
      if (!board[slot]) assert.equal(model.placementScore(board, slot), context.U(slot));
    }
  }
  const setup = solver.seeded(8501);
  for (let sample = 0; sample < 2000; sample++) {
    const deck = model.shuffle(model.newDeck(), setup);
    const slots = model.shuffle(model.ranks.slice(), setup).slice(0, 1 + Math.floor(setup() * 12));
    const occupied = slots.map(slot => {
      let index = setup() < 0.23 ? deck.findIndex(card => model.cardRank(card) === 14) : -1;
      if (index < 0) index = deck.findIndex(card => model.cardRank(card) === slot);
      return [slot, deck.splice(index, 1)[0]];
    });
    const hand = deck.splice(0, Math.floor(setup() * 5));
    const stock = deck.slice(0, Math.floor(setup() * 14));
    const score = Math.floor(setup() * 10);
    const game = position(occupied, [], hand, stock, 0, score);
    game.turn = 'dealer';
    context.t = {
      turn: 'ai',
      board: Object.fromEntries(model.ranks.map(slot => [slot, game.board[slot] ? originalCard(game.board[slot]) : null])),
      deck: stock.map(originalCard),
      ai: { hand: hand.map(originalCard), points: score, drawnCardId: null, replacedJoker: false },
      player: { points: 0 },
    };
    const seed = Math.floor(setup() * 2 ** 32);
    context.Math.random = solver.seeded(seed);
    await context.z();
    model.runDealer(game, solver.seeded(seed));
    assert.deepEqual([...game.board.slice(1)], model.ranks.map(rank => context.t.board[rank]?.id || 0));
    assert.deepEqual(game.dealer.hand, Array.from(context.t.ai.hand, card => card.id));
    assert.deepEqual(game.deck, Array.from(context.t.deck, card => card.id));
    assert.equal(game.dealer.points, context.t.ai.points);
    assert.equal(game.over, context.Pe());
    if (!game.over) assert.equal(model.offersForfeit(game), !context.xe());

    const player = position(occupied, hand, [], stock, score, 0);
    const fresh = hand.filter(() => setup() < 0.25);
    player.player.fresh = fresh.slice();
    context.t = {
      turn: 'player',
      board: Object.fromEntries(model.ranks.map(slot => [slot, player.board[slot] ? originalCard(player.board[slot]) : null])),
      deck: stock.map(originalCard),
      player: { hand: hand.map(originalCard), points: score, drawn: fresh.slice(), replacedJoker: false },
    };
    const choices = model.playerActions(player);
    assert.equal(choices.some(choice => choice.type === 'play'), context.Re());
    assert.equal(choices.some(choice => choice.type === 'trade'), context.Y());
    const chosen = choices[Math.floor(setup() * choices.length)];
    context.t.selectedCardId = hand[chosen.index];
    if (chosen.type === 'trade') await context.Be(hand[chosen.index]);
    else if (chosen.type === 'play') await context.De(chosen.slot);
    else await context.ze();
    model.applyPlayer(player, chosen);
    assert.deepEqual([...player.board.slice(1)], model.ranks.map(rank => context.t.board[rank]?.id || 0));
    assert.deepEqual(player.player.hand, Array.from(context.t.player.hand, card => card.id));
    assert.deepEqual(player.player.fresh, Array.from(context.t.player.drawn));
    assert.deepEqual(player.deck, Array.from(context.t.deck, card => card.id));
    assert.equal(player.player.points, context.t.player.points);
    assert.equal(player.turn, { 'game-over': 'over', ai: 'dealer', player: 'player' }[context.t.turn]);
  }
});
