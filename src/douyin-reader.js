import { setTimeout as wait } from 'node:timers/promises';
import { CommandError, PlatformReadError } from './command-error.js';
import { folderIdByName } from './folder-selection.js';

/** @typedef {{ id: string, name: string, unique_id?: string }} Account */
/** @typedef {{ id: string, url: string, title?: string, author?: string }} Item */
/** @typedef {{ id: string, title: string, private?: boolean }} Folder */
/** @typedef {import('playwright-core').Cookie} Cookie */
/** @typedef {{ version: 1, cookies: Cookie[], userAgent: string }} BrowserSession */
/** @typedef {BrowserSession & { account: Account }} DouyinReadSession */
/** @typedef {(pathname: string, query: Record<string, string>, options?: { signal: AbortSignal }) => Promise<unknown>} DouyinReadRequest */
/** @typedef {{ request: DouyinReadRequest, close?: () => Promise<void> }} DouyinReadConnection */
/** @typedef {(session: BrowserSession) => Promise<DouyinReadConnection>} OpenDouyinReadSession */

const selfEndpoint = '/aweme/v1/web/user/profile/self/';
const foldersEndpoint = '/aweme/v1/web/collects/list/';
const favoriteItemsEndpoint = '/aweme/v1/web/collects/video/list/';
export const expiredMessage = '抖音会话已过期，请重新运行 auth login。';
const missingMessage = '本地抖音只读会话尚未建立，请运行 auth login。';
const loginCookies = new Set(['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard']);
const pageDelayMs = 300;

export class DouyinReadHttpError extends PlatformReadError {
  /** @param {number} status */
  constructor(status) {
    super(`抖音只读请求失败（HTTP ${status}）。`);
    this.status = status;
  }
}

/** @param {Cookie} cookie */
export function isLoginCookie(cookie) {
  return cookie.value && loginCookies.has(cookie.name);
}

/** @param {Cookie} cookie */
export function hasHttpCookiePair(cookie) {
  return typeof cookie.name === 'string' && /^[!#$%&'*+.^_`|~\w-]+$/.test(cookie.name) &&
    typeof cookie.value === 'string' && !/[^\x20-\x7e]|;/.test(cookie.value);
}

// The public Douyin handle can change independently of the account ID.
/** @param {unknown} value */
function publicHandle(value) {
  return typeof value === 'string' && value.trim() ? { unique_id: value.trim() } : {};
}

export class DouyinIdentityMismatch extends PlatformReadError {
  constructor() {
    super('抖音会话与当前账号不一致，请重新运行 auth login。');
  }
}

/** @param {unknown} value @returns {value is BrowserSession} */
export function isBrowserSession(value) {
  const session = /** @type {Partial<BrowserSession> | null} */ (value);
  return session?.version === 1 && typeof session.userAgent === 'string' &&
    !!session.userAgent && !/[\r\n]/.test(session.userAgent) && Array.isArray(session.cookies) &&
    session.cookies.every((cookie) => cookie && typeof cookie.domain === 'string' && typeof cookie.path === 'string' &&
      hasHttpCookiePair(cookie) && Number.isFinite(cookie.expires) &&
      typeof cookie.secure === 'boolean' && typeof cookie.httpOnly === 'boolean' &&
      ['Lax', 'Strict', 'None'].includes(cookie.sameSite));
}

/** @param {unknown} value */
export function asReadSession(value) {
  if (!isBrowserSession(value)) throw new CommandError('AUTH_REQUIRED', missingMessage);
  const account = /** @type {Partial<DouyinReadSession>} */ (value).account;
  if (!account || typeof account.id !== 'string' || !/^\d+$/.test(account.id) || typeof account.name !== 'string') {
    throw new CommandError('AUTH_REQUIRED', missingMessage);
  }
  return {
    version: /** @type {const} */ (1),
    account: { id: account.id, name: account.name, ...publicHandle(account.unique_id) },
    cookies: value.cookies,
    userAgent: value.userAgent,
  };
}

/** @param {unknown} payload @param {string} label */
function requireSuccess(payload, label) {
  const body = /** @type {Record<string, unknown> | null} */ (payload);
  const data = body?.data && typeof body.data === 'object' && !Array.isArray(body.data)
    ? /** @type {Record<string, unknown>} */ (body.data)
    : null;
  const code = body?.status_code ?? data?.status_code;
  if (code === 8) throw new DouyinReadHttpError(401);
  if (!body || !Number.isInteger(code)) throw new PlatformReadError(`抖音返回了无法读取的${label}。`);
  if (code !== 0) throw Object.assign(new PlatformReadError(`无法读取抖音${label}（代码 ${code}）。`), { platformCode: code });
  return data ? { ...body, ...data } : body;
}

/** @param {unknown} value */
function hasMorePages(value) {
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  return undefined;
}

/** @param {unknown} value */
function decimalId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  return null;
}

