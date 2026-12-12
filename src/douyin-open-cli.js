import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CommandError, PlatformReadError } from './command-error.js';

const exec = promisify(execFile);
const collectionScope = 'user.video.engagement.records';
const scanOverlapMs = 5 * 60_000;
const scanTimeoutMs = 5 * 60_000;
const authorizationErrors = new Set(['AUTH_REQUIRED', 'SCOPE_INSUFFICIENT', 'AUTH_SCOPE_INSUFFICIENT']);

/** @typedef {Record<string, unknown>} RecordValue */
/** @typedef {import('./folder-watch.js').Item} Item */

/** @param {unknown} value @returns {RecordValue | undefined} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {RecordValue} */ (value) : undefined;
}

/** @param {unknown} value */
function decimal(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) return value;
}

/** @param {unknown} value */
function officialShareUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\x00-\x1f\x7f]/u.test(value)) return;
  const url = URL.parse(value);
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.port &&
    /(?:^|\.)(?:douyin\.com|iesdouyin\.com)$/.test(url.hostname)) return value;
}

/** @param {string} message */
function authorizationError(message) {
  return new CommandError('AUTH_REQUIRED', message);
}

export class DouyinOpenCli {
  constructor() {
    this.executable = process.env.OPENSOCIAL_DOUYIN_OPEN_CLI_EXECUTABLE || 'douyin-open-cli';
  }

  /** @param {string[]} args @param {AbortSignal} [signal] */
  async request(args, signal) {
    let stdout;
    let failed = false;
    try {
      ({ stdout } = await exec(this.executable, args, { signal, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }));
    } catch (error) {
      signal?.throwIfAborted();
      const processError = record(error);
      if (processError?.code === 'ENOENT' || processError?.code === 'EACCES') {
        throw new PlatformReadError('无法启动 douyin-open-cli，请检查安装路径及执行权限。');
      }
      failed = true;
      stdout = typeof processError?.stdout === 'string' ? processError.stdout : '';
    }
    let envelope;
    try {
      // Node 22 passes the exact JSON literal to the reviver before unsafe IDs can be rounded away.
      /** @type {(key: string, value: unknown, context?: { source?: string }) => unknown} */
      const preserveLargeInteger = (_key, value, context) =>
        typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) ? context?.source : value;
      envelope = record(JSON.parse(stdout, preserveLargeInteger));
    } catch {
      throw new PlatformReadError('douyin-open-cli 未返回可读取的结果。');
    }
    const code = record(envelope?.error)?.code;
    if (typeof code === 'string' && authorizationErrors.has(code)) {
      throw authorizationError('官方 CLI 收藏读取授权已失效，请使用 douyin-open-cli auth login 恢复。');
    }
    const data = record(envelope?.data);
    if (failed || envelope?.ok !== true || !data) throw new PlatformReadError('douyin-open-cli 读取失败。');
    return data;
  }

  /** @param {string} openId @param {AbortSignal} [signal] */
  async confirm(openId, signal) {
    const data = await this.request(['auth', 'status'], signal);
    return data.open_id === openId && (data.logged_in === true || data.credential_status === 'expired') &&
      !(Array.isArray(data.missing_scopes) && data.missing_scopes.includes(collectionScope));
  }

  /** @param {string} openId @returns {import('./folder-watch.js').WatchSession} */
  watchSession(openId) {
    return {
      accountId: null,
      confirm: (signal) => this.confirm(openId, signal),
      isCurrent: (signal) => this.confirm(openId, signal),
      favoriteFolder: (_folderId, signal, since) => this.favorites(signal, since),
      isExpired: (error) => error instanceof CommandError && error.errorCode === 'AUTH_REQUIRED',
    };
  }

  /** @param {AbortSignal} signal @param {number} [since] */
  async favorites(signal, since) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(scanTimeoutMs)]);
    const scannedThrough = Date.now();
    const earliest = since === undefined ? 0 : Math.max(0, Math.min(since, scannedThrough) - scanOverlapMs);
    let upper = String(scannedThrough * 1_000);
    const minTime = String(earliest * 1_000);
    const ids = new Set();
    /** @type {Map<string, string>} */
    const links = new Map();
    for (;;) {
      const response = await this.request(['user', 'favorites', '--count', '30', '--min-time', minTime, '--max-time', upper], deadline);
      const page = record(response.data);
      if (response.err_no !== 0 || typeof page?.HasMore !== 'boolean' ||
        (page.ItemIds !== null && !Array.isArray(page.ItemIds))) {
        throw new PlatformReadError('抖音官方收藏列表返回了不完整的分页。');
      }
      for (const value of page.ItemIds ?? []) {
        const id = decimal(value);
        if (!id || id === '0') throw new PlatformReadError('抖音官方收藏列表返回了无效的作品 ID。');
        ids.add(id);
      }
      for (const row of Array.isArray(page.Items) ? page.Items : []) {
        const info = record(record(row)?.ItemInfo);
        const id = decimal(record(info?.BaseInfo)?.Id);
        const url = officialShareUrl(record(info?.ShareInfo)?.Url);
        if (id && url && !links.has(id)) links.set(id, url);
      }
      if (!page.HasMore) break;
      const next = decimal(page.Cursor);
      if (!next || BigInt(next) >= BigInt(upper) || BigInt(next) <= BigInt(minTime)) {
        throw new PlatformReadError('抖音官方收藏列表返回了无效的分页游标。');
      }
      upper = next;
      await wait(150, undefined, { signal: deadline });
    }
    /** @type {Item[]} */
    const items = [...ids].map(id => ({ id, url: links.get(id) ?? `https://www.douyin.com/video/${id}` }));
    return { folderName: null, items, scannedThrough };
  }
}
