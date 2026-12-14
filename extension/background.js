/* 学术资料索引 · 后台取数通道（MV3 service worker）bg=v5
   原则：任何情况下都必须给门户一个明确回复，并带上失败原因、版本号与等待统计。
   取数顺序：
     一级 直接请求（问答/专栏页通常够用）
     二级 后台标签渲染后读取 DOM（检索页异步渲染、或一级被风控拦下时）
     兜底 二级失败则把一级已取到的内容交回，至少可读
   只响应本机门户 127.0.0.1:8899 / localhost:8899 / 已部署 Pages。
   v5：就绪判定改为在页面内统计真实条目（答案锚点 / 干净专栏锚点），
       空壳 SSR 里带 ResourceType/bidId 的占位链接不再算就绪；拉长渲染等待。 */

const BG = 'v10';
const SENDER_OK = /^(http:\/\/(127\.0\.0\.1|localhost):8899|https:\/\/kkk64813\.github\.io)(\/|$)/;
const URL_OK = /^https:\/\/([\w-]+\.)*zhihu\.com\//;
const CHALLENGE = /zh-zse-ck/i;
const HAS_CONTENT = /\/question\/\d+|\/p\/\d+|SearchResult/i;
// 一级直连拿到的 SSR 里是否已带答案正文：答案锚点 /answer/<aid>，或正文容器 RichContent-inner
const BODY_READY = /\/question\/\d+\/answer\/\d+|RichContent-inner|Post-RichText/;
// 检索页与首页推荐都由前端异步渲染，必须先在标签里渲染完再读 DOM
const NEED_RENDER = /\/search(\?|$)|^https:\/\/www\.zhihu\.com\/?$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(error, status, text, stats) {
  return { ok: false, status: status || 0, text: text || '', error: String(error), bg: BG, stats: stats || null };
}

// 一级直连 SSR 是否已带可阅读正文（而非仅作者栏/标题/按钮的空骨架）
function directHasBody(text) {
  if (!text) return false;
  if (/<p[^>]*data-pid=/.test(text)) return true;
  if (/RichContent-inner[\s\S]{0,800}<p[\s>]/.test(text)) return true;
  if (/Post-RichText[\s\S]{0,800}<p[\s>]/.test(text)) return true;
  return false;
}

async function directFetch(url) {
  const res = await fetch(url, {
    credentials: 'include',
    redirect: 'follow',
    headers: { accept: 'text/html,application/xhtml+xml' }
  });
  return { ok: res.ok, status: res.status, text: await res.text(), bg: BG };
}

async function tabAlive(tabId) {
  try { const t = await chrome.tabs.get(tabId); return !!t; } catch (e) { return false; }
}

// 常驻复用的取数标签：首次创建后一直保留，后续取数直接在该标签内导航，
// 不再每次新建、用完即删；标签被手动关闭后下次自动重建。
let reuseTabId = null;

async function acquireTab(url, foreground) {
  if (reuseTabId != null && await tabAlive(reuseTabId)) {
    await chrome.tabs.update(reuseTabId, { url, active: !!foreground });
    return reuseTabId;
  }
  let winId;
  try { const w = await chrome.windows.getLastFocus(); winId = w && w.id; } catch (e) {}
  const props = winId ? { url, active: !!foreground, windowId: winId } : { url, active: !!foreground };
  const tab = await chrome.tabs.create(props);
  reuseTabId = tab && tab.id;
  return reuseTabId;
}

