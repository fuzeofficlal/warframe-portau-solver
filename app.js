(() => {
  const $ = id => document.getElementById(id);
  const locale = createPortauLocale(document);
  const { t } = locale;
  const language = $('language');
  const model = createPortauModel();
  const solver = createPortauSolver(model);
  const learnedPolicy = typeof PORTAU_POLICY_DATA === 'object'
    ? createPortauPolicy(model, PORTAU_POLICY_DATA) : null;
  const label = solver.label;
  const storageKey = 'portau-local-round-v1';
  const languageKey = 'portau-language';
  const board = $('board');
  const hand = $('hand');
  const keys = $('keys');
  const points = $('points');
  const discarded = $('discarded');
  const deckEmpty = $('deck-empty');
  const status = $('status');
  const error = $('validation-error');
  const results = $('results');
  const trigger = $('solve');
  const slots = [];
  let round = blank();
  let worker = null;
  let current = null;
  let undo = null;
  let nextFresh = false;
  let openedFromExample = false;
  let marking = 1;
  let selectedHand = null;
  let selectedAction = null;
  let timer = null;
  let statusMessage = () => '';
  let validationMessage = '';

  function blank() {
    return { board: Array(14).fill(0), hand: [], points: 0, dealerPoints: null, discarded: '', deckEmpty: false, evidence: null, waiting: null, capture: null };
  }

  function snapshot() {
    return { ...round, board: round.board.slice(), hand: round.hand.map(card => ({ ...card })) };
  }

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function button(className, value, action) {
    const node = element('button', className, value);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify({ ...round, nextFresh, precision: $('mode').value })); } catch {}
  }

  function load() {
    try {
      locale.setLanguage(localStorage.getItem(languageKey));
      const previous = JSON.parse(localStorage.getItem(storageKey) || 'null');
      if (!previous || !Array.isArray(previous.board) || !Array.isArray(previous.hand)) return;
      round = { ...blank(), ...previous };
      nextFresh = Boolean(previous.nextFresh);
      $('mode').value = ['3600', 'tree', 'policy'].includes(previous.precision) ? previous.precision : '650';
      if (round.discarded || round.deckEmpty) $('advanced').open = true;
    } catch {}
  }

  function rankFromToken(token) {
    const word = token.toUpperCase();
    const alias = { A: 1, T: 10, J: 11, Q: 12, K: 13, X: 14, JOKER: 14, '鬼牌': 14, '王': 14 };
    const rank = alias[word] ?? Number(word);
    return Number.isInteger(rank) && rank > 0 && rank <= 14 ? rank : null;
  }

  function splitCards(value) {
    return value.trim().split(/[\s,，、;；]+/u).filter(Boolean);
  }

  function inputForSolver() {
    return {
      board: round.board.slice(), hand: round.hand.map(card => ({ ...card })),
      points: round.points, dealerPoints: round.dealerPoints, deckEmpty: round.deckEmpty,
      discarded: splitCards(round.discarded).map(rankFromToken), evidence: round.evidence,
    };
  }

  function encodedBoard() {
    return Uint8Array.from(round.board, (state, rank) => state === 2 ? model.JOKER : state ? rank : 0);
  }

  function setRound(next) {
    undo = null;
    nextFresh = false;
    selectedHand = null;
    markAs(1);
    round = next;
    points.value = round.points ?? '';
    discarded.value = round.discarded;
    deckEmpty.checked = round.deckEmpty;
    changed();
  }

  function importCapturedRound() {
    const fragment = new URLSearchParams(location.hash.slice(1));
    const raw = fragment.get('portau-round');
    if (raw === null) return;
    try { history.replaceState(null, '', location.href.split('#')[0]); } catch {}
    try {
      const data = JSON.parse(raw);
      const isRank = rank => Number.isInteger(rank) && rank >= 1 && rank <= 14;
      const isScore = score => Number.isInteger(score) && score >= 0 && score <= 100;
      if (!data || data.version !== 1 || !Array.isArray(data.board) || data.board.length !== 14
          || data.board[0] !== 0 || data.board.some(state => ![0, 1, 2].includes(state))
          || !Array.isArray(data.hand) || data.hand.some(card => !isRank(card?.rank) || typeof card?.fresh !== 'boolean')
          || !isScore(data.points) || !isScore(data.dealerPoints) || typeof data.deckEmpty !== 'boolean'
          || typeof data.freshKnown !== 'boolean' || !Array.isArray(data.discards) || data.discards.length > 56
          || !data.discards.every(isRank)) throw new Error();
      const next = {
        ...blank(), board: data.board, hand: data.hand.map(({ rank, fresh }) => ({ rank, fresh })),
        points: data.points, dealerPoints: data.dealerPoints, deckEmpty: data.deckEmpty,
        discarded: data.discards.map(label).join(' '), capture: { freshKnown: data.freshKnown },
      };
      const invalid = solver.validate({ ...next, discarded: data.discards });
      if (invalid) { showError(invalid); return; }
      setLanguage(fragment.get('portau-lang'));
      setRound(next);
    } catch {
      showError(t('这局数据没读进来，回官网牌桌重开一下试试。'));
    }
  }

  function markAs(state) {
    marking = state;
    for (const tool of $('board-tools').querySelectorAll('button')) {
      tool.setAttribute('aria-pressed', String(Number(tool.dataset.mark) === state));
    }
  }

  function stopWorker() {
    if (!worker) return;
    worker.terminate();
    worker = null;
  }

  function waitingForDealer() {
    return round.waiting && model.ranks.every(rank => round.waiting[rank] === round.board[rank]);
  }

  function missingInput(input) {
    const needs = [];
    if (!round.board.some(Boolean)) needs.push(t('点出桌上的牌'));
    if (waitingForDealer()) needs.push(t('点一下庄家这轮新出的牌'));
    if (nextFresh || (!round.deckEmpty && round.hand.length < 4)) {
      needs.push(nextFresh ? t('选上刚换到的那张牌') : t('再选 {0} 张手牌', 4 - round.hand.length));
    }
    if (round.points === null) needs.push(t('填上当前分数'));
    if (round.board.filter(Boolean).length === 13) return t('桌面全满了，这把已经结束了。');
    if (needs.length) return t('还差一步：{0}。', needs.join(t('，')));
    return input.discarded.includes(null) ? t('已知弃牌里有认不出的牌，检查下写法。') : locale.error(solver.validate(input));
  }

  function changed() {
    clearTimeout(timer);
    stopWorker();
    current = null;
    selectedAction = null;
    openedFromExample = false;
    setStatus();
    error.hidden = true;
    results.hidden = true;
    $('empty-results').hidden = false;
    $('mobile-answer').hidden = true;
    const missing = renderRound();
    trigger.disabled = Boolean(missing);
    if (!missing) timer = setTimeout(solve, 180);
    save();
  }

  function renderRound() {
    const captured = $('capture-state');
    captured.hidden = !round.capture;
    captured.textContent = round.capture
      ? [t('来自官网牌桌'), Number.isInteger(round.dealerPoints) ? t('庄家 {0} 分', round.dealerPoints) : '',
        round.capture.freshKnown ? '' : t('刚换来的牌记得手动点一下「刚换的」')].filter(Boolean).join(' · ')
      : '';
    const notice = $('round-notice');
    notice.replaceChildren();
    notice.hidden = !undo;
    if (undo) {
      const back = button('undo', t('撤回'), () => {
        const previous = undo;
        setRound(previous.round);
        nextFresh = previous.nextFresh;
        changed();
      });
      notice.append(document.createTextNode(t('已走：{0}', actionName(undo.action))), back);
    }
    const missing = missingInput(inputForSolver());
    $('missing-input').textContent = missing || t('准备开算…');
    renderBoard();
    renderHand();
    return missing;
  }

  function renderBoard() {
    const occupied = round.board.filter(Boolean).length;
    const encoded = encodedBoard();
    $('board-count').textContent = `${occupied} / 13`;
    const best = selectedAction ?? current?.results[0];
    const waiting = waitingForDealer();
    $('board-note').textContent = waiting
      ? t('轮到你了：把庄家刚出的牌点上去；如果对面没出牌，点右边按钮。') : t('空位上的数字就是出这张能拿的分。');
    $('dealer-passed').hidden = !waiting;
    $('board-footer').classList.toggle('awaiting-dealer', Boolean(waiting));
    for (const rank of model.ranks) {
      const slot = slots[rank];
      const state = round.board[rank];
      const score = !state && occupied ? model.placementScore(encoded, rank) : 0;
      slot.node.dataset.state = state;
      slot.node.dataset.gain = score;
      slot.node.classList.toggle('recommended', best?.slot === rank);
      slot.detail.textContent = state === 2 ? '✦' : state === 1 ? '◆' : score ? `+${score}` : '·';
      const stateLabel = state === 2 ? 'Joker' : state === 1 ? t('普通牌') : t('空位');
      slot.node.setAttribute('aria-label', label(rank) + t('，') + stateLabel + (score ? t('，出这里得 {0} 分', score) : ''));
    }
  }

  function renderHand() {
    const focused = document.activeElement?.dataset.handControl;
    const best = selectedAction ?? current?.results[0];
    $('hand-count').textContent = `${round.hand.length} / 4`;
    $('hand-help').textContent = nextFresh ? t('选你刚换到的那张牌，会自动标上「刚换的」。')
      : selectedHand !== null ? t('点下面的点数，把第 {0} 张换掉。', selectedHand + 1) : t('点下面选牌；录错了直接点那张牌改。');
    hand.replaceChildren();
    for (let index = 0; index < 4; index++) {
      const card = round.hand[index];
      const container = element('div', 'hand-card');
      if (!card) {
        container.classList.add('is-empty');
        const add = button('empty-hand', '＋', () => keys.querySelector('button')?.focus());
        add.setAttribute('aria-label', t('第 {0} 张手牌空位', index + 1));
        container.append(add);
        hand.append(container);
        continue;
      }
      container.classList.toggle('is-joker', card.rank === model.JOKER);
      container.classList.toggle('is-fresh', card.fresh);
      container.classList.toggle('recommended', best?.index === index);
      container.classList.toggle('editing', selectedHand === index);
      const face = element('div', 'hand-face');
      const value = button('hand-value', card.rank === model.JOKER ? '✦' : label(card.rank), () => {
        selectedHand = selectedHand === index ? null : index;
        renderHand();
      });
      value.dataset.handControl = `select-${index}`;
      value.setAttribute('aria-pressed', String(selectedHand === index));
      value.setAttribute('aria-label', t('改第 {0} 张手牌（当前 {1}）', index + 1, label(card.rank)));
      const remove = button('remove-card', '×', () => {
        round.hand.splice(index, 1);
        selectedHand = null;
        changed();
      });
      remove.dataset.handControl = `remove-${index}`;
      remove.setAttribute('aria-label', t('删掉第 {0} 张手牌 {1}', index + 1, label(card.rank)));
      face.append(value, remove);
      const fresh = button('fresh-card', card.fresh ? t('✓ 刚换的') : t('刚换的'), () => {
        card.fresh = !card.fresh;
        changed();
      });
      fresh.dataset.handControl = `fresh-${index}`;
      fresh.setAttribute('aria-label', t('标记第 {0} 张 {1} 为这回合刚换来的牌', index + 1, label(card.rank)));
      fresh.setAttribute('aria-pressed', String(card.fresh));
      container.append(face, fresh);
      hand.append(container);
    }
    if (focused) hand.querySelector(`[data-hand-control="${focused}"]`)?.focus();
  }

  function addCard(rank) {
    if (selectedHand !== null) {
      round.hand[selectedHand].rank = rank;
      selectedHand = null;
    } else {
      if (round.hand.length >= 4) {
        $('hand-help').textContent = t('已经 4 张满了，想改牌先点上面要换掉的那张。');
        return;
      }
      round.hand.push({ rank, fresh: nextFresh });
      nextFresh = false;
    }
    changed();
  }

  function adjustPoints(amount) {
    round.points = Math.max(0, Math.min(100, (round.points ?? 0) + amount));
    points.value = round.points;
    changed();
  }

  function openBulk() {
    $('bulk-board').value = model.ranks.filter(rank => round.board[rank]).map(rank =>
      `${label(rank)}${round.board[rank] === 2 ? '*' : ''}`).join(' ');
    $('bulk-hand').value = round.hand.map(card =>
      `${card.rank === model.JOKER ? 'X' : label(card.rank)}${card.fresh ? '*' : ''}`).join(' ');
    $('bulk-points').value = round.points ?? '';
    $('bulk-error').hidden = true;
    $('bulk-dialog').showModal();
    $('bulk-board').select();
  }

  function applyBulk(event) {
    event.preventDefault();
    const parse = value => splitCards(value).map(token => ({
      rank: rankFromToken(token.replace(/\*$/, '')), marked: token.endsWith('*'),
    }));
    const layout = parse($('bulk-board').value);
    const cards = parse($('bulk-hand').value);
    const message = $('bulk-error');
    if (layout.some(({ rank }) => !rank || rank === model.JOKER)
      || new Set(layout.map(card => card.rank)).size !== layout.length
      || cards.some(({ rank }) => !rank) || cards.length > 4) {
      message.hidden = false;
      message.textContent = t('格式没对上：桌面牌位不能重复，手牌最多 4 张；某个位子放了 Joker 就在点数后加 *（比如 3*）。');
      return;
    }
    const next = { ...blank(), deckEmpty: round.deckEmpty, discarded: round.discarded };
    for (const card of layout) next.board[card.rank] = card.marked ? 2 : 1;
    next.hand = cards.map(card => ({ rank: card.rank, fresh: card.marked }));
    next.points = $('bulk-points').value === '' ? null : $('bulk-points').valueAsNumber;
    $('bulk-dialog').close();
    setRound(next);
  }

  function initControls() {
    for (const rank of model.ranks) {
      const cell = button('slot', undefined, () => {
        round.board[rank] = round.board[rank] === marking ? 0 : marking;
        round.dealerPoints = null;
        changed();
      });
      const detail = element('span', 'slot-detail');
      cell.append(element('span', 'slot-rank', label(rank)), detail);
      slots[rank] = { node: cell, detail };
      board.append(cell);
    }
    for (const rank of [...model.ranks, model.JOKER]) {
      const key = button('key', rank === model.JOKER ? '✦' : label(rank), () => addCard(rank));
      key.dataset.rank = rank;
      keys.append(key);
    }
    for (const tool of $('board-tools').querySelectorAll('button')) {
      tool.addEventListener('click', () => markAs(Number(tool.dataset.mark)));
    }
    $('dealer-passed').addEventListener('click', () => {
      round.waiting = null;
      round.dealerPoints = null;
      if (round.evidence) round.evidence.passed = true;
      changed();
    });
    $('bulk').addEventListener('click', openBulk);
    $('close-bulk').addEventListener('click', () => $('bulk-dialog').close());
    $('bulk-form').addEventListener('submit', applyBulk);
    $('mobile-answer').addEventListener('click', () => $('answer-panel').scrollIntoView({ block: 'start' }));
    new IntersectionObserver(entries => {
      $('mobile-answer').classList.toggle('answer-in-view', entries[0].isIntersecting);
    }).observe($('results-heading'));
    $('score-minus').addEventListener('click', () => adjustPoints(-1));
    $('score-plus').addEventListener('click', () => adjustPoints(1));
    points.addEventListener('input', () => {
      round.points = points.value === '' ? null : points.valueAsNumber;
      changed();
    });
    discarded.addEventListener('input', () => { round.discarded = discarded.value; changed(); });
    deckEmpty.addEventListener('change', () => { round.deckEmpty = deckEmpty.checked; changed(); });
    $('mode').addEventListener('change', solve);
    language.addEventListener('change', () => setLanguage(language.value));
    $('reset').addEventListener('click', () => {
      openedFromExample = false;
      setRound(blank());
    });
    $('example').addEventListener('click', () => {
      const sample = blank();
      sample.board[3] = 1;
      sample.board[5] = 1;
      sample.board[9] = 1;
      sample.hand = [4, 7, 12, 14].map(rank => ({ rank, fresh: false }));
      sample.points = 2;
      setRound(sample);
      openedFromExample = true;
      solve();
    });
    trigger.addEventListener('click', () => solve(crypto.getRandomValues(new Uint32Array(1))[0]));
    document.addEventListener('keydown', event => {
      if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.isComposing || $('bulk-dialog').open) return;
      if (event.target.closest('input, textarea, select, [contenteditable]')) {
        if (event.key === 'Enter') solve();
        return;
      }
      if (event.key === 'Backspace' && round.hand.length) {
        event.preventDefault();
        round.hand.splice(selectedHand ?? round.hand.length - 1, 1);
        selectedHand = null;
        changed();
        return;
      }
      if (!/^[a23456789tjqkx1]$/i.test(event.key)) return;
      addCard(rankFromToken(event.key));
    });
  }

  function setStatus(message = () => '') {
    statusMessage = message;
    status.textContent = message();
  }

  function renderMethod() {
    const mode = $('mode').value;
    $('method-detail').textContent = t(mode === 'policy' ? '用离线策略模型秒出推荐。'
      : mode === 'tree' ? '往后多推演几步，按模拟胜率排。' : '按打完这局的模拟胜率排。');
  }

  function setLanguage(next) {
    locale.setLanguage(next);
    language.value = locale.language;
    if (next === 'en' || next === 'zh') {
      try { localStorage.setItem(languageKey, locale.language); } catch {}
    }
    for (const key of keys.children) {
      key.setAttribute('aria-label', t('选 {0}', label(Number(key.dataset.rank))));
    }
    renderMethod();
    renderRound();
    status.textContent = statusMessage();
    if (!error.hidden) error.textContent = locale.error(validationMessage);
    if (current?.results.length) renderResults(results.querySelector('.compare details')?.open);
  }

  function showError(message) {
    validationMessage = message;
    error.textContent = locale.error(message);
    error.hidden = false;
    trigger.disabled = false;
  }

  function solve(seed) {
    clearTimeout(timer);
    stopWorker();
    current = null;
    selectedAction = null;
    results.hidden = true;
    $('mobile-answer').hidden = true;
    error.hidden = true;
    renderBoard();
    renderHand();
    const mode = $('mode').value;
    renderMethod();
    const input = inputForSolver();
    const invalid = missingInput(input);
    if (invalid) {
      setStatus();
      $('empty-results').hidden = false;
      $('missing-input').textContent = invalid;
      trigger.disabled = true;
      return;
    }
    save();
    $('empty-results').hidden = true;
    if (mode === 'policy') {
      trigger.disabled = true;
      if (!learnedPolicy) { showError(t('这个页面没打包策略模型，请直接打开离线版 portau.html。')); return; }
      const validation = solver.validate(input);
      if (validation) { showError(validation); return; }
      current = { policy: true, results: learnedPolicy.recommend(input) };
      setStatus(() => t(openedFromExample ? '示例牌局 · 策略模型' : '策略模型（本地推理）'));
      renderResults();
      return;
    }
    const options = { samples: mode === 'tree' ? 650 : Number(mode), tree: mode === 'tree' };
    if (Number.isInteger(seed)) options.seed = seed;
    trigger.disabled = true;
    setStatus(() => t('正在算…'));
    let active;
    if (location.protocol === 'chrome-extension:') {
      active = new Worker('worker-entry.js');
    } else {
      const workerScript = `${createPortauModel.toString()}
${createPortauSolver.toString()}
self.onmessage = ${handlePortauSolve.toString()};`;
      const workerUrl = URL.createObjectURL(new Blob([workerScript], { type: 'text/javascript' }));
      active = new Worker(workerUrl);
      URL.revokeObjectURL(workerUrl);
    }
    worker = active;
    active.onmessage = ({ data }) => {
      if (worker !== active) return;
      if (data.progress !== undefined) {
        setStatus(() => data.stage === 'tree' ? t('正在往后多看几步…')
          : data.stage === 'lookahead' ? t('正在细算关键分支…') : t('正在跑模拟… {0}%', Math.round(data.progress * 100)));
        return;
      }
      stopWorker();
      trigger.disabled = false;
      if (data.result.error) {
        setStatus();
        showError(data.result.error);
        return;
      }
      current = data.result;
      setStatus(() => {
        const number = new Intl.NumberFormat(document.documentElement.lang);
        return [
          openedFromExample ? t('示例牌局') : '',
          t('跑了 {0} 局', number.format(current.samples)),
          current.tracked ? t('已承接上回合') : '',
          current.treeStats ? t('深搜 {0} 节点', number.format(current.treeStats.nodes)) : '',
        ].filter(Boolean).join(' · ');
      });
      renderBoard();
      renderHand();
      renderResults();
    };
    active.onerror = () => {
      if (worker !== active) return;
      stopWorker();
      setStatus();
      showError(t('浏览器没让后台线程跑起来，换新版 Chrome、Edge 或 Firefox 打开试试。'));
    };
    active.postMessage({ input, options });
  }

  function actionName(action) {
    if (action.type === 'pass') return t('整手重抽');
    if (action.type === 'trade') return t('换掉 {0}', label(action.rank));
    if (action.points === 1) return t('用 {0} 抢 Joker', label(action.rank));
    return action.rank === model.JOKER ? t('Joker 放 {0}', label(action.slot)) : t('出 {0}', label(action.rank));
  }

  function actionDetail(action) {
    if (action.type === 'trade') return t('花 1 分换张新牌，抽完还是你的回合。');
    if (action.type === 'pass') return t('弃掉整手重摸，这轮先让给庄家。');
    if (action.points === 1) return t('拿 1 分，把桌上的 Joker 换回手里。');
    if (round.board.filter(Boolean).length === 12) return t('拿 {0} 分，直接铺满收官结算。', action.points);
    return t('拿 {0} 分，再补摸一张。', action.points);
  }

  function percent(value) {
    if (value === 1) return '100%';
    if (value === 0) return '0%';
    const rounded = Math.max(0.1, Math.min(99.9, Math.round(value * 1000) / 10));
    return `${rounded.toFixed(1)}%`;
  }

  function record(action) {
    const before = inputForSolver();
    delete before.evidence;
    const belief = current.belief;
    undo = { round: snapshot(), nextFresh, action };
    nextFresh = false;
    selectedHand = null;
    markAs(1);
    round.evidence = null;
    round.capture = null;
    if (action.type !== 'trade') round.dealerPoints = null;
    if (action.type === 'play') {
      const card = round.hand.splice(action.index, 1)[0];
      if (action.points === 1) round.hand.push({ rank: model.JOKER, fresh: false });
      round.board[action.slot] = card.rank === model.JOKER ? 2 : 1;
      round.points += action.points;
      round.hand.forEach(entry => { entry.fresh = false; });
      round.evidence = { before, belief, action: { type: 'play', index: action.index, slot: action.slot } };
    } else {
      const toDiscard = action.type === 'trade' ? round.hand.splice(action.index, 1) : round.hand.splice(0);
      round.discarded = [round.discarded.trim(), ...toDiscard.map(card => label(card.rank))].filter(Boolean).join(' ');
      if (action.type === 'trade') {
        round.points--;
        nextFresh = true;
        round.evidence = { before, belief, action: { type: 'trade', index: action.index } };
      }
    }
    round.waiting = action.type === 'trade' ? null : round.board.slice();
    points.value = round.points;
    discarded.value = round.discarded;
    changed();
  }

  function resultRow(action, index) {
    const row = button('result-row', undefined, () => {
      const moreWasOpen = results.querySelector('.compare details')?.open;
      selectedAction = action;
      renderBoard();
      renderHand();
      renderResults(moreWasOpen);
      results.querySelector(`[data-result-index="${index}"]`)?.focus();
    });
    row.dataset.resultIndex = index;
    row.setAttribute('aria-pressed', String(action === (selectedAction ?? current.results[0])));
    const move = element('span', '', actionName(action));
    if (action.near) move.append(element('small', '', t('接近')));
    if (action.availability < 0.985) move.append(element('small', '', t('看牌堆')));
    const gain = action.type === 'trade' ? '−1' : action.type === 'pass' ? '—' : `+${action.points}`;
    row.append(move, element('span', 'gain', gain));
    if (current.policy) {
      row.setAttribute('aria-label', t('{0}，本手 {1} 分', actionName(action), gain));
    } else {
      row.append(element('span', '', percent(action.win)), element('span', '', percent(action.tie)));
      row.setAttribute('aria-label', t('{0}，胜率 {1}，平局 {2}', actionName(action), percent(action.win), percent(action.tie)));
    }
    return row;
  }

  function renderResults(moreWasOpen = false) {
    results.replaceChildren();
    const [best, ...alternatives] = current.results;
    if (!best) { showError(t('算不出能走的牌，检查下桌面和手牌有没有点错。')); return; }
    const action = selectedAction ?? best;
    const recommendation = element('div', 'recommendation');
    const description = element('div');
    description.append(element('div', 'result-label', action === best ? t('推荐这样打') : t('当前查看')),
      element('h3', '', actionName(action)), element('p', '', actionDetail(action)));
    if (!current.policy && action.type === 'play' && action.sevenReply !== null) {
      description.append(element('p', 'reply-risk', t('留意：庄家下轮拿 7 分概率 {0}', percent(action.sevenReply))));
    }
    const chance = element('div', 'predicted');
    if (current.policy) chance.append(document.createTextNode(action === best ? t('模型首选') : t('其他打法')));
    else chance.append(element('strong', '', percent(action.win)), document.createTextNode(t('预计胜率')));
    recommendation.append(description, chance, button('record', t('就走这步'), () => record(action)));
    results.append(recommendation);
    if (learnedPolicy && !current.policy) {
      const learned = learnedPolicy.rank(inputForSolver(), current.results.filter(move => move.availability >= 0.985))[0];
      if (learned && learned !== best) {
        const hint = button('depth-button', t('策略模型更看好「{0}」，点此对比', actionName(learned)), () => {
          selectedAction = learned;
          renderBoard();
          renderHand();
          renderResults(moreWasOpen);
          results.querySelector('.record')?.focus();
        });
        results.append(hint);
      } else if (learned) {
        description.append(element('p', 'reply-risk', t('策略模型也选这步。')));
      }
    }
    const notes = [];
    const immediate = current.results.reduce((highest, candidate) =>
      (candidate.points ?? 0) > (highest.points ?? 0) ? candidate : highest, best);
    if (!current.policy && action === best && (best.points ?? 0) < (immediate.points ?? 0) && !immediate.near) {
      const gain = Math.round((best.win - immediate.win) * 100);
      if (gain >= 3) notes.push(t('别贪 +{0} 分，这样打比直接「{1}」胜率高出 {2}%。', immediate.points, actionName(immediate), gain));
    }
    if (action.availability < 0.985) notes.push(t('这一手能不能走，要看牌堆还有没有牌。'));
    if (current.approximate) notes.push(t('这局面比较偏门，估算的胜率会有一定波动。'));
    if (action.stalled >= 0.015) notes.push(t('约 {0} 的对局打到牌堆抽干、双方都没牌出而僵住。', percent(action.stalled)));
    const close = alternatives.some(candidate => candidate.near);
    if (!notes.length && close) {
      notes.push(t('标「接近」的几手胜率差不多，差值在误差范围内。'));
    }
    if (notes.length) results.append(element('p', 'result-note', notes.join(locale.language === 'en' ? ' ' : '')));
    if (close && $('mode').value === '650') {
      results.append(button('depth-button', t('切高精度再比一次'), () => {
        $('mode').value = '3600';
        solve();
      }));
    }
    const compare = element('div', current.policy ? 'compare policy-compare' : 'compare');
    const heading = element('div', 'compare-head');
    heading.append(element('span', '', t('候选打法')), element('span', '', t('得分')));
    if (!current.policy) heading.append(element('span', '', t('胜率')), element('span', '', t('平局')));
    compare.append(heading, resultRow(best, 0), ...alternatives.slice(0, 3).map((entry, index) => resultRow(entry, index + 1)));
    if (alternatives.length > 3) {
      const more = element('details');
      more.open = moreWasOpen;
      more.append(element('summary', 'more-actions', t('展开其余 {0} 种打法', alternatives.length - 3)));
      for (let index = 3; index < alternatives.length; index++) more.append(resultRow(alternatives[index], index + 1));
      compare.append(more);
    }
    results.append(compare);
    results.hidden = false;
    $('mobile-answer').textContent = current.policy ? actionName(best) : `${actionName(best)} · ${percent(best.win)}`;
    $('mobile-answer').setAttribute('aria-label', current.policy ? t('看模型首选：{0}', actionName(best)) :
      t('看推荐打法：{0}，预计胜率 {1}', actionName(best), percent(best.win)));
    $('mobile-answer').hidden = false;
  }

  load();
  initControls();
  points.value = round.points ?? '';
  discarded.value = round.discarded;
  deckEmpty.checked = round.deckEmpty;
  changed();
  setLanguage();
  window.addEventListener('hashchange', importCapturedRound);
  importCapturedRound();
})();
