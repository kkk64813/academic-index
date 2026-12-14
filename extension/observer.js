/* 学术资料索引 · 知乎页实时监听（注入 zhihu.com）
   只读：观察正文 / 回答 / 评论区 DOM 变化，防抖后通知后台“本页有更新”。
   不在此页面做任何写操作；最新 HTML 由后台复用常驻标签 probe 后回传门户。 */
(function () {
  'use strict';

  function snapshot() {
    const text = (document.body.innerText || '').replace(/\s+/g, ' ');
    // 答案 / 正文节点（通用多选择器兜底）
    const answers = document.querySelectorAll('.List-item, .AnswerItem, .AnswerCard, .RichContent-inner');
    // 评论条目（通用选择器，后续按真实结构微调）
    const comments = document.querySelectorAll('.CommentItem, .Comment-item, .CommentList-item, .Comments-item');
    let answerLen = 0, commentLen = 0;
    answers.forEach((a) => { answerLen += (a.innerText || '').length; });
    comments.forEach((c) => { commentLen += (c.innerText || '').length; });
    return {
      url: location.href,
      title: document.title,
      answerCount: answers.length,
      answerLen,
      commentCount: comments.length,
      commentLen,
      bodyLen: text.length,
      ts: Date.now()
    };
  }

  let last = snapshot();
  let timer = null;

  function changed(a, b) {
    return a.answerCount !== b.answerCount || a.commentCount !== b.commentCount ||
      Math.abs(a.answerLen - b.answerLen) > 4 || Math.abs(a.commentLen - b.commentLen) > 4 ||
      a.bodyLen !== b.bodyLen;
  }

  function notify() {
    const snap = snapshot();
    if (!changed(snap, last)) return;
    last = snap;
    try {
      chrome.runtime.sendMessage({ type: 'zhihu-dirty', url: snap.url, snap });
    } catch (e) { /* 后台未就绪时忽略 */ }
  }

  // 首屏稳定后再建立基线，避免加载过程中的中间态触发推送
  setTimeout(function () {
    last = snapshot();
    const mo = new MutationObserver(function () {
      if (timer) clearTimeout(timer);
      timer = setTimeout(notify, 400);
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  }, 1200);
})();
