import { CommandError } from './command-error.js';
import { readFile } from 'node:fs/promises';

/** @typedef {'bilibili' | 'douyin'} Platform */
/** @typedef {{ id: string, platform: Platform, account_id: string | null, folder_id: string, folder_name?: string, source?: 'douyin-open-cli', open_id?: string, metadata?: Record<string, unknown>, interval_seconds: number, enabled: boolean, webhook: { url: string, headers: Record<string, string> } }} Subscription */

export const maxWatchIntervalMs = 2_147_483_647;
export const officialFavoritesFolderId = 'all-favorites';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {Record<string, unknown>} value @param {string[]} keys */
function hasUnknownKeys(value, keys) {
  return Object.keys(value).some((key) => !keys.includes(key));
}

/** @param {unknown} value @param {number} index @returns {Subscription} */
function subscription(value, index) {
  const label = `订阅配置第 ${index + 1} 项`;
  if (!record(value) || hasUnknownKeys(value, ['id', 'platform', 'type', 'open_id', 'account_id', 'folder_id', 'folder_name', 'metadata', 'interval_seconds', 'enabled', 'webhook'])) {
    throw new CommandError('CONFIG_ERROR', `${label}包含无法读取的字段。`);
  }
  const { id, platform, type, open_id, account_id, folder_id, folder_name, metadata, interval_seconds, enabled = true, webhook } = value;
  if (typeof id !== 'string' || !id.trim()) throw new CommandError('CONFIG_ERROR', `${label}需要非空的订阅 ID。`);
  if (platform !== 'bilibili' && platform !== 'douyin') throw new CommandError('CONFIG_ERROR', `${label}的平台必须是 bilibili 或 douyin。`);
  if (type !== 'account-folder' && type !== 'guest-folder' && type !== 'douyin-open-cli') {
    throw new CommandError('CONFIG_ERROR', `${label}的 type 必须是 account-folder、guest-folder 或 douyin-open-cli。`);
  }
  let accountId = null;
  if (type === 'douyin-open-cli') {
    if (platform !== 'douyin' || account_id !== undefined || folder_id !== undefined) {
      throw new CommandError('CONFIG_ERROR', `${label}的 douyin-open-cli 类型需要平台 douyin，并省略 account_id 和 folder_id。`);
    }
    if (typeof open_id !== 'string' || !open_id.trim() || open_id !== open_id.trim()) {
      throw new CommandError('CONFIG_ERROR', `${label}需要官方 CLI 授权返回的 open_id。`);
    }
  } else if (type === 'guest-folder') {
    if (account_id !== undefined) throw new CommandError('CONFIG_ERROR', `${label}使用游客态时请省略 account_id。`);
  } else {
    if (typeof account_id !== 'string' || !/^\d+$/.test(account_id)) {
      throw new CommandError('CONFIG_ERROR', `${label}需要数字字符串形式的账号 ID。`);
    }
    accountId = account_id;
  }
  if (type !== 'douyin-open-cli' && open_id !== undefined) {
    throw new CommandError('CONFIG_ERROR', `${label}的 open_id 用于 douyin-open-cli 类型。`);
  }
  const folderId = type === 'douyin-open-cli' ? officialFavoritesFolderId : folder_id;
  if (typeof folderId !== 'string' || (type !== 'douyin-open-cli' && !/^\d+$/.test(folderId))) {
    throw new CommandError('CONFIG_ERROR', `${label}需要数字字符串形式的收藏夹 ID。`);
  }
  if (folder_name !== undefined && (typeof folder_name !== 'string' || !folder_name.trim())) {
    throw new CommandError('CONFIG_ERROR', `${label}的 folder_name 必须是非空字符串。`);
  }
  if (metadata !== undefined && !record(metadata)) {
    throw new CommandError('CONFIG_ERROR', `${label}的 metadata 必须是 JSON 对象。`);
  }
  if (typeof interval_seconds !== 'number' || !Number.isFinite(interval_seconds) ||
    interval_seconds < 0.001 || interval_seconds * 1_000 > maxWatchIntervalMs) {
    throw new CommandError('CONFIG_ERROR', `${label}的 interval_seconds 必须是 0.001 到 2147483.647 之间的秒数。`);
  }
  if (typeof enabled !== 'boolean') throw new CommandError('CONFIG_ERROR', `${label}的 enabled 必须是布尔值。`);
  if (!record(webhook) || typeof webhook.url !== 'string' || hasUnknownKeys(webhook, ['url', 'headers'])) {
    throw new CommandError('CONFIG_ERROR', `${label}需要有效的 webhook URL。`);
  }
  let destination;
  try {
    destination = new URL(webhook.url);
  } catch {
    throw new CommandError('CONFIG_ERROR', `${label}需要有效的 webhook URL。`);
  }
  if (!['http:', 'https:'].includes(destination.protocol) || destination.username || destination.password || destination.hash) {
    throw new CommandError('CONFIG_ERROR', `${label}的 webhook URL 必须是 HTTP 或 HTTPS 地址。`);
  }

  const configured = webhook.headers ?? {};
  if (!record(configured)) throw new CommandError('CONFIG_ERROR', `${label}的 webhook 请求头格式无效。`);
  const headers = new Headers();
  try {
    for (const [name, header] of Object.entries(configured)) {
      if (typeof header !== 'string') throw new Error();
      headers.set(name, header);
    }
  } catch {
    throw new CommandError('CONFIG_ERROR', `${label}的 webhook 请求头格式无效。`);
  }
  return {
    id, platform, account_id: accountId, folder_id: folderId,
    folder_name: type === 'douyin-open-cli' ? folder_name ?? '全部收藏' : folder_name,
    metadata, interval_seconds, enabled,
    ...(type === 'douyin-open-cli' && typeof open_id === 'string' ? { source: type, open_id } : {}),
    webhook: { url: destination.href, headers: Object.fromEntries(headers) },
  };
}

/** @param {string} [path] @returns {Promise<Subscription[]>} */
export async function readWatchConfig(path) {
  if (path === undefined) return [];
  let parsed;
  try {
    parsed = /** @type {unknown} */ (JSON.parse(await readFile(path, 'utf8')));
  } catch {
    throw new CommandError('CONFIG_ERROR', '无法读取 Server 订阅配置 JSON。');
  }
  if (!record(parsed) || hasUnknownKeys(parsed, ['subscriptions']) || !Array.isArray(parsed.subscriptions)) {
    throw new CommandError('CONFIG_ERROR', 'Server 订阅配置需要 subscriptions 数组。');
  }
  const subscriptions = parsed.subscriptions.map(subscription);
  if (new Set(subscriptions.map(({ id }) => id)).size !== subscriptions.length) throw new CommandError('CONFIG_ERROR', '订阅 ID 不能重复。');
  return subscriptions;
}
