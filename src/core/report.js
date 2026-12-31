// 弹窗与导出共用同一套状态判定。截断是独立标志，成功的文件也可能只分析了一部分。
export function matchesFileStatus(file, status) {
  switch (status) {
    case 'all': return true;
    case 'done': return file.status === 'ok' || file.status === 'cached';
    case 'pending': return file.status === 'queued' || file.status === 'running';
    case 'truncated': return !!file.truncated;
    default: return file.status === status;
  }
}

export function fileCounts(files = []) {
  const counts = { all: files.length, done: 0, pending: 0, skipped: 0, blocked: 0, error: 0, truncated: 0 };
  for (const file of files) {
    if (matchesFileStatus(file, 'done')) counts.done++;
    else if (matchesFileStatus(file, 'pending')) counts.pending++;
    else if (file.status === 'skipped' || file.status === 'blocked' || file.status === 'error') counts[file.status]++;
    if (file.truncated) counts.truncated++;
  }
  return counts;
}

// 所有输入都被上限拦下时，空列表也代表一份可检查、导出和清理的报告。
export function hasReport(state) {
  return !!(state?.files?.length || state?.findings?.length || state?.findings?.size ||
    state?.stats?.droppedFiles || state?.stats?.droppedFindings || state?.privacyLimited);
}

export function incomplete(state) {
  if (!state) return true;
  const stats = state.stats || {};
  return !!(state.paused || state.slim || state.storageError || state.privacyLimited || stats.pending || stats.droppedFiles ||
    stats.droppedFindings || state.files?.some((file) => file.truncated || !matchesFileStatus(file, 'done')));
}
