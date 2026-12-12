import { CommandError, PlatformReadError } from './command-error.js';
import { Cookie, CookieJar } from 'tough-cookie';
import { nativeSignedUrl } from './vendor/douyindatareview/nativeSignature.mjs';
import { signSecsdkUrl } from './vendor/douyindatareview/webSign.mjs';

/** @typedef {import('playwright-core').Cookie} BrowserCookie */
/** @typedef {import('./douyin-reader.js').OpenDouyinReadSession} OpenDouyinReadSession */

const douyinOrigin = 'https://www.douyin.com';
const folderPath = '/user/self?showTab=favorite_collection';
const endpoints = new Map([
  ['/aweme/v1/web/user/profile/self/', { referer: folderPath, sessionSignature: false }],
  ['/aweme/v1/web/collects/list/', { referer: folderPath, sessionSignature: true }],
  ['/aweme/v1/web/collects/video/list/', { referer: folderPath, sessionSignature: true }],
]);
const maxResponseBytes = 24 * 1024 * 1024;

/** @param {BrowserCookie[]} cookies @param {string} origin */
function createCookieJar(cookies, origin) {
  const host = new URL(origin).hostname;
  const jar = new CookieJar();
  for (const cookie of cookies) {
    const domain = cookie.domain.replace(/^\./, '').toLowerCase();
    const domainCookie = cookie.domain.startsWith('.');
    if (host !== domain && !(domainCookie && host.endsWith(`.${domain}`))) continue;
    jar.setCookieSync(new Cookie({
      key: cookie.name,
      value: cookie.value,
      domain: domainCookie ? domain : undefined,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      expires: cookie.expires === -1 ? 'Infinity' : new Date(cookie.expires * 1000),
    }), origin, { ignoreError: true });
  }
  return jar;
}

/** @param {BrowserCookie[]} cookies @param {string} origin */
export function visitorIdentifierExpiry(cookies, origin) {
  let expiresAt = 0;
  for (const cookie of createCookieJar(cookies, origin).getCookiesSync(origin)) {
    if ((cookie.key === 'UIFID' || cookie.key === 'UIFID_TEMP') && cookie.value.trim()) {
      expiresAt = Math.max(expiresAt, cookie.expiryTime() ?? 0);
    }
  }
  return expiresAt;
}

/** @param {Response} response */
async function readBody(response) {
  if (Number(response.headers.get('content-length')) > maxResponseBytes) {
    await response.body?.cancel().catch(() => {});
    throw new PlatformReadError('抖音读取响应过大。');
  }
  const stream = response.body?.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  if (stream) {
    try {
      for (;;) {
        const part = await stream.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maxResponseBytes) break;
        chunks.push(part.value);
      }
    } catch {
      throw new PlatformReadError('抖音只读接口返回了无法读取的响应。');
    } finally {
      if (size > maxResponseBytes) await stream.cancel().catch(() => {});
      stream.releaseLock();
    }
  }
  if (size > maxResponseBytes) throw new PlatformReadError('抖音读取响应过大。');
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new PlatformReadError('抖音只读接口返回了无法读取的响应。');
  }
}

/** @param {string} origin @param {boolean} signed @returns {OpenDouyinReadSession} */
function createTransport(origin, signed) {
  return async (session) => {
    const jar = createCookieJar(session.cookies, origin);
    return {
      async request(pathname, query, options) {
        const endpoint = endpoints.get(pathname);
        if (!endpoint) throw new PlatformReadError('无效的抖音读取操作。');
        const url = new URL(pathname, origin);
        const cookies = jar.getCookiesSync(url.href);
        const cookie = (/** @type {string} */ name) => cookies.find((entry) => entry.key === name)?.value;
        const identifier = signed ? cookie('UIFID') || cookie('UIFID_TEMP') : undefined;
        /** @type {Record<string, string>} */
        const common = signed ? { device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web' } : {};
        url.search = new URLSearchParams({ ...common, ...query }).toString();
        let target = url.href;
        if (signed) {
          const fingerprint = cookie('s_v_web_id');
          const token = cookie('msToken');
          if (fingerprint) {
            url.searchParams.set('verifyFp', fingerprint);
            url.searchParams.set('fp', fingerprint);
          }
          if (identifier) url.searchParams.set('uifid', identifier);
          if (token) url.searchParams.set('msToken', token);
          target = nativeSignedUrl(url, { userAgent: session.userAgent });
          if (endpoint.sessionSignature) target = signSecsdkUrl(target, identifier);
        }
        const timeout = AbortSignal.timeout(signed ? 30_000 : 12_000);
        const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        let response;
        try {
          response = await fetch(target, {
            signal,
            redirect: 'error',
            headers: {
              accept: 'application/json, text/plain, */*',
              cookie: cookies.map((entry) => entry.cookieString()).join('; '),
              referer: `${origin}${endpoint.referer}`,
              'user-agent': session.userAgent,
              ...(signed ? { 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' } : {}),
              ...(identifier ? { uifid: identifier } : {}),
            },
          });
        } catch {
          throw new PlatformReadError('抖音 HTTP 请求失败，请检查网络后重试。');
        }
        const status = response.status;
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          if (status === 401) throw Object.assign(new CommandError('SESSION_EXPIRED', '抖音会话已过期，请重新运行 auth login。'), { status });
          if (status === 403) throw Object.assign(new PlatformReadError('抖音拒绝了读取请求（HTTP 403），请在抖音中检查登录或验证提示。'), { status });
          throw Object.assign(new PlatformReadError(`抖音读取请求失败（HTTP ${status}）。`), { status });
        }
        for (const value of response.headers.getSetCookie()) jar.setCookieSync(value, url.href, { ignoreError: true });
        return readBody(response);
      },
    };
  };
}

export const openDouyinReadSession = createTransport(douyinOrigin, true);

/** @param {string} origin */
export function openFixtureReadSession(origin) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new CommandError('CONFIG_ERROR', '抖音测试读取只接受本地监听地址。');
  return createTransport(origin, false);
}
