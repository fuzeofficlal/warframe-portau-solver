function observePortauTurn(model, before, now) {
  const oldBoard = Uint8Array.from(before.board, (state, slot) => state === 2 ? model.JOKER : state ? slot : 0);
  const plays = model.placements(oldBoard, before.hand.map(card => card.rank));
  const pointsEarned = now.points - before.points;
  const candidates = [];

  function compareReply(action, expected, playerDraw) {
    const changed = model.ranks.filter(slot => expected[slot] !== now.board[slot]);
    if (changed.length > 1) return;
    const slot = changed[0];
    if (slot && (!now.board[slot] || expected[slot] === 1 || (expected[slot] === 2 && now.board[slot] !== 1))) return;
    const replyBoard = Uint8Array.from(expected, (state, rank) => state === 2 ? model.JOKER : state ? rank : 0);
    const replyPoints = !slot ? 0 : expected[slot] === 2 ? 1 : model.placementScore(replyBoard, slot);
    const dealerTrade = replyPoints - (now.dealerPoints - before.dealerPoints);
    if (dealerTrade !== 0 && dealerTrade !== 1) return;
    const dealerDraw = !slot ? now.dealerHandSize : expected[slot] ? 0
      : 1 + now.dealerHandSize - before.dealerHandSize;
    const dealt = Number.isInteger(before.dealerHandSize) && Number.isInteger(now.dealerHandSize)
      && dealerDraw >= 0 && dealerDraw <= (slot ? 1 : 4) ? playerDraw + dealerTrade + dealerDraw : null;
    candidates.push({ action, dealerPassed: !slot, dealt });
  }

  for (const move of plays) {
    if (move.points !== pointsEarned) continue;
    const card = before.hand[move.index];
    if (now.hand.some(held => held.id === card.id)) continue;
    if (!before.hand.every((held, index) => index === move.index || now.hand.some(next => held.id === next.id))) continue;
    const slot = move.slot;
    const stayed = now.boardIds[slot] === card.id;
    // A dealer may immediately reclaim a Joker which we placed on an open slot.
    if (!stayed && (card.rank !== model.JOKER || now.board[slot] !== 1)) continue;
    const expected = before.board.slice();
    expected[slot] = card.rank === model.JOKER ? 2 : 1;
    const drawn = now.hand.length - before.hand.length + (before.board[slot] ? 0 : 1);
    if (drawn < 0 || drawn > (before.board[slot] ? 0 : 1)) continue;
    compareReply({ type: 'play', index: move.index, slot }, expected, drawn);
  }

  if (!plays.length && before.canPass && pointsEarned === 0
      && !before.hand.some(old => now.hand.some(card => card.id === old.id))) {
    compareReply({ type: 'pass' }, before.board, now.hand.length);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function capturePortau(onUpdate) {
  // The collector runs inside the extension's isolated world.
  if (location.protocol !== 'https:' || !['www.warframe.com', 'warframe.com'].includes(location.hostname)
      || !/^(?:\/[a-z]{2}(?:-[a-z0-9]{2,8})?)?\/tau\/fornax\/?$/i.test(location.pathname)) {
    return { status: 'wrong-page' };
  }
  const root = document.querySelector('#portau-minigame');
  if (!root) return { status: 'unavailable' };
  const previousCapture = globalThis.__portauVisibleCapture;
  if (previousCapture?.root === root) {
    if (onUpdate) previousCapture.subscribe(onUpdate);
    return previousCapture.read();
  }
  previousCapture?.observer.disconnect();

  const score = id => {
    const value = root.querySelector(id)?.textContent.match(/\d+/)?.[0];
    return value === undefined ? null : Number(value);
  };
  const face = card => {
    if (!card || card.matches('[hidden], .is-awaiting-deal, .is-awaiting-play')) return null;
    const image = card.querySelector('.card__face--front .card__image');
    const id = card.dataset.cardId;
    if (!image || !id) return null;
    const rank = card.hasAttribute('data-rank') ? Number(card.dataset.rank) :
      /\bjoker\b/i.test(image.alt) || /-joker\.(?:png|webp)(?:[?#]|$)/i.test(image.getAttribute('src') ?? '') ? 14 : 0;
    return Number.isInteger(rank) && rank >= 1 && rank <= 14 ? { id, rank } : null;
  };

  const model = createPortauModel();
  let last = null;
  let stockCount = null;
  let evidence = null;
  let outcome = null;
  let otherTurn = false;
  let freshKnown = false;
  const freshIds = new Set();
  const discards = [];
  function reset() {
    last = null;
    stockCount = null;
    evidence = null;
    otherTurn = false;
    freshKnown = false;
    freshIds.clear();
    discards.length = 0;
  }

  function read() {
    const start = root.querySelector('#start-screen');
    const end = root.querySelector('#end-screen');
    const player = root.querySelector('.player-profile--player');
    const dealer = root.querySelector('.player-profile--ai');
    const handArea = root.querySelector('#player-hand');
    const slots = [...root.querySelectorAll('#game-board > .board-slot')];
    if (!start || !end || !player || !dealer || !handArea || slots.length !== 13) return { status: 'unavailable' };
    if (!end.hidden) {
      if (last) {
        const ours = score('#player-score');
        const theirs = score('#ai-score');
        if (ours !== null && theirs !== null) outcome = Math.sign(ours - theirs);
      }
      reset();
      return { status: 'ended', outcome };
    }
    if (!start.hidden) {
      reset();
      outcome = null;
      return { status: 'not-started' };
    }
    if (dealer.classList.contains('is-active')) otherTurn = true;
    if (root.classList.contains('is-animating') || root.querySelector('.card-flight-layer > .card')
        || root.querySelector('#player-hand > .card:is(.playing, .dragging, .is-awaiting-deal, .is-awaiting-play)')) {
      return { status: 'busy' };
    }
    if (!player.classList.contains('is-active')) return { status: 'waiting' };
    if (root.querySelector('#forfeit-overlay.is-visible')) return { status: 'forfeit' };

    const board = Array(14).fill(0);
    const boardIds = Array(14).fill(null);
    const seen = new Set();
    for (const slot of slots) {
      const rank = Number(slot.dataset.rank);
      if (!Number.isInteger(rank) || rank < 1 || rank > 13 || seen.has(rank)) return { status: 'unavailable' };
      seen.add(rank);
      const card = slot.querySelector(':scope > .card');
      if (slot.classList.contains('occupied') !== Boolean(card)) return { status: 'busy' };
      if (!card) continue;
      const value = face(card);
      if (!value || (value.rank !== rank && value.rank !== 14)) return { status: 'unavailable' };
      board[rank] = value.rank === 14 ? 2 : 1;
      boardIds[rank] = value.id;
    }
    const points = score('#player-score');
    const dealerPoints = score('#ai-score');
    const hand = [...handArea.querySelectorAll(':scope > .card')].map(face);
    // Count the face-down backs. Their card identities and ranks are deliberately unread.
    const dealerHandSize = root.querySelector('#ai-hand')?.querySelectorAll(':scope > .card').length ?? null;
    const tradeButton = root.querySelector('#discard-draw-button');
    const passButton = root.querySelector('#pass-turn');
    const canPass = passButton ? !passButton.classList.contains('is-disabled') : null;
    const swapEnabled = tradeButton ? !tradeButton.classList.contains('is-disabled') : null;
    const occupied = board.filter(Boolean).length;
    if (!occupied || points === null || dealerPoints === null || hand.some(card => !card)) return { status: 'busy' };
    if (occupied === 13) return { status: 'ended' };
    if (hand.length > 4 || new Set(hand.map(card => card.id)).size !== hand.length) return { status: 'unavailable' };

    outcome = null;
    const opening = occupied === 1 && points === 0 && dealerPoints === 0;
    if (opening && hand.length !== 4) return { status: 'busy' };
    const sameVisible = last && !otherTurn && last.points === points && last.dealerPoints === dealerPoints
      && last.dealerHandSize === dealerHandSize && boardIds.every((id, slot) => last.boardIds[slot] === id)
      && hand.length === last.hand.length && hand.every((card, index) => card.id === last.hand[index].id);
    const now = { board, boardIds, hand, points, dealerPoints, dealerHandSize, canPass };
    let action = null;
    let dealerPassed = false;
    if (opening) {
      reset();
      freshKnown = true;
      stockCount = 47;
    } else if (otherTurn || (last && (last.dealerPoints !== dealerPoints
         || boardIds.some((id, rank) => last.boardIds[rank] !== id)))) {
      const transition = last && observePortauTurn(model, last, now);
      stockCount = stockCount !== null && Number.isInteger(transition?.dealt) && transition.dealt <= stockCount
        ? stockCount - transition.dealt : null;
      if (transition?.action.type === 'pass') discards.push(...last.hand.map(card => card.rank));
      if (transition?.action.type === 'play') {
        action = transition.action;
        dealerPassed = transition.dealerPassed;
      }
      freshIds.clear();
      freshKnown = true;
    } else if (last) {
      const removed = last.hand.filter(old => !hand.some(card => card.id === old.id));
      const drawn = hand.filter(card => !last.hand.some(old => old.id === card.id));
      if (removed.length === 1 && drawn.length === 1 && last.points - points === 1) {
        freshIds.add(drawn[0].id);
        discards.push(removed[0].rank);
        stockCount = stockCount > 0 ? stockCount - 1 : null;
        action = { type: 'trade', index: last.hand.findIndex(card => card.id === removed[0].id) };
      } else if (removed.length || drawn.length || last.points !== points) {
        stockCount = null;
        freshKnown = false;
        freshIds.clear();
      }
    }
    for (const id of freshIds) {
      if (!hand.some(card => card.id === id)) freshIds.delete(id);
    }
    const selected = handArea.querySelector?.(':scope > .card.selected');
    if (selected && swapEnabled === false && sameVisible && last?.round.canTrade === true) {
      freshIds.add(selected.dataset.cardId);
    }
    const canTrade = swapEnabled === false && selected && points > 0
      ? (sameVisible ? last?.round.canTrade ?? null : null) : swapEnabled;
    const couldSwapWithStock = points > 0 && freshKnown && hand.some(card => !freshIds.has(card.id));
    if (hand.length < 4 || (dealerHandSize !== null && dealerHandSize < 4 && !opening)
        || (couldSwapWithStock && (canPass || canTrade === false))) {
      if (canTrade !== true) stockCount = 0;
    } else if (stockCount === 0 && canTrade === true) {
      stockCount = null;
    }
    if (action && last?.round) {
      const { evidence: ignored, discards: oldDiscards, ...before } = last.round;
      evidence = { before: { ...before, discarded: oldDiscards }, action, passed: dealerPassed };
    } else if (!sameVisible) {
      evidence = null;
    }
    const round = {
      version: 1, board, hand: hand.map(card => ({ rank: card.rank, fresh: freshIds.has(card.id) })),
      points, dealerPoints, deckEmpty: stockCount === 0, discards: discards.slice(), freshKnown,
      stockCount, dealerHandSize, canTrade, canPass, evidence,
    };
    last = { ...now, round };
    otherTurn = false;
    return { status: 'ready', round };
  }

  let subscriber = onUpdate;
  const observer = new MutationObserver(() => {
    const snapshot = read();
    if (subscriber) subscriber(snapshot);
  });
  observer.observe(root, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: ['class', 'hidden', 'data-rank', 'data-card-id'],
  });
  globalThis.__portauVisibleCapture = {
    root, observer, read,
    subscribe(listener) { subscriber = listener; },
  };
  return read();
}
