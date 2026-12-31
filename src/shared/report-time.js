import { h } from './dom.js';

function pad(value, length = 2) {
  return String(value).padStart(length, '0');
}

// 每份摘要按导出当时的本地偏移显示，夏令时回拨后同一钟点仍能区分。
function localParts(value) {
  if (value === null) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getFullYear();
  const day = pad(date.getMonth() + 1) + '/' + pad(date.getDate());
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map((n) => pad(n)).join(':');
  const millis = date.getMilliseconds();
  const offset = -date.getTimezoneOffset();
  const minutes = Math.abs(offset);
  return {
    year: (year < 0 ? '-' : '') + pad(Math.abs(year), 4),
    day,
    time: millis ? clock + '.' + pad(millis, 3) : clock,
    zone: `UTC${offset < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`,
  };
}

// 选择器展示本地日期和时间，当前选项的偏移在旁边单独显示，打印时合并为完整时间。
export function reportTimeParts(value) {
  const parts = localParts(value);
  if (!parts) return { dateTime: '—', zone: '' };
  return { dateTime: `${parts.year}/${parts.day} ${parts.time}`, zone: parts.zone };
}

export function formatReportTime(value) {
  const { dateTime, zone } = reportTimeParts(value);
  return zone ? `${dateTime} ${zone}` : dateTime;
}

export function summaryOptions(items, hidden) {
  return items.map((item, index) => {
    if (hidden) return h('option', { value: index }, `第 ${index + 1} / ${items.length} 份`);
    const { dateTime, zone } = reportTimeParts(item.exportedAt);
    const label = `${index + 1}/${items.length} ${dateTime}`;
    return h('option', { value: index, 'aria-label': `${label} ${zone}` }, label);
  });
}

export function setDownloadLabel(button, label, hidden) {
  const time = hidden ? '（无时间）' : '（含 UTC 时间）';
  button.replaceChildren(label, h('span', { class: 'export-time' }, time));
}

// 同一批次含无时间摘要时，整批只使用序号。解除限制后仍由用户决定何时显示时间。
export function setTimePrivacy(toggle, undated) {
  if (undated) toggle.checked = true;
  if (toggle.disabled !== undated) {
    toggle.disabled = undated;
    const container = toggle.closest('.time-privacy');
    const hint = container.querySelector('#time-hint');
    hint.hidden = undated;
    if (undated) {
      const notice = document.createElement('span');
      notice.id = 'undated-hint';
      notice.setAttribute('role', 'status');
      notice.textContent = '含无时间摘要，本批按顺序展示，导出和转交时省略全部时间。';
      hint.after(notice);
      toggle.setAttribute('aria-describedby', notice.id);
    } else {
      container.querySelector('#undated-hint')?.remove();
      toggle.setAttribute('aria-describedby', hint.id);
    }
  }
  return toggle.checked;
}

/** 输入为已排序的毫秒时间戳。跨午夜显示日期，回拨或跳时补齐时区。 */
export function trendTimeLabels(times) {
  if (!times.length) return [];
  const parts = times.map(localParts);
  const first = parts[0];
  const last = parts.at(-1);
  const yearChanged = first.year !== last.year;
  const dayChanged = yearChanged || first.day !== last.day;
  const showTime = !dayChanged || times.at(-1) - times[0] < 86_400_000;
  const showZone = showTime && parts.some((item) => item.zone !== first.zone);
  return parts.map(({ year, day, time, zone }) => {
    const dateLabel = yearChanged ? year + '/' + day : day;
    const timeLabel = showZone ? time + ' ' + zone : time;
    if (!showTime) return dateLabel;
    return dayChanged ? dateLabel + ' ' + timeLabel : timeLabel;
  });
}