/** @param {Record<string, unknown>} body */
function parseFolderPage(body) {
  const hasMore = hasMorePages(body.has_more);
  const rawTotal = 'total' in body ? body.total : body.total_number;
  let total;
  if (rawTotal !== undefined) {
    if (typeof rawTotal !== 'number' && (typeof rawTotal !== 'string' || !/^\d+$/.test(rawTotal))) {
      throw new PlatformReadError('抖音收藏夹分页响应不完整。');
    }
    total = Number(rawTotal);
    if (!Number.isSafeInteger(total) || total < 0) throw new PlatformReadError('抖音收藏夹分页响应不完整。');
  }
  if (hasMore === undefined && total === undefined) throw new PlatformReadError('抖音收藏夹分页响应不完整。');
  const rows = body.collects_list;
  if (rows === null && hasMore !== true && total === 0) return { folders: [], hasMore, total };
  if (!Array.isArray(rows)) throw new PlatformReadError('抖音返回了无法读取的收藏夹列表。');
  const folders = rows.map((row) => {
    const id = row?.collects_id_str;
    const title = row?.collects_name;
    if (typeof id !== 'string' || !/^\d+$/.test(id) || typeof title !== 'string') {
      throw new PlatformReadError('抖音返回了无法读取的收藏夹。');
    }
    /** @type {Folder} */
    const folder = { id, title };
    if (row.status === 0 || row.status === 1) folder.private = row.status === 0;
    return folder;
  });
  return { folders, hasMore, total };
}

/** @param {Record<string, unknown>} body */
function parseWorkPage(body) {
  const hasMore = hasMorePages(body.has_more);
  if (hasMore === undefined) throw new PlatformReadError('抖音收藏夹作品分页响应不完整。');
  const rows = body.aweme_list;
  if (!hasMore && rows === null) return { items: [], hasMore };
  if (!Array.isArray(rows)) throw new PlatformReadError('抖音收藏夹作品分页响应不完整。');
  /** @type {Item[]} */
  const items = [];
  for (const work of rows) {
    if (work?.status?.is_delete === true || work?.status?.is_delete === 1) continue;
    const id = decimalId(work?.aweme_id_str ?? work?.aweme_id);
    if (!id || id === '0') throw new PlatformReadError('抖音返回了无法读取的收藏夹作品 ID。');
    const isNote = Number(work.aweme_type) === 68 || (
      [work.images, work.image_list, work.imageList].some((list) => Array.isArray(list) && list.length > 0)
    );
    /** @type {Item} */
    const item = { id, url: `https://www.douyin.com/${isNote ? 'note' : 'video'}/${id}` };
    const title = work.desc || work.item_title;
    const author = work.author?.nickname || work.author?.unique_id;
    if (typeof title === 'string' && title.trim()) item.title = title;
    if (typeof author === 'string' && author.trim()) item.author = author;
    items.push(item);
  }
  return { items, hasMore };
}

export class DouyinReader {
  /** @param {DouyinReadRequest} request @param {AbortSignal} [signal] */
  constructor(request, signal) {
    this.request = request;
    this.signal = signal;
  }

