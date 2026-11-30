const lines = require('node:readline').createInterface({ input: process.stdin });
const solver = require('../solver.js')(require('../model.js')());
lines.on('line', line => {
  try {
    const { position, samples, seed } = JSON.parse(line);
    const result = solver.samplePublicWorlds(position, samples, seed);
    if (!result.worlds) {
      process.stdout.write(JSON.stringify(result) + '\n');
      return;
    }
    const worlds = result.worlds.map(game => [
      [...game.board], game.deck, game.player.hand, game.dealer.hand, game.player.points,
      game.dealer.points, game.player.hand.map(card => Number(game.player.fresh.includes(card))),
      game.empty,
    ]);
    process.stdout.write(JSON.stringify({ worlds, belief: result.belief }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }) + '\n');
  }
});
