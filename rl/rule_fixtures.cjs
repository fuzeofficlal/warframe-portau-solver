const model = require('../model.js')();
const solver = require('../solver.js')(model);

function xorshift(seed) {
  let state = BigInt(seed);
  return () => {
    state = BigInt.asUintN(64, state ^ (state << 13n));
    state ^= state >> 7n;
    state = BigInt.asUintN(64, state ^ (state << 17n));
    return Number(state >> 11n) / 9007199254740992;
  };
}

function snapshot(g) {
  return {
    board: [...g.board],
    hands: [g.player.hand.slice(), g.dealer.hand.slice()],
    scores: [g.player.points, g.dealer.points],
    stock: g.deck.length,
    fresh: g.player.hand.map(card => Number(g.player.fresh.includes(card))),
    result: model.result(g),
  };
}

function actionIndex(g, move) {
  if (move.type === 'pass') return 40;
  const rank = model.cardRank(g.player.hand[move.index]);
  return move.type === 'trade' ? 25 + rank : rank === 14 ? 12 + move.slot : move.slot - 1;
}

const games = [];
for (let n = 0; n < 160; n++) {
  const seed = 630671 + 271 * n;
  const random = xorshift(seed);
  const choice = solver.seeded(seed ^ 45625);
  const g = model.startGame(random);
  const initial = snapshot(g);
  const steps = [];
  let emptyPasses = 0;
  for (let i = 0; i < 104 && !g.over && emptyPasses < 2; i++) {
    const actions = model.playerActions(g);
    const selected = actions[Math.floor(choice() * actions.length)];
    const action = actionIndex(g, selected);
    const legal = [...new Set(actions.map(move => actionIndex(g, move)))].sort((a, b) => a - b);
    const move = actions.find(candidate => actionIndex(g, candidate) === action);
    const noStock = g.deck.length === 0;
    model.applyPlayer(g, move);
    emptyPasses = move.type === 'pass' && noStock ? emptyPasses + 1 : 0;
    if (g.turn === 'dealer' && emptyPasses < 2) {
      const stockEmpty = g.deck.length === 0;
      const dealer = model.runDealer(g, random);
      emptyPasses = !dealer.move && stockEmpty ? emptyPasses + 1 : 0;
    }
    if (!g.over) model.forfeit(g);
    const next = snapshot(g);
    if (emptyPasses === 2 && next.result === null) next.result = 0;
    steps.push({ action, legal, next });
  }
  games.push({ seed, initial, steps });
}
process.stdout.write(JSON.stringify(games));
