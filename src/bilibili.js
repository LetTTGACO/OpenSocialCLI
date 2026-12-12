import { CommandError, PlatformReadError } from './command-error.js';
import { setTimeout as wait } from 'node:timers/promises';

/** @typedef {{ id: string, name: string }} Account */
/** @typedef {{ account: Account, cookie: string }} Session */
/** @typedef {{ id: string, url: string, title?: string, author?: string }} Item */
/** @typedef {{ bvid?: string, bv_id?: string, id?: string | number, aid?: string | number, type?: number, attr?: number, title?: string, show_title?: string, owner?: { name?: string }, upper?: { name?: string }, author?: string | { name?: string }, author_name?: string, uname?: string, goto?: string, isAd?: boolean, business_info?: unknown }} BilibiliWork */
/** @typedef {{ info?: { id?: string | number, title?: string, media_count?: string | number | null }, medias?: BilibiliWork[] | null, has_more?: boolean }} FavoritePage */
/** @typedef {{ code: number, data?: T }} BilibiliResponse @template T */

const loginPath = '/x/passport-login/web/qrcode';
const favoriteScanTimeoutMs = 5 * 60_000;
const sessionNames = new Set(['SESSDATA', 'DedeUserID', 'DedeUserID__ckMd5', 'bili_jct', 'sid']);
export const expiredSession = 'B 站会话已过期，请重新运行 auth login。';

export class BilibiliError extends CommandError {
  /** @param {'not_logged_in' | 'expired' | 'account_mismatch'} code @param {string} message */
  constructor(code, message) {
    super(code === 'expired' ? 'SESSION_EXPIRED' : 'AUTH_REQUIRED', message);
    this.code = code;
  }
}

/** @param {unknown} value */
export function asBilibiliSession(value) {
  if (
    value !== null && typeof value === 'object' &&
    'cookie' in value && typeof value.cookie === 'string' && /^[\x20-\x7e]+$/.test(value.cookie) &&
    'account' in value && value.account !== null && typeof value.account === 'object' &&
    'id' in value.account && typeof value.account.id === 'string' &&
    'name' in value.account && typeof value.account.name === 'string'
  ) {
    return /** @type {Session} */ (value);
  }
  throw new CommandError('AUTH_REQUIRED', '本机会话文件无法读取。请重新运行 auth login。');
}

/** @param {Headers} headers */
function readLoginCookie(headers) {
  const cookies = new Map();
  for (const entry of headers.getSetCookie()) {
    const pair = entry.split(';', 1)[0];
    const delimiter = pair.indexOf('=');
    const name = pair.slice(0, delimiter);
    if (delimiter > 0 && sessionNames.has(name)) cookies.set(name, pair);
  }
  if (!cookies.has('SESSDATA') || cookies.get('SESSDATA') === 'SESSDATA=') {
    throw new PlatformReadError('B 站未返回登录会话，请重新运行 auth login。');
  }
  return [...cookies.values()].join('; ');
}

/** @param {BilibiliWork} work @returns {Item | null} */
function toItem(work) {
  if (
    !work || work.type === 21 || work.attr === 1 || work.attr === 9 ||
    work.goto === 'ad' || work.isAd === true || work.business_info
  ) return null;

  /** @type {Item} */
  let item;
  if (work.type === 12) {
    if (typeof work.id === 'number' && !Number.isSafeInteger(work.id)) return null;
    const audioId = String(work.id ?? '');
    if (!/^[1-9]\d*$/.test(audioId)) return null;
    item = { id: `au${audioId}`, url: `https://www.bilibili.com/audio/au${audioId}` };
  } else {
    const id = work.bvid || work.bv_id;
    if (typeof id !== 'string' || !/^BV[0-9A-Za-z]{10}$/.test(id)) return null;
    item = { id, url: `https://www.bilibili.com/video/${id}` };
  }
  const title = work.title ?? work.show_title;
  const author = work.owner?.name ?? work.upper?.name ??
    (typeof work.author === 'string' ? work.author : work.author?.name) ??
    work.author_name ?? work.uname;
  if (typeof title === 'string' && title.trim()) item.title = title;
  if (typeof author === 'string' && author.trim()) item.author = author;
  return item;
}

/** @param {Map<string, Item>} items @param {BilibiliWork[]} works */
function addItems(items, works) {
  for (const work of works) {
    const item = toItem(work);
    if (item && !items.has(item.id)) items.set(item.id, item);
  }
}

