import { normalizeSettings } from './settings.js';
import { parseImportJson } from './json-limits.js';

const FORMAT = 'jsferret-preferences';
const VERSION = 1;
export const MAX_BACKUP_BYTES = 16 * 1024;

// 显式列出可移植偏好。新增设置时需要单独决定是否纳入备份。
export const BACKUP_FIELDS = Object.freeze([
  'minConfidence', 'retentionMinutes', 'maxLoadedScripts', 'maxActiveFetches',
  'requestIntervalMs', 'maxFileSizeMB', 'maxSourcemapSizeMB', 'chunkDepth',
]);

function hasExactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length
    && fields.every((key) => Object.hasOwn(value, key));
}

// 校验类型后再规范化，避免对象参与数值转换。拒绝会被裁剪、取整或替换为默认值的输入。
function checkedPreferences(settings) {
  const preferences = {};
  for (const key of BACKUP_FIELDS) {
    const value = settings[key];
    if (key === 'minConfidence' ? typeof value !== 'string' : !Number.isInteger(value)) {
      throw new Error('偏好值的类型有误。');
    }
    preferences[key] = value;
  }
  const normalized = normalizeSettings(preferences);
  if (BACKUP_FIELDS.some((key) => preferences[key] !== normalized[key])) {
    throw new Error('偏好值超出允许范围。');
  }
  return preferences;
}

export function exportPreferences(settings) {
  return JSON.stringify({ format: FORMAT, version: VERSION, preferences: checkedPreferences(settings) }, null, 2);
}

export function parsePreferences(text) {
  if (typeof text !== 'string') throw new Error('请选择 JSON 文本文件。');
  if (text.length > MAX_BACKUP_BYTES || new TextEncoder().encode(text).length > MAX_BACKUP_BYTES) {
    throw new Error('偏好文件大小上限为 16 KiB。');
  }
  const { value: data, error } = parseImportJson(text);
  if (error === 'duplicate') throw new Error('备份中的 JSON 含有重复字段，请检查文件。');
  if (error) throw new Error('文件中的 JSON 格式有误。');
  if (!hasExactFields(data, ['format', 'version', 'preferences']) || data.format !== FORMAT) {
    throw new Error('请选择 JSFerret 偏好备份。');
  }
  if (data.version !== VERSION) throw new Error('当前版本无法读取此备份，请检查文件版本。');
  if (!hasExactFields(data.preferences, BACKUP_FIELDS)) throw new Error('备份包含未知字段或缺少必需的偏好项。');
  return checkedPreferences(data.preferences);
}
