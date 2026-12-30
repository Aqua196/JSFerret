function pad(value, length = 2) {
  return String(value).padStart(length, '0');
}

// 每份摘要按导出当时的本地偏移显示，夏令时回拨后同一钟点仍能区分。
function localParts(value) {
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

export function formatReportTime(value) {
  const parts = localParts(value);
  return parts ? `${parts.year}/${parts.day} ${parts.time} ${parts.zone}` : '—';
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
