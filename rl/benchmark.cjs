// Compare the original search across the same opening deals as evaluate.py.
const fs = require('node:fs');
const { isMainThread, parentPort, workerData, Worker } = require('node:worker_threads');
const model = require('../model.js')();
const solver = require('../solver.js')(model);

function deckRandom(seed) {
  let state = BigInt.asUintN(64, BigInt(seed) + 0x9e3779b97f4a7c15n);
  state = BigInt.asUintN(64, (state ^ (state >> 30n)) * 0xbf58476d1ce4e5b9n);
  state = BigInt.asUintN(64, (state ^ (state >> 27n)) * 0x94d049bb133111ebn);
  state = (state ^ (state >> 31n)) || 1n;
  return () => {
    state = BigInt.asUintN(64, state ^ (state << 13n));
    state ^= state >> 7n;
    state = BigInt.asUintN(64, state ^ (state << 17n));
    return Number(state >> 11n) / 9007199254740992;
  };
}

function visible(game) {
  return {
    board: Array.from(game.board, card => !card ? 0 : model.cardRank(card) === 14 ? 2 : 1),
    hand: game.player.hand.map(card => ({ rank: model.cardRank(card), fresh: game.player.fresh.includes(card) })),
    discarded: game.player.discarded.map(model.cardRank),
    points: game.player.points,
    deckEmpty: !game.deck.length,
  };
}

function match(seed, samples, collect, lessons, policy, mode) {
  const random = deckRandom(seed);
  const explore = solver.seeded(seed ^ 513445);
  const game = model.startGame(random);
  game.player.discarded = [];
  let evidence;
  for (let round = 0; round < 100 && !game.over; round++) {
    if (model.forfeit(game)) break;
    if (game.turn === 'dealer') {
      const { move } = model.runDealer(game, random);
      if (evidence && !move) evidence.passed = true;
      continue;
    }
    const before = visible(game);
    const legal = model.playerActions(game);
    if (mode === 'policy') {
      model.applyPlayer(game, policy.rank(before, legal)[0]);
      continue;
    }
    const solution = solver.solve({ ...before, evidence }, { samples, tree: mode === 'tree' });
    const candidates = solution.results?.filter(m => legal.some(a =>
      a.type === m.type && a.index === m.index && a.slot === m.slot)) ?? [];
    let action = (policy ? policy.breakTie(before, candidates) : candidates[0]) ?? legal[0];
    if (collect && candidates.length > 1) {
      const labels = candidates.map(move => ({
        move: move.type === 'pass' ? 40 : move.type === 'trade' ? 25 + move.rank
          : move.rank === 14 ? 12 + move.slot : move.slot - 1,
        win: move.win, tie: move.tie, points: move.points,
      }));
      lessons.push({ ...before, targets: labels });
      const promising = candidates.slice(1, 5).filter(move => action.win - move.win < 0.16);
      if (promising.length && explore() < 0.29) action = promising[Math.floor(explore() * promising.length)];
    }
    evidence = action.type === 'pass' ? undefined : {
      before, belief: solution.belief,
      action: { type: action.type, index: action.index, slot: action.slot },
    };
    model.applyPlayer(game, action);
  }
  return { seed, win: model.result(game), margin: game.player.points - game.dealer.points };
}

if (!isMainThread) {
  const { begin, end, samples, origin, collect, policyPath, mode } = workerData;
  const policy = policyPath ? require('../policy.js')(model, JSON.parse(fs.readFileSync(policyPath, 'utf8'))) : null;
  const results = [];
  const lessons = [];
  for (let i = begin; i < end; i++) results.push(match(origin + i * 2659, samples, collect, lessons, policy, mode));
  parentPort.postMessage({ results, lessons });
} else {
  const [output, n = '384', ns = '650', nw = '2', src = '2396111', mode, artifact] = process.argv.slice(2);
  const collect = mode === 'dataset';
  const rows = Number(n), samples = Number(ns), workers = Number(nw), origin = Number(src);
  const jobs = [];
  for (let i = 0; i < workers; i++) {
    jobs.push(new Promise((resolve, reject) => {
      const worker = new Worker(__filename, { workerData: {
        begin: Math.floor(rows * i / workers), end: Math.floor(rows * (i + 1) / workers), samples, origin, collect,
        mode, policyPath: ['ensemble', 'policy'].includes(mode) ? artifact : null,
      } });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => { if (code !== 0) reject(Error(`Worker exit ${code}`)); });
    }));
  }
  Promise.all(jobs).then(shards => {
    const table = shards.flatMap(shard => shard.results);
    if (collect) {
      const lessons = shards.flatMap(shard => shard.lessons);
      fs.writeFileSync(output, lessons.map(lesson => JSON.stringify(lesson)).join('\n') + '\n');
      process.stdout.write(JSON.stringify({ games: table.length, lessons: lessons.length }));
    } else {
      fs.writeFileSync(output, JSON.stringify({ samples, rng: 'splitmix64', results: table }));
      process.stdout.write(JSON.stringify({ games: table.length, wins: table.filter(row => row.win === 1).length }));
    }
  }).catch(error => { console.error(error); process.exitCode = 1; });
}
