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

  let last = null;
  let otherTurn = false;
  let freshKnown = false;
  const freshIds = new Set();
  const discards = [];
  function reset() {
    last = null;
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
    if (!start.hidden || !end.hidden) {
      reset();
      return { status: start.hidden ? 'ended' : 'not-started' };
    }
    if (dealer.classList.contains('is-active')) otherTurn = true;
    if (root.classList.contains('is-animating') || root.querySelector('.card-flight-layer > .card')
        || root.querySelector('#player-hand > .card:is(.playing, .dragging, .is-awaiting-deal, .is-awaiting-play)')) {
      return { status: 'busy' };
    }
    if (!player.classList.contains('is-active')) return { status: 'waiting' };
    if (root.querySelector('#forfeit-overlay.is-visible')) return { status: 'forfeit' };

    const board = Array(14).fill(0);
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
    }
    const points = score('#player-score');
    const dealerPoints = score('#ai-score');
    const hand = [...handArea.querySelectorAll(':scope > .card')].map(face);
    const occupied = board.filter(Boolean).length;
    if (!occupied || points === null || dealerPoints === null || hand.some(card => !card)) return { status: 'busy' };
    if (occupied === 13) return { status: 'ended' };
    if (hand.length > 4 || new Set(hand.map(card => card.id)).size !== hand.length) return { status: 'unavailable' };

    const opening = occupied === 1 && points === 0 && dealerPoints === 0;
    if (opening && hand.length !== 4) return { status: 'busy' };
    if (opening) {
      reset();
      freshKnown = true;
    } else if (otherTurn || (last && (last.dealerPoints !== dealerPoints
         || board.some((state, rank) => last.board[rank] !== state)))) {
      freshIds.clear();
      freshKnown = true;
    } else if (last) {
      const removed = last.hand.filter(old => !hand.some(card => card.id === old.id));
      const drawn = hand.filter(card => !last.hand.some(old => old.id === card.id));
      if (removed.length && removed.length === drawn.length && last.points - points === drawn.length) {
        for (const card of drawn) freshIds.add(card.id);
        for (const card of removed) discards.push(card.rank);
      } else if (removed.length || drawn.length || last.points !== points) {
        freshKnown = false;
        freshIds.clear();
      }
    }
    for (const id of freshIds) {
      if (!hand.some(card => card.id === id)) freshIds.delete(id);
    }
    last = { board, hand, points, dealerPoints };
    otherTurn = false;
    return {
      status: 'ready',
      round: {
        version: 1, board,
        hand: hand.map(card => ({ rank: card.rank, fresh: freshIds.has(card.id) })),
        points, dealerPoints, deckEmpty: hand.length < 4, discards: discards.slice(), freshKnown,
      },
    };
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
