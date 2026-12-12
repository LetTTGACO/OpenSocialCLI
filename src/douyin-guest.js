import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { CommandError, PlatformReadError } from './command-error.js';
import { favoriteWatchTimeoutMs, readSessionExpired } from './douyin.js';
import { DouyinReader, hasHttpCookiePair, isBrowserSession, isLoginCookie } from './douyin-reader.js';
import { visitorIdentifierExpiry } from './douyin-transport.js';
import { readSession } from './session-store.js';

/** @typedef {import('./douyin.js').Douyin} Douyin */
/** @typedef {import('./douyin-reader.js').BrowserSession} BrowserSession */

// Only carry anonymous browser identifiers, never an account's cookie jar.
const guestCookies = new Set(['UIFID', 'UIFID_TEMP', 's_v_web_id', 'msToken', 'ttwid']);
const expiredMessage = '抖音游客凭证已失效，请重新导出并用 auth import 导入。';

/** @param {Douyin} client */
export function guestSessionFile(client) {
  return join(client.directory, 'guest.json');
}

/** @param {unknown} value @param {string} origin @returns {BrowserSession} */
export function asGuestSession(value, origin) {
  if (!isBrowserSession(value) || 'account' in value || !value.userAgent.trim() || /[^\x20-\x7e]/.test(value.userAgent) ||
      value.cookies.some(cookie => !guestCookies.has(cookie.name)) ||
      !(visitorIdentifierExpiry(value.cookies, origin) > Date.now())) {
    throw new CommandError('INVALID_ARGUMENT', '抖音游客凭证无效或已过期，请用 auth export --guest --platform douyin 重新导出。');
  }
  return { version: 1, userAgent: value.userAgent, cookies: value.cookies };
}

/** @param {Douyin} client @param {AbortSignal} signal */
export async function captureGuestSession(client, signal) {
  return client.withBrowser(async (page, context) => {
    await client.goto(page, '/');
    const deadline = performance.now() + 15_000;
    do {
      signal.throwIfAborted();
      const all = await context.cookies(client.origin);
      if (all.some(isLoginCookie)) throw new PlatformReadError('临时浏览器中存在登录凭证，已停止导出。');
      const cookies = all.filter(cookie => guestCookies.has(cookie.name) && hasHttpCookiePair(cookie));
      if (visitorIdentifierExpiry(cookies, client.origin) > Date.now()) {
        const userAgent = await page.evaluate(() => navigator.userAgent);
        return asGuestSession({ version: 1, cookies, userAgent }, client.origin);
      }
      await wait(250, undefined, { signal });
    } while (performance.now() < deadline);
    throw new PlatformReadError('未取得抖音游客标识，请稍后重试。');
  }, signal).catch(error => {
    signal.throwIfAborted();
    if (error instanceof CommandError) throw error;
    throw new PlatformReadError('未能获取抖音游客凭证，请重试。');
  });
}

/** @param {Douyin} client @returns {Promise<import('./folder-watch.js').WatchSession | null>} */
export async function loadGuestWatchSession(client) {
  const file = guestSessionFile(client);
  let session, saved;
  try {
    const stored = await readSession(file);
    if (!stored) return null;
    session = asGuestSession(stored, client.origin);
    saved = JSON.stringify(stored);
  } catch (error) {
    // Wait for a new import instead of reparsing an expired file on every poll.
    if (error instanceof CommandError) return null;
    throw error;
  }
  const expiresAt = visitorIdentifierExpiry(session.cookies, client.origin);
  let rejected = false;
  const expired = () => rejected || Date.now() >= expiresAt;
  return {
    accountId: null,
    get expired() { return expired(); },
    isCurrent: async () => JSON.stringify(await readSession(file)) === saved,
    confirm: async () => !expired(),
    isExpired: readSessionExpired,
    async favoriteFolder(folderId, signal) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(favoriteWatchTimeoutMs)]);
      const connection = await client.openDouyinReadSession(session);
      try {
        return await new DouyinReader(connection.request, deadline).publicFolder(folderId);
      } catch (error) {
        if (readSessionExpired(error)) {
          rejected = true;
          throw Object.assign(new CommandError('SESSION_EXPIRED', expiredMessage), { status: 401 });
        }
        if (error instanceof Error && 'status' in error && error.status === 403) {
          throw new PlatformReadError('抖音拒绝了游客读取请求（HTTP 403），请核对收藏夹公开状态或稍后重试。');
        }
        throw error;
      } finally {
        await connection.close?.();
      }
    },
  };
}
