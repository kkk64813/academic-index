/* 学术资料索引 · 门户页桥接（content script）
   门户页 <-> 后台取数通道之间转发消息。 */

(function () {
  'use strict';
  const FLAG = '__academicBridge';

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[FLAG] !== true) return;

    if (d.type === 'ping') {
      window.postMessage({ __academicBridge: true, type: 'pong', id: d.id }, '*');
      return;
    }

    if (d.type === 'fetch' && typeof d.url === 'string') {
      const id = d.id;
      const url = d.url;
      try {
        chrome.runtime.sendMessage({ type: 'zhihu-fetch', url }, (res) => {
          const lastErr = chrome.runtime.lastError && chrome.runtime.lastError.message;
          window.postMessage({
            __academicBridge: true,
            type: 'result',
            id,
            ok: !!(res && res.ok),
            status: (res && typeof res.status === 'number') ? res.status : -1,
            text: (res && res.text) || '',
            error: lastErr || (res && res.error) || (res ? '' : 'no-response'),
            bg: (res && res.bg) || '',
            ms: (res && typeof res.ms === 'number') ? res.ms : 0,
            stats: (res && res.stats) || null
          }, '*');
        });
      } catch (e) {
        window.postMessage({ __academicBridge: true, type: 'result', id, ok: false, status: 0, text: '', error: String(e) }, '*');
      }
    }
  });

  // 轻提示：让门户页知道通道已注入
  window.postMessage({ __academicBridge: true, type: 'pong', id: 'boot' }, '*');

  // 后台下发的实时更新（知乎页变化后的最新 HTML），转发给门户页面
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'academic-update') {
      window.postMessage({
        __academicBridge: true,
        type: 'update',
        url: msg.url || '',
        text: msg.text || ''
      }, '*');
    }
  });
})();