  /** @param {string} endpoint @param {Record<string, string>} query @param {string} label */
  async read(endpoint, query, label) {
    const timeout = AbortSignal.timeout(30_000);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const body = await this.request(endpoint, query, { signal });
    signal.throwIfAborted();
    return requireSuccess(body, label);
  }

  /** @param {Account} expected */
  async identity(expected) {
    const body = await this.read(selfEndpoint, {}, '账号');
    if (body.user === null) throw new DouyinReadHttpError(401);
    const user = /** @type {{ uid?: unknown, uid_str?: unknown, nickname?: unknown, unique_id?: unknown } | undefined} */ (body.user);
    const id = decimalId(user?.uid_str ?? user?.uid);
    if (!id) throw new PlatformReadError('无法确认抖音当前账号。');
    if (id !== expected.id) throw new DouyinIdentityMismatch();
    return {
      account: {
        ...expected, id, name: typeof user?.nickname === 'string' && user.nickname.trim() ? user.nickname : expected.name,
        ...publicHandle(user?.unique_id),
      },
    };
  }

  async folders() {
    /** @type {Map<string, Folder>} */
    const folders = new Map();
    const seen = new Set();
    let cursor = '0';
    let total;
    for (;;) {
      seen.add(cursor);
      const body = await this.read(foldersEndpoint, { cursor, count: '20' }, '收藏夹');
      const page = parseFolderPage(body);
      total = page.total ?? total;
      for (const folder of page.folders) folders.set(folder.id, folder);
      const hasMore = page.hasMore ?? (total !== undefined && total > folders.size);
      if (!hasMore && (total === undefined || folders.size >= total)) return [...folders.values()];
      const next = decimalId(body.cursor);
      if (!hasMore || !next || seen.has(next)) {
        throw new PlatformReadError('抖音收藏夹分页响应不完整。');
      }
      cursor = next;
      await wait(pageDelayMs, undefined, { signal: this.signal });
    }
  }

  /** @param {string} folderId */
  async favoriteItems(folderId) {
    return (await this.favoriteFolder(folderId)).items;
  }

  /** @param {string} folderId */
  async favoriteFolder(folderId) {
    const folder = (await this.folders()).find(({ id }) => id === folderId);
    if (!folder) throw new PlatformReadError('当前抖音账号没有指定的收藏夹。');
    return { folderName: folder.title, items: await this.#readFolderItems(folderId) };
  }

  /** @param {string} folderId */
  async publicFolder(folderId) {
    try {
      return { folderName: null, items: await this.#readFolderItems(folderId) };
    } catch (error) {
      if (error instanceof PlatformReadError && 'platformCode' in error && error.platformCode === 4) {
        throw new PlatformReadError('游客无法读取该抖音收藏夹，请核对收藏夹 ID 和公开状态（代码 4）。');
      }
      throw error;
    }
  }

  /** @param {string} folderName */
  async favoriteItemsByName(folderName) {
    const folderId = folderIdByName(await this.folders(), folderName);
    return { folder_id: folderId, items: await this.#readFolderItems(folderId) };
  }

  /** @param {string} folderId */
  async #readFolderItems(folderId) {
    /** @type {Map<string, Item>} */
    const items = new Map();
    const seen = new Set();
    let cursor = '0';
    for (;;) {
      seen.add(cursor);
      const body = await this.read(favoriteItemsEndpoint, { count: '20', collects_id: folderId, cursor }, '收藏夹作品');
      const page = parseWorkPage(body);
      for (const item of page.items) {
        if (!items.has(item.id)) items.set(item.id, item);
      }
      if (!page.hasMore) return [...items.values()];
      const next = decimalId(body.cursor);
      if (!next || seen.has(next)) throw new PlatformReadError('抖音收藏夹作品分页响应不完整。');
      cursor = next;
      await wait(pageDelayMs, undefined, { signal: this.signal });
    }
  }
}