// 在被渲染页面内统计真实条目：答案锚点 /question/<qid>/answer/<aid>，
// 干净专栏锚点 /p/<pid>（不带 ResourceType/bidId/planId 等占位参数）。
// 同时带回卡片文本、内嵌首屏数据与登录标志，供门户诊断判断卡点。
function probeFunc() {
  const links = Array.from(document.querySelectorAll('a[href]'));
  let ans = 0, art = 0;
  const ansSample = [], artSample = [], qAll = [];
  links.forEach((a) => {
    const h = a.getAttribute('href') || '';
    if (/\/question\/\d+\/answer\/\d+/.test(h)) {
      ans++;
      if (ansSample.length < 3) ansSample.push(h);
    } else if (/\/p\/\d+/.test(h) && !/[?&](ResourceType|bidId|planId)=/.test(h)) {
      art++;
      if (artSample.length < 3) artSample.push(h);
    }
    if (/\/question\/\d+/.test(h) && qAll.length < 10) qAll.push(h);
  });
  const cards = Array.from(document.querySelectorAll('.TopstoryItem, .ContentItem, .Card, .List-item'));
  const cardTexts = cards.slice(0, 6).map((c) => (c.innerText || '').replace(/\s+/g, ' ').slice(0, 60));
  // 正文容器内的实际文本量：用于区分“空骨架”和“正文已 hydration”
  const bodies = document.querySelectorAll('.RichContent-inner .RichText, .RichContent-inner, .RichText, .Post-RichText');
  let bodyTextLen = 0;
  bodies.forEach((b) => { bodyTextLen += (b.innerText || '').length; });
  // 逐条统计“含实质正文（≥20 字）”的富文本卡片：避免作者名/赞同数/按钮文本凑够总字数就误判就绪
  const richTexts = document.querySelectorAll('.RichContent-inner .RichText, .RichContent-inner, .Post-RichText');
  let ansBody = 0, ansBodyChars = 0;
  richTexts.forEach((rt) => {
    const t = (rt.innerText || '').replace(/\s+/g, ' ').trim();
    if (t.length >= 20) ansBody++;
    ansBodyChars += t.length;
  });
  const path = location.pathname || '';
  const kind = /^\/question\//.test(path) ? 'q' : (/^\/p\//.test(path) ? 'p' : 'list');
  const scripts = Array.from(document.querySelectorAll('script'));
  const init = scripts.find((s) => /js-initialData|__INITIAL_STATE__|initialState|initial-data/i.test((s.id || '') + (s.textContent || '').slice(0, 60)));
  const bodyText = (document.body.innerText || '').replace(/\s+/g, ' ');
  return {
    html: document.documentElement.outerHTML,
    title: document.title,
    ready: document.readyState,
    challenge: /zh-zse-ck/i.test(document.documentElement.outerHTML),
    ans, art, kind, ansBody, ansBodyChars,
    cards: cards.length,
    samples: ansSample.concat(artSample),
    qAll, cardTexts,
    initLen: init ? (init.textContent || '').length : 0,
    bodyTextLen: bodyText.length,
    bodyInnerLen: bodyTextLen,
    bodyHead: bodyText.slice(0, 160),
    login: /扫码登录|立即登录|登录知乎|欢迎登录|手机号登录/.test(bodyText)
  };
}

function statsOf(shot, round, foreground) {
  if (!shot) return null;
  return {
    ans: shot.ans, art: shot.art, cards: shot.cards, round, kind: shot.kind, ansBody: shot.ansBody, ansBodyChars: shot.ansBodyChars,
    foreground: !!foreground,
    initLen: shot.initLen, bodyTextLen: shot.bodyTextLen, bodyInnerLen: shot.bodyInnerLen, login: shot.login,
    samples: shot.samples, qAll: shot.qAll, cardTexts: shot.cardTexts, bodyHead: shot.bodyHead
  };
}

async function tabRender(url, foreground) {
  const t0 = Date.now();
  let tabId = null;
  try {
    tabId = await acquireTab(url, foreground);
    if (!tabId) return fail('tab-create-failed');

    // 轮询：首等 2500ms 等首屏 hydration，之后每 1500ms 读一次 DOM；
    // 锚点齐全且正文文本量达标才收工，后台最多约 32 秒、前台约 38 秒。
    let shot = null;
    const MAX_ROUNDS = foreground ? 24 : 20;
    for (let i = 0; i < MAX_ROUNDS; i++) {
      await sleep(i === 0 ? 2500 : 1500);
      if (!(await tabAlive(tabId))) { reuseTabId = null; return fail('tab-lost'); }
      let out;
      try {
        out = await chrome.scripting.executeScript({ target: { tabId }, func: probeFunc });
      } catch (e) {
        if (/No tab|closed|不存在/i.test(String(e && e.message))) { reuseTabId = null; return fail('tab-lost'); }
        throw e;
      }
      shot = out && out[0] && out[0].result;
      if (!shot) continue;
      const stats = statsOf(shot, i + 1, foreground);
      const hasEntry = (shot.ans + shot.art) >= 2 || shot.ans >= 1;
      const hasBody = (shot.bodyInnerLen || 0) >= 30;
      let ready;
      if (shot.kind === 'q') {
        // 问答页：必须至少一条答案卡片已注入实质正文，作者栏/时间/按钮不算就绪
        ready = shot.ans >= 1 && (shot.ansBody || 0) >= 1;
      } else if (shot.kind === 'p') {
        ready = hasBody;
      } else {
        ready = hasEntry && hasBody;
      }
      if (!shot.challenge && shot.title && ready) {
        return { ok: true, status: 200, text: shot.html, bg: BG, ms: Date.now() - t0, stats };
      }
    }

    const tag = shot ? '[' + (shot.title || '') + '|' + (shot.ready || '') + ']' : '';
    const stats = statsOf(shot, MAX_ROUNDS, foreground);
    if (!shot || !shot.html) return fail('render-empty' + tag, 0, '', stats);
    if (shot.challenge) return fail('render-challenge' + tag, 403, shot.html, stats);
    // 未检出真实条目：把最后一版 HTML 一并交回，门户诊断面板可看到空壳证据
    return fail('render-no-content' + tag, 200, shot.html, stats);
  } catch (e) {
    return fail('render:' + (e && e.message ? e.message : e));
  }
  // 常驻标签保留，不在此关闭；丢失登记由 acquireTab 下次重建时处理。
}

