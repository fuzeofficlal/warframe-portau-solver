importScripts('model.js', 'solver.js', 'policy.js', 'policy-data.js');

const model = createPortauModel();
const solver = createPortauSolver(model);
let learned = null;

function isOfficialTable(url) {
  return /^https:\/\/(?:www\.)?warframe\.com(?:\/[a-z]{2}(?:-[a-z0-9]{2,8})?)?\/tau\/fornax\/?(?:[?#].*)?$/i.test(url ?? '');
}

async function enableOverlay(tab) {
  if (!Number.isInteger(tab?.id)) return;
  try {
    if (!isOfficialTable(tab.url)) {
      await chrome.action.setTitle({ tabId: tab.id, title: chrome.i18n.getMessage('openOfficialTable') });
      await chrome.action.setBadgeText({ tabId: tab.id, text: '!' });
      return;
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: 'ISOLATED', files: ['model.js', 'i18n.js', 'capture.js', 'overlay.js'],
    });
    await chrome.action.setTitle({ tabId: tab.id, title: chrome.i18n.getMessage('openOverlay') });
    await chrome.action.setBadgeText({ tabId: tab.id, text: '' });
  } catch {
    await chrome.action.setTitle({ tabId: tab.id, title: chrome.i18n.getMessage('reloadTable') }).catch(() => {});
  }
}

function analyze(round, mode) {
  const input = { ...round, discarded: round.discards };
  const error = solver.validate(input);
  if (error) return { error };
  const legal = moves => moves.filter(move => (move.type !== 'trade' || round.canTrade !== false)
    && (move.type !== 'pass' || round.canPass !== false));
  const fallback = round.canPass ? [{ type: 'pass', rank: 0 }] : [];
  if (mode === 'policy') {
    if (typeof PORTAU_POLICY_DATA !== 'object') return { error: '这个扩展包没带策略模型。' };
    learned ??= createPortauPolicy(model, PORTAU_POLICY_DATA);
    const moves = legal(learned.recommend(input));
    return { moves: (moves.length ? moves : fallback).slice(0, 3) };
  }
  // Keep the benchmarked fast ranking. The deeper mode uses the observed sequence and stock.
  const { evidence, stockCount, dealerHandSize, canTrade, ...snapshot } = input;
  const tree = mode === 'tree';
  let result = solver.solve(tree ? input : snapshot, { samples: 650, tree });
  if (result.error) return { error: result.error };
  let moves = legal(result.results);
  if (!tree && !moves.length && !fallback.length && round.canTrade === true) {
    result = solver.solve(input, { samples: 650 });
    if ('results' in result) moves = legal(result.results);
  }
  return { moves: (moves.length ? moves : fallback).slice(0, 3) };
}

async function openDetails(tab, round, language) {
  const solverUrl = chrome.runtime.getURL('portau.html');
  const fragment = new URLSearchParams({ 'portau-round': JSON.stringify(round) });
  if (language === 'en' || language === 'zh') fragment.set('portau-lang', language);
  const url = solverUrl + '#' + fragment.toString();
  const views = chrome.runtime.getContexts ? await chrome.runtime.getContexts({ contextTypes: ['TAB'] }) : [];
  const existing = views.find(view => view.windowId === tab.windowId
    && view.documentUrl?.split('#')[0] === solverUrl);
  if (existing) {
    await chrome.tabs.update(existing.tabId, { url, active: true });
  } else {
    await chrome.tabs.create({ url, index: tab.index + 1, windowId: tab.windowId });
  }
}

chrome.action.onClicked.addListener(enableOverlay);
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !isOfficialTable(sender.url)
      || message?.round?.version !== 1) return;
  if (message.type === 'portau-analyze') {
    try {
      respond(analyze(message.round, message.mode));
    } catch {
      respond({ error: '这手暂时没算出来，等牌面变动会自动重试。' });
    }
    return;
  }
  if (message.type === 'portau-details' && sender.tab) {
    openDetails(sender.tab, message.round, message.language).then(
      () => respond({ opened: true }),
      () => respond({ error: '打不开完整版页面。' }),
    );
    return true;
  }
});
