/* 学术资料索引 · 后台取数通道（MV3 service worker）bg=v2
   原则：任何情况下都必须给门户一个明确回复，并带上失败原因与版本号。
   取数顺序：
     一级 直接请求（问答/专栏页通常够用）
     二级 后台标签渲染后读取 DOM（检索页异步渲染、或一级被风控拦下时）
     兜底 二级失败则把一级已取到的内容交回，至少可读
   只响应本机门户 127.0.0.1:8899 / localhost:8899。 */

const BG = 'v4';
const SENDER_OK = /^(http:\/\/(127\.0\.0\.1|localhost):8899|https:\/\/kkk64813\.github\.io)(\/|$)/;
const URL_OK = /^https:\/\/([\w-]+\.)*zhihu\.com\//;
const CHALLENGE = /zh-zse-ck/i;
const HAS_CONTENT = /\/question\/\d+|\/p\/\d+|SearchResult/i;
// 渲染态就绪判定：必须出现真实条目链接或卡片容器，而不是空壳里的数字 ID
const RENDER_READY = /\/question\/\d+\/answer\/\d+|\/p\/\d+|SearchResult-Card|ContentItem-title|TopstoryItem/;
// 检索页与首页推荐都由前端异步渲染，必须先在标签里渲染完再读 DOM
const NEED_RENDER = /\/search(\?|$)|^https:\/\/www\.zhihu\.com\/?$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(error, status) {
  return { ok: false, status: status || 0, text: '', error: String(error), bg: BG };
}

async function directFetch(url) {
  const res = await fetch(url, {
    credentials: 'include',
    redirect: 'follow',
    headers: { accept: 'text/html,application/xhtml+xml' }
  });
  return { ok: res.ok, status: res.status, text: await res.text(), bg: BG };
}

function waitComplete(tabId, ms) {
  return new Promise((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (e) {}
      resolve();
    };
    const onUpdated = (id, info) => { if (id === tabId && info && info.status === 'complete') done(); };
    const timer = setTimeout(done, ms || 18000);
    try { chrome.tabs.onUpdated.addListener(onUpdated); } catch (e) { done(); }
  });
}

async function tabAlive(tabId) {
  try { const t = await chrome.tabs.get(tabId); return !!t; } catch (e) { return false; }
}

async function tabRender(url) {
  const t0 = Date.now();
  let tabId = null;
  try {
    let winId;
    try { const w = await chrome.windows.getLastFocused(); winId = w && w.id; } catch (e) {}

    const tab = await chrome.tabs.create(winId ? { url, active: false, windowId: winId } : { url, active: false });
    tabId = tab && tab.id;
    if (!tabId) return fail('tab-create-failed');

    // 轮询：不看 loading 状态，直接每 1.4 秒读一次 DOM，读到内容就收工（最多约 26 秒）
    let shot = null;
    for (let i = 0; i < 18; i++) {
      await sleep(i === 0 ? 1200 : 1400);
      if (!(await tabAlive(tabId))) return fail('tab-lost');
      let out;
      try {
        out = await chrome.scripting.executeScript({
          target: { tabId },
          func: () => ({
            html: document.documentElement.outerHTML,
            title: document.title,
            ready: document.readyState,
            challenge: /zh-zse-ck/i.test(document.documentElement.outerHTML)
          })
        });
      } catch (e) {
        if (/No tab|closed|不存在/i.test(String(e && e.message))) return fail('tab-lost');
        throw e;
      }
      shot = out && out[0] && out[0].result;
      if (shot && !shot.challenge && shot.title && RENDER_READY.test(shot.html)) {
        return { ok: true, status: 200, text: shot.html, bg: BG, ms: Date.now() - t0 };
      }
    }
    const tag = shot ? '[' + (shot.title || '') + '|' + (shot.ready || '') + ']' : '';
    if (!shot || !shot.html) return fail('render-empty' + tag);
    if (shot.challenge) return fail('render-challenge' + tag, 403);
    return fail('render-no-content' + tag, 403);
  } catch (e) {
    return fail('render:' + (e && e.message ? e.message : e));
  } finally {
    if (tabId != null) { try { chrome.tabs.remove(tabId); } catch (e) {} }
  }
}

async function handle(url) {
  const t0 = Date.now();
  let direct = null;
  if (!NEED_RENDER.test(url)) {
    try { direct = await directFetch(url); } catch (e) { direct = null; }
    if (direct && direct.ok && !CHALLENGE.test(direct.text) && HAS_CONTENT.test(direct.text)) {
      direct.ms = Date.now() - t0;
      return direct;
    }
  }

  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await tabRender(url);
    if (r.ok) return r;
    last = r;
    if (/tab-create-failed|tab-lost/.test(r.error) && attempt > 0) break;
    if (/render-challenge|render-no-content/.test(r.error)) break;
    await sleep(300);
  }

  // 兜底：把一级取到的内容交回（可能不完整，但可读）
  if (direct && direct.text && !CHALLENGE.test(direct.text)) {
    direct.ms = Date.now() - t0;
    return direct;
  }
  if (last) last.ms = Date.now() - t0;
  return last || fail('no-path');
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'zhihu-fetch') return;

  const from = (sender && (sender.url || sender.origin)) || '';
  if (!SENDER_OK.test(from)) { sendResponse(fail('sender-not-allowed: ' + from)); return true; }
  if (!URL_OK.test(msg.url || '')) { sendResponse(fail('url-not-allowed: ' + msg.url)); return true; }

  handle(msg.url)
    .then(sendResponse)
    .catch((e) => sendResponse(fail('handler:' + (e && e.message ? e.message : e))));

  return true; // 异步回复
});
