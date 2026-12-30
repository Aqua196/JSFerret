// 扩展内部消息类型。
// 注意：content script（src/content/collector.js）不能 import ES 模块，里面有一份同名常量的副本，修改时两边一起改。

export const MSG = {
  // content script → service worker
  PAGE_INIT: 'jsf:page-init', // 新文档开始 → 回复 { enabled, token, analyzeInline, analyzeExternal }
  SCRIPTS: 'jsf:scripts', // 一批脚本：{ token, inline: [{hash,text,type,truncated?}], external: [url], droppedFiles? }

  // service worker → content script
  RESEND: 'jsf:resend', // 清空已发送记录，重新收集并发送
  STOP: 'jsf:stop', // { token } 停止本轮所有观察，丢弃待发送的数据

  // 弹窗、会话管理和对比页 → service worker
  RESCAN: 'jsf:rescan', // { tabId, documentId } 清空结果并让页面重新发送
  CLEAR: 'jsf:clear', // { tabId, documentId, reportId? } 清空结果并暂停
  VERIFY_REPORT: 'jsf:verify-report', // 弹窗只发 tabId、documentId、reportId，隐藏来源时另附本轮 token
  SESSIONS: 'jsf:sessions', // 会话管理与摘要选择器读取会话概览
  SESSION_SUMMARY: 'jsf:session-summary', // 对比页和会话页按 tabId、documentId、reportId 读取一次匿名统计
  CLEAR_ALL: 'jsf:clear-all', // 会话管理页清除当前所有结果并停止收集

  // 后台 → 扩展页面。独立的 BroadcastChannel 只传标签页编号或空值。
  SESSION_CHANGED: 'jsf:session-changed', // tabId，对应的存储项已变更
  TAB_INVALIDATED: 'jsf:tab-invalidated', // tabId，写入前先移除已失效的内容
  TAB_NAVIGATED: 'jsf:tab-navigated', // tabId，重新核对主文档
  SETTINGS_CHANGED: 'jsf:settings-changed', // null，会话管理页重新读取统计
  SESSIONS_INVALIDATED: 'jsf:sessions-invalidated', // null，关闭报告选择器
};

export const TAB_KEY_PREFIX = 'tab:';
export const tabKey = (tabId) => `${TAB_KEY_PREFIX}${tabId}`;

export function onNotification(type, callback) {
  const channel = new BroadcastChannel(type);
  channel.onmessage = ({ data }) => callback(data);
  return () => channel.close();
}
