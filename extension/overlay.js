(() => {
  const existing = globalThis.__portauFloatingPanel;
  if (existing?.host.isConnected) {
    existing.show();
    return;
  }
  existing?.close();

  document.querySelector('portau-live-assistant[data-portau-assistant]')?.remove();
  const host = document.createElement('portau-live-assistant');
  host.dataset.portauAssistant = 'true';
  const shadow = host.attachShadow({ mode: 'open' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host {
      all: initial;
      box-sizing: border-box;
      position: fixed;
      top: 72px;
      right: 16px;
      z-index: 2147483647;
      width: min(310px, calc(100vw - 24px));
      color: #f7eff8;
      font: 14px/1.45 system-ui, sans-serif;
    }
    *, *::before, *::after { box-sizing: inherit; }
    [hidden] { display: none !important; }
    .panel {
      color-scheme: dark;
      overflow: auto;
      max-height: calc(100dvh - 24px);
      background: #1c1623;
      border: 1px solid #584465;
      border-radius: 11px;
      box-shadow: 0 12px 34px #0d091c80;
    }
    .bar { display: flex; align-items: center; gap: 6px; padding: 8px 10px 8px 13px; cursor: grab; touch-action: none; }
    .bar.dragging { cursor: grabbing; user-select: none; }
    .title { flex: 1; font-size: 14px; letter-spacing: .02em; }
    button, select {
      font: inherit; color: #eadbec; background: #2e2338;
      border: 1px solid #564264; border-radius: 6px;
    }
    button { cursor: pointer; padding: 3px 7px; }
    button:disabled { cursor: default; opacity: .46; }
    button:focus-visible, select:focus-visible { outline: 2px solid #f4c970; outline-offset: 1px; }
    select { max-width: 116px; padding: 3px 5px; }
    main { padding: 10px 13px 12px; border-top: 1px solid #3e304a; }
    .summary { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; }
    .scores, .status, .note, .record { margin: 0; font-size: 12px; color: #cebdd7; }
    .scores { margin-right: auto; }
    .record { margin-top: 7px; }
    .note { margin-top: 7px; color: #f7d38b; }
    .moves { margin: 7px 0 0; }
    .first { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 8px 9px; background: #33253c; border-radius: 7px; }
    .first strong { color: #ffe09c; font-size: 16px; }
    .first span { text-align: right; font-size: 12px; color: #f7ddb8; }
    .alternatives { list-style: none; margin: 4px 0 0; padding: 0; }
    .alternatives li { display: flex; justify-content: space-between; gap: 4px; padding: 4px 3px; color: #e1d2ea; font-size: 12px; }
    .detail { display: block; margin-left: auto; margin-top: 8px; font-size: 12px; }
    @media (max-width: 520px) { :host { top: auto; bottom: 12px; right: 12px; } }
  `);
  shadow.adoptedStyleSheets = [sheet];
  shadow.innerHTML = `
    <section class="panel" aria-label="波陶算牌浮窗" data-i18n-label>
      <header class="bar">
        <strong class="title" data-i18n>波陶算牌</strong>
        <button type="button" class="minimize" aria-expanded="true" aria-controls="portau-live-body" data-i18n>收起</button>
        <button type="button" class="close" data-i18n>关闭</button>
      </header>
      <main id="portau-live-body">
        <div class="summary">
          <p class="scores" hidden></p>
          <select class="mode" aria-label="计算模式" data-i18n-label>
            <option value="fast" data-i18n>快速</option>
            <option value="tree" data-i18n>树搜索</option>
            <option value="policy" data-i18n>策略模型</option>
          </select>
          <select class="language" aria-label="Language / 语言">
            <option value="zh" lang="zh-CN">中文</option>
            <option value="en" lang="en">English</option>
          </select>
        </div>
        <p class="status" role="status" aria-live="polite"></p>
        <div class="moves" hidden>
          <div class="first"><strong></strong><span></span></div>
          <ul class="alternatives"></ul>
        </div>
        <p class="note" hidden></p>
        <p class="record" hidden></p>
        <button type="button" class="detail" disabled data-i18n>打开完整版</button>
      </main>
    </section>
  `;

  const locale = createPortauLocale(shadow);
  const { t } = locale;
  const mode = shadow.querySelector('.mode');
  const language = shadow.querySelector('.language');
  language.value = locale.language;
  const main = shadow.querySelector('main');
  const status = shadow.querySelector('.status');
  const scores = shadow.querySelector('.scores');
  const note = shadow.querySelector('.note');
  const record = shadow.querySelector('.record');
  const completed = [0, 0, 0];
  const moves = shadow.querySelector('.moves');
  const alternatives = shadow.querySelector('.alternatives');
  const best = shadow.querySelector('.first strong');
  const chance = shadow.querySelector('.first span');
  const details = shadow.querySelector('.detail');
  const minimize = shadow.querySelector('.minimize');
  const bar = shadow.querySelector('.bar');
  const messages = {
    'not-started': '点一下页面里的 Play Now 开局，发完牌自动出建议。',
    busy: '发牌出牌中，稍等…',
    waiting: '庄家在出牌，轮到你自动算。',
    ended: '这把结束了，开下一局会自动接着算。',
    forfeit: '这把分差追不上了，开下把吧。',
    'wrong-page': '要在 Warframe 官网波陶牌桌页才能用。',
    unavailable: '没找到牌桌，先等页面加载完。',
  };

  let snapshot = null;
  let lastKey = '';
  let revision = 0;
  let timer = null;
  let inFlight = false;
  let closed = false;
  let drag = null;

  function label(rank) {
    return { 1: 'A', 11: 'J', 12: 'Q', 13: 'K', 14: 'Joker' }[rank] ?? String(rank);
  }

  function moveName(move) {
    if (move.type === 'pass') return t('整手重抽');
    if (move.type === 'trade') return t('换掉 {0}', label(move.rank));
    if (move.points === 1) return t('用 {0} 抢 Joker', label(move.rank));
    return move.rank === 14 ? t('Joker 放 {0}', label(move.slot)) : t('出 {0}', label(move.rank));
  }

  function moveValue(move) {
    if (typeof move.win === 'number') return (move.win * 100).toFixed(1) + '%';
    if (move.type === 'trade') return t('−1 分');
    if (move.type === 'pass') return '';
    return t('+{0} 分', move.points);
  }

  function showMoves(result) {
    const [primary, ...rest] = result?.moves ?? [];
    if (!primary) {
      status.textContent = locale.error(result?.error) ?? t('没读到能走的牌。');
      return;
    }
    status.textContent = mode.value === 'policy' ? t('策略模型首选') : t('推荐打法 · 此局模拟胜率');
    best.textContent = moveName(primary);
    chance.textContent = moveValue(primary);
    alternatives.replaceChildren(...rest.map(move => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      const value = document.createElement('span');
      name.textContent = moveName(move);
      value.textContent = moveValue(move);
      row.append(name, value);
      return row;
    }));
    moves.hidden = false;
    keepOnScreen();
  }

  function queueAnalysis() {
    clearTimeout(timer);
    if (closed || inFlight || snapshot?.status !== 'ready') return;
    const requested = revision;
    timer = setTimeout(async () => {
      if (requested !== revision || closed) return;
      inFlight = true;
      try {
        const result = await chrome.runtime.sendMessage({
          type: 'portau-analyze', round: snapshot.round, mode: mode.value,
        });
        if (requested === revision) showMoves(result);
      } catch {
        if (requested === revision) status.textContent = t('和扩展断开了，重新点一下图标就行。');
      } finally {
        inFlight = false;
        if (requested !== revision) queueAnalysis();
      }
    }, 85);
  }

  function refresh() {
    revision++;
    const round = snapshot?.status === 'ready' ? snapshot.round : null;
    moves.hidden = true;
    scores.hidden = !round;
    details.disabled = !round;
    note.hidden = !round || round.freshKnown;
    note.textContent = note.hidden ? '' : t('中途开的浮窗，如果刚换过牌，点下面进完整版手动标一下。');
    if (round) {
      scores.textContent = t('你 {0} 分 · 庄家 {1} 分', round.points, round.dealerPoints);
      status.textContent = t('正在算这手…');
    } else {
      scores.textContent = '';
      status.textContent = t(messages[snapshot?.status] ?? messages.unavailable);
    }
    keepOnScreen();
    queueAnalysis();
  }

  function renderRecord() {
    const [losses, ties, wins] = completed;
    const total = wins + losses + ties;
    record.hidden = total === 0;
    if (total) {
      record.textContent = t('本页 {0} 局 · {1} 胜 {2} 负 {3} 平（{4}% 胜率）',
        total, wins, losses, ties, (wins * 100 / total).toFixed(0));
    }
  }

  function update(next) {
    const key = JSON.stringify(next);
    if (key === lastKey) return;
    lastKey = key;
    if (next.status === 'ended' && [-1, 0, 1].includes(next.outcome)
        && (snapshot?.status !== 'ended' || ![-1, 0, 1].includes(snapshot.outcome))) {
      completed[next.outcome + 1]++;
      renderRecord();
    }
    snapshot = next;
    refresh();
  }

  function fold(collapsed) {
    main.hidden = collapsed;
    minimize.textContent = collapsed ? t('展开') : t('收起');
    minimize.setAttribute('aria-expanded', String(!collapsed));
  }

  function place(left, top) {
    host.style.right = 'auto';
    host.style.bottom = 'auto';
    host.style.left = Math.max(8, Math.min(left, innerWidth - host.offsetWidth - 8)) + 'px';
    host.style.top = Math.max(8, Math.min(top, innerHeight - host.offsetHeight - 8)) + 'px';
  }

  function keepOnScreen() {
    if (host.style.left) place(host.offsetLeft, host.offsetTop);
  }

  const controller = {
    host,
    show() {
      fold(false);
      keepOnScreen();
      update(capturePortau(update));
    },
    close() {
      closed = true;
      revision++;
      clearTimeout(timer);
      globalThis.__portauVisibleCapture?.observer.disconnect();
      delete globalThis.__portauVisibleCapture;
      window.removeEventListener('resize', keepOnScreen);
      host.remove();
      delete globalThis.__portauFloatingPanel;
    },
  };
  globalThis.__portauFloatingPanel = controller;

  bar.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    const box = host.getBoundingClientRect();
    drag = { id: event.pointerId, left: event.clientX - box.left, top: event.clientY - box.top };
    bar.setPointerCapture(event.pointerId);
    bar.classList.add('dragging');
    event.preventDefault();
  });
  bar.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) place(event.clientX - drag.left, event.clientY - drag.top);
  });
  bar.addEventListener('lostpointercapture', () => { drag = null; bar.classList.remove('dragging'); });
  window.addEventListener('resize', keepOnScreen);
  minimize.addEventListener('click', () => { fold(!main.hidden); keepOnScreen(); });
  shadow.querySelector('.close').addEventListener('click', controller.close);
  mode.addEventListener('change', refresh);
  language.addEventListener('change', () => {
    locale.setLanguage(language.value);
    fold(main.hidden);
    renderRecord();
    refresh();
  });
  details.addEventListener('click', async () => {
    if (snapshot?.status !== 'ready') return;
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'portau-details', round: snapshot.round, language: locale.language });
      if (reply?.error) status.textContent = locale.error(reply.error);
    } catch {
      status.textContent = t('打不开完整版页面。');
    }
  });

  document.body.append(host);
  controller.show();
})();