/** @param {BilibiliWork[]} works */
function pageSignature(works) {
  return JSON.stringify(works.map((work) => {
    const bvid = work?.bvid || work?.bv_id;
    if (bvid) return bvid;
    const id = work?.id ?? work?.aid;
    return id === undefined ? JSON.stringify(work) : `${work.type ?? ''}:${id}`;
  }).sort());
}

export class Bilibili {
  /** @param {string} [testOrigin] */
  constructor(testOrigin) {
    this.testOrigin = testOrigin;
    this.api = testOrigin ?? 'https://api.bilibili.com';
    this.passport = testOrigin ?? 'https://passport.bilibili.com';
  }

  /**
   * @template T
   * @param {string} origin
   * @param {string} path
   * @param {{ params?: Record<string, string>, cookie?: string, signal?: AbortSignal }} [options]
   * @returns {Promise<{ body: BilibiliResponse<T>, headers: Headers }>}
   */
  async request(origin, path, { params, cookie, signal } = {}) {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(params).toString();
    const headers = new Headers({ accept: 'application/json', referer: 'https://www.bilibili.com/' });
    if (cookie) headers.set('cookie', cookie);
    const timeout = AbortSignal.timeout(12_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(url, { headers, redirect: 'error', signal: requestSignal }).catch(() => {
      signal?.throwIfAborted();
      throw new PlatformReadError('无法连接 B 站。');
    });
    if (!response.ok) throw new PlatformReadError(`B 站请求失败（HTTP ${response.status}）。`);
    const body = await response.json().catch(() => null);
    signal?.throwIfAborted();
    if (!body || !Number.isInteger(body.code)) throw new PlatformReadError('B 站返回了无法读取的响应。');
    return { body, headers: response.headers };
  }

  /** @param {string} cookie @param {AbortSignal} [signal] @returns {Promise<Account | null>} */
  async account(cookie, signal) {
    /** @type {{ body: BilibiliResponse<{ isLogin?: boolean, mid?: number | string, uname?: string }> }} */
    const { body } = await this.request(this.api, '/x/web-interface/nav', { cookie, signal });
    if (body.code === -101 || (body.code === 0 && body.data?.isLogin === false)) return null;
    const id = String(body.data?.mid ?? '');
    if (body.code !== 0 || body.data?.isLogin !== true || !/^\d+$/.test(id) || typeof body.data.uname !== 'string') {
      throw new PlatformReadError(`无法确认 B 站账号（代码 ${body.code}）。`);
    }
    return { id, name: body.data.uname };
  }

  /** @param {string} cookie @param {string} accountId */
  async folders(cookie, accountId) {
    /** @type {{ body: BilibiliResponse<{ count?: number, list?: { id?: number | string, title?: string }[] | null }> }} */
    const { body } = await this.request(this.api, '/x/v3/fav/folder/created/list-all', {
      cookie,
      params: { up_mid: accountId, web_location: '333.1387' },
    });
    if (body.code === -101) throw new BilibiliError('expired', expiredSession);
    if (body.code === 0 && body.data?.count === 0 && body.data.list === null) return [];
    if (body.code !== 0 || !Array.isArray(body.data?.list)) {
      throw new PlatformReadError(`无法读取 B 站收藏夹（代码 ${body.code}）。`);
    }
    return body.data.list.map((folder) => {
      const id = String(folder?.id ?? '');
      if (!/^\d+$/.test(id) || typeof folder.title !== 'string') {
        throw new PlatformReadError('B 站返回了无法读取的收藏夹。');
      }
      return { id, title: folder.title };
    });
  }

  /** @param {string} cookie @param {string} folderId @param {AbortSignal} [signal] @returns {Promise<Item[]>} */
  async favoriteItems(cookie, folderId, signal) {
    return (await this.favoriteFolder(cookie, folderId, signal)).items;
  }

  /** @param {string | undefined} cookie @param {string} folderId @param {AbortSignal} [signal] */
  async favoriteFolder(cookie, folderId, signal) {
    const isGuest = cookie === undefined;
    let folderName = null;
    /** @type {Map<string, Item>} */
    const items = new Map();
    const seenPages = new Set();
    const deadline = performance.now() + favoriteScanTimeoutMs;
    let reportedCount;
    for (let page = 1; ; page += 1) {
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw new PlatformReadError('B 站收藏夹分页读取超时。');
      /** @type {{ body: BilibiliResponse<FavoritePage> }} */
      const { body } = await this.request(this.api, '/x/v3/fav/resource/list', {
        cookie,
        signal,
        params: { media_id: folderId, pn: String(page), ps: '20', order: 'mtime', type: '0', tid: '0', platform: 'web' },
      });
      if (isGuest && (body.code === -101 || body.code === -403)) {
        throw new PlatformReadError(`游客无法读取该 B 站收藏夹，请检查收藏夹是否公开（代码 ${body.code}）。`);
      }
      if (body.code === -101) throw new BilibiliError('expired', expiredSession);
      if (body.code !== 0) throw new PlatformReadError(`无法读取 B 站收藏夹作品（代码 ${body.code}）。`);
      const data = body.data;
      if (isGuest && data === null) {
        throw new PlatformReadError('游客未找到该 B 站收藏夹，请核对收藏夹 ID 和公开状态。');
      }
      if (
        typeof data?.has_more !== 'boolean' ||
        (data.medias !== null && !Array.isArray(data.medias)) ||
        (isGuest && data.info?.id === undefined) ||
        (data.info?.id !== undefined && String(data.info.id) !== folderId)
      ) throw new PlatformReadError('B 站收藏夹分页响应不完整。');

      if (typeof data.info?.title === 'string' && data.info.title.trim()) folderName = data.info.title;
      const rawCount = data.info?.media_count;
      if (rawCount !== undefined && rawCount !== null) {
        const count = typeof rawCount === 'number' || typeof rawCount === 'string' && /^\d+$/.test(rawCount)
          ? Number(rawCount) : NaN;
        if (!Number.isSafeInteger(count) || count < 0) throw new PlatformReadError('B 站收藏夹分页响应不完整。');
        if (reportedCount !== undefined && reportedCount !== count) {
          throw new PlatformReadError('B 站收藏夹分页读取期间作品数量发生变化。');
        }
        reportedCount = count;
      }

      const works = data.medias ?? [];
      if (!works.length && (data.has_more || (isGuest && page === 1 && (reportedCount ?? 0) > 0))) {
        throw new PlatformReadError('B 站收藏夹分页缺少作品。');
      }
      if (works.length) {
        const signature = pageSignature(works);
        if (seenPages.has(signature)) throw new PlatformReadError('B 站收藏夹分页重复。');
        seenPages.add(signature);
        addItems(items, works);
      }
      if (!data.has_more) return { folderName, items: [...items.values()] };
      await wait(150, undefined, { signal });
    }
  }

  /** @param {(url: string) => void} showQr @returns {Promise<Session>} */
  async login(showQr) {
    /** @type {{ body: BilibiliResponse<{ url?: string, qrcode_key?: string }> }} */
    const { body: generated } = await this.request(this.passport, `${loginPath}/generate`, {
      params: { source: 'main_web' },
    });
    const qr = generated.data;
    if (generated.code !== 0 || typeof qr?.url !== 'string' || typeof qr.qrcode_key !== 'string') {
      throw new PlatformReadError(`无法获取 B 站登录二维码（代码 ${generated.code}）。`);
    }

    showQr(qr.url);
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      /** @type {{ body: BilibiliResponse<{ code?: number }>, headers: Headers }} */
      const { body, headers } = await this.request(this.passport, `${loginPath}/poll`, {
        params: { qrcode_key: qr.qrcode_key, source: 'main_web' },
      });

      if (body.code === 0 && body.data?.code === 0) {
        const cookie = readLoginCookie(headers);
        const account = await this.account(cookie);
        if (!account) throw new PlatformReadError('B 站未确认会话有效，请重新运行 auth login。');
        return { account, cookie };
      }
      if (body.code === 0 && body.data?.code === 86038) break;
      if (body.code !== 0 || (body.data?.code !== 86101 && body.data?.code !== 86090)) {
        const code = Number.isInteger(body.data?.code) ? body.data?.code : body.code;
        throw new PlatformReadError(`B 站扫码登录失败（代码 ${code}）。`);
      }
      await wait(2_000);
    }
    throw new PlatformReadError('B 站二维码已过期，请重新运行 auth login。');
  }
}