async function handle(url) {
  const t0 = Date.now();
  let direct = null;
  // 一级直连结果先存着，仅在标签渲染全部失败时兜底；不直接采用，避免 SSR 空骨架正文。
  if (!NEED_RENDER.test(url)) {
    try { direct = await directFetch(url); } catch (e) { direct = null; }
  }

  let last = null;
  // 第一轮后台标签；若条目仍未渲染，第二轮改前台标签（排除后台标签被节流）。
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await tabRender(url, attempt === 1);
    if (r.ok) return r;
    last = r;
    if (/tab-create-failed|tab-lost|render-challenge/.test(r.error)) break;
    await sleep(300);
  }

  // 兜底：仅当一级 SSR 已带可阅读正文才交回；骨架不回传，避免门户列出空答复头
  if (direct && direct.text && !CHALLENGE.test(direct.text) && directHasBody(direct.text)) {
    direct.ms = Date.now() - t0;
    return direct;
  }
  if (last) last.ms = Date.now() - t0;
  return last || fail('no-path');
}

/* ---------- 实时更新推送：知乎页变化 → probe 来源标签 → 下发门户 ---------- */
const updateTimers = {};

async function broadcastUpdate(url, html) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch (e) { return; }
  for (const t of tabs) {
    if (t.id == null || !SENDER_OK.test(t.url || '')) continue;
    try { await chrome.tabs.sendMessage(t.id, { type: 'academic-update', url, text: html || '' }); } catch (e) {}
  }
}

function onDirty(msg, sender) {
  const srcTabId = sender.tab && sender.tab.id;
  const url = msg.url || '';
  if (!URL_OK.test(url)) return;
  if (updateTimers[url]) clearTimeout(updateTimers[url]);
  updateTimers[url] = setTimeout(async () => {
    delete updateTimers[url];
    try {
      let shot = null;
      if (srcTabId != null && await tabAlive(srcTabId)) {
        const out = await chrome.scripting.executeScript({ target: { tabId: srcTabId }, func: probeFunc });
        shot = out && out[0] && out[0].result;
      }
      if (shot && shot.html) await broadcastUpdate(url, shot.html);
    } catch (e) { /* 推送失败不影响主流程 */ }
  }, 600);
}

async function dumpDebug(url, r) {
  try {
    await fetch('http://127.0.0.1:8899/api/debug-dump', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, stats: r && r.stats, html: (r && r.text) || '' })
    });
  } catch (e) { /* 线上/无本机服务时静默 */ }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  // 知乎页监听脚本上报“本页有更新”，后台 probe 后推给门户
  if (msg.type === 'zhihu-dirty') { onDirty(msg, sender); return true; }

  if (msg.type !== 'zhihu-fetch') return;

  const from = (sender && (sender.url || sender.origin)) || '';
  if (!SENDER_OK.test(from)) { sendResponse(fail('sender-not-allowed: ' + from)); return true; }
  if (!URL_OK.test(msg.url || '')) { sendResponse(fail('url-not-allowed: ' + msg.url)); return true; }

  handle(msg.url)
    .then((r) => { dumpDebug(msg.url, r); sendResponse(r); })
    .catch((e) => sendResponse(fail('handler:' + (e && e.message ? e.message : e))));

  return true; // 异步回复
});
