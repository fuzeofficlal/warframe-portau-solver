function createPortauModel() {
  const ranks = Array.from({ length: 13 }, (_, index) => index + 1);
  const JOKER = 14;
  const cardRank = card => (card - 1) % 14 + 1;
  const cardFor = (rank, suit = 0) => suit * 14 + rank;
  const newDeck = () => Array.from({ length: 56 }, (_, index) => index + 1);

  function shuffle(cards, random) {
    for (let index = cards.length - 1; index > 0; index--) {
      const other = Math.floor(random() * (index + 1));
      [cards[index], cards[other]] = [cards[other], cards[index]];
    }
    return cards;
  }

  function placementScore(board, rank) {
    let left = rank - 1;
    while (left > 0 && !board[left]) left--;
    let right = rank + 1;
    while (right <= 13 && !board[right]) right++;
    if (left === 0 || right > 13) return 2;
    return rank - left === right - rank ? 7 : 4;
  }

  function possibleScores(board) {
    const scores = new Uint8Array(14);
    for (const rank of ranks) {
      scores[rank] = board[rank]
        ? (cardRank(board[rank]) === JOKER ? 1 : 0)
        : placementScore(board, rank);
    }
    return scores;
  }

  function expectedReply(scores, counts, total) {
    let seven = 0;
    let four = 0;
    let two = 0;
    let one = 0;
    let joker = 0;
    for (const rank of ranks) {
      const points = scores[rank];
      if (points === 7) seven += counts[rank];
      if (points === 4) four += counts[rank];
      if (points === 2) two += counts[rank];
      if (points === 1) one += counts[rank];
      if (points > joker) joker = points;
    }
    if (joker === 7) seven += counts[JOKER];
    if (joker === 4) four += counts[JOKER];
    if (joker === 2) two += counts[JOKER];
    const miss = good => {
      let probability = 1;
      for (let draw = 0; draw < 4 && draw < total; draw++) {
        const remaining = total - draw;
        probability *= Math.max(0, remaining - good) / remaining;
      }
      return probability;
    };
    return 3 * (1 - miss(seven)) + 2 * (1 - miss(seven + four))
      + (1 - miss(seven + four + two)) + (1 - miss(seven + four + two + one));
  }

  function placements(board, hand, scores = possibleScores(board)) {
    const moves = [];
    for (let index = 0; index < hand.length; index++) {
      const rank = cardRank(hand[index]);
      if (rank === JOKER) {
        for (const slot of ranks) {
          if (!board[slot]) moves.push({ type: 'play', index, slot, points: scores[slot] });
        }
      } else if (scores[rank]) {
        moves.push({ type: 'play', index, slot: rank, points: scores[rank] });
      }
    }
    return moves;
  }

  function swapOptions(player) {
    const moves = [];
    if (!player.points) return moves;
    for (let index = 0; index < player.hand.length; index++) {
      if (!player.fresh.includes(player.hand[index])) moves.push({ type: 'trade', index });
    }
    return moves;
  }

  function playerActions(game) {
    if (game.turn !== 'player' || game.over) return [];
    const moves = placements(game.board, game.player.hand);
    if (game.deck.length) moves.push(...swapOptions(game.player));
    return moves.length ? moves : [{ type: 'pass' }];
  }

  function draw(deck, hand) {
    if (deck.length) hand.push(deck.pop());
  }

  function trade(game, actor, index) {
    actor.hand.splice(index, 1);
    actor.points--;
    draw(game.deck, actor.hand);
    actor.fresh.push(actor.hand.at(-1));
  }

  function pass(game, actor) {
    actor.hand.length = 0;
    for (let count = 0; count < 4; count++) draw(game.deck, actor.hand);
  }

  function play(game, actor, move) {
    const incoming = actor.hand.splice(move.index, 1)[0];
    const occupied = game.board[move.slot];
    actor.points += occupied ? 1 : placementScore(game.board, move.slot);
    game.board[move.slot] = incoming;
    if (occupied) {
      actor.hand.push(occupied);
    } else {
      game.empty--;
      draw(game.deck, actor.hand);
    }
  }

  function finishTurn(game, actor, next) {
    actor.fresh.length = 0;
    game.over = game.empty === 0;
    game.turn = game.over ? 'over' : next;
  }

  function applyPlayer(game, move) {
    if (move.type === 'trade') {
      game.player.discarded?.push(game.player.hand[move.index]);
      trade(game, game.player, move.index);
      return;
    }
    if (move.type === 'pass') {
      game.player.discarded?.push(...game.player.hand);
      pass(game, game.player);
    } else play(game, game.player, move);
    finishTurn(game, game.player, 'dealer');
  }

  function bestDealerPlay(moves) {
    let best;
    for (const move of moves) {
      if (!best || move.points > best.points) best = move;
    }
    return best;
  }

  function dealerDiscard(board, dealer, scores) {
    let worst = -1;
    let value = Infinity;
    for (let index = 0; index < dealer.hand.length; index++) {
      const card = dealer.hand[index];
      if (dealer.fresh.includes(card)) continue;
      const rank = cardRank(card);
      const score = rank === JOKER ? (ranks.some(slot => !board[slot]) ? 10 : 0) : scores[rank];
      if (!score) return index;
      if (score < value) {
        worst = index;
        value = score;
      }
    }
    return worst;
  }

  function runDealer(game, random) {
    const dealer = game.dealer;
    const scores = possibleScores(game.board);
    let move = bestDealerPlay(placements(game.board, dealer.hand, scores));
    const points = move?.points ?? 0;
    const wantsTrade = points === 0 || (points === 2 && random() < 0.3)
      || (points === 1 && random() < 0.6);
    let traded = false;
    if (wantsTrade && dealer.points && game.deck.length && dealer.hand.length) {
      const index = dealerDiscard(game.board, dealer, scores);
      if (index >= 0) {
        trade(game, dealer, index);
        traded = true;
        move = bestDealerPlay(placements(game.board, dealer.hand, scores));
      }
    }
    if (move) play(game, dealer, move);
    else pass(game, dealer);
    finishTurn(game, dealer, 'player');
    return { move, traded };
  }

  function startGame(random = Math.random) {
    const deck = shuffle(newDeck(), random);
    const board = new Uint8Array(14);
    const opening = ranks[Math.floor(random() * 13)];
    const index = deck.findIndex(card => cardRank(card) === opening);
    board[opening] = deck.splice(index, 1)[0];
    const player = { hand: [], points: 0, fresh: [] };
    const dealer = { hand: [], points: 0, fresh: [] };
    for (let count = 0; count < 4; count++) {
      draw(deck, player.hand);
      draw(deck, dealer.hand);
    }
    return { board, deck, player, dealer, empty: 12, turn: 'player', over: false };
  }

  function result(game) {
    if (!game.over) return null;
    if (game.forfeited) return -1;
    return Math.sign(game.player.points - game.dealer.points);
  }

  function offersForfeit(game) {
    return game.turn === 'player' && game.player.points + 7 * game.empty < game.dealer.points;
  }

  function forfeit(game) {
    if (!offersForfeit(game)) return false;
    game.forfeited = true;
    game.over = true;
    game.turn = 'over';
    return true;
  }

  return {
    ranks, JOKER, cardRank, cardFor, newDeck, shuffle, placementScore,
    possibleScores, expectedReply, placements, swapOptions, playerActions, applyPlayer,
    runDealer, startGame, result, offersForfeit, forfeit,
  };
}

if (typeof module === 'object' && module.exports) module.exports = createPortauModel;
