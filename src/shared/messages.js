// 扩展内部消息类型。
// 注意：content script（src/content/collector.js）不能 import ES 模块，里面有一份同名常量的副本，修改时两边一起改。

export const MSG = {
  // content script → service worker
  PAGE_INIT: 'jsf:page-init', // 新文档开始：{ token, isTop, url } → 回复 { enabled, analyzeInline, analyzeExternal }
  SCRIPTS: 'jsf:scripts', // 一批脚本：{ token, isTop, frameUrl, inline: [{hash,text,type}], external: [url] }

  // service worker → content script
  RESEND: 'jsf:resend', // 清空已发送记录，重新收集并发送

  // popup / options → service worker
  RESCAN: 'jsf:rescan', // { tabId } 清空结果并让页面重新发送
  CLEAR: 'jsf:clear', // { tabId } 只清空结果
};

export const TAB_KEY_PREFIX = 'tab:';
export const tabKey = (tabId) => `${TAB_KEY_PREFIX}${tabId}`;
