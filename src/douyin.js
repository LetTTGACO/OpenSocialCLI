import { CommandError, PlatformReadError } from './command-error.js';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import {
  asReadSession, DouyinIdentityMismatch, DouyinReader, expiredMessage, hasHttpCookiePair, isLoginCookie,
} from './douyin-reader.js';
import { accountSessionFile, readAccountSession, saveSession } from './session-store.js';
import { savePrivateQr } from './qr-file.js';
import { claimProcess } from './process-claim.js';

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('playwright-core').BrowserContext} BrowserContext */
/** @typedef {import('./douyin-reader.js').Account} Account */
/** @typedef {import('./douyin-reader.js').DouyinReadSession} DouyinReadSession */
/** @typedef {import('./douyin-reader.js').OpenDouyinReadSession} OpenDouyinReadSession */
/** @typedef {{ uid?: string | number, uid_str?: string, nickname?: string, unique_id?: string }} PageUser */
/** @typedef {(path: string, image: Buffer | null, verifying: boolean) => void} ShowQr */
/** @typedef {{ isLogin?: boolean, info?: PageUser }} RenderedUser */
const qrSelector = '#douyin_login_comp_scan_code img[aria-label="二维码"]';
const verificationSelector = '#uc-second-verify img[aria-label="二维码"]';
export const favoriteWatchTimeoutMs = 5 * 60_000;

/** @param {unknown} error */
export function readSessionExpired(error) {
  return error instanceof Error && 'status' in error && error.status === 401;
}

export class DouyinAccountError extends CommandError {
  /** @param {'not_logged_in' | 'expired'} code @param {string} message */
  constructor(code, message) {
    super(code === 'expired' ? 'SESSION_EXPIRED' : 'AUTH_REQUIRED', message);
    this.code = code;
  }
}

export class DouyinLoginError extends PlatformReadError {
  /** @param {'browser' | 'navigation' | 'qr' | 'timeout' | 'interrupted' | 'session'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {unknown} error */
function navigationInterrupted(error) {
  return error instanceof Error &&
    (error.name === 'TimeoutError' ||
      /execution context (?:was destroyed|is not available)|cannot find context|frame (?:was|got) detached|because of a navigation/i.test(error.message));
}

/** @param {Page} page */
function signInButton(page) {
  return page.getByText('登录', { exact: true }).filter({ visible: true }).first();
}

/** @param {Page} page */
async function readIdentity(page) {
  return page.evaluate(() => {
    /** @type {RenderedUser | undefined} */
    let rendered;
    try {
      const payload = document.getElementById('RENDER_DATA')?.textContent;
      if (payload) rendered = JSON.parse(decodeURIComponent(payload)).app?.user;
    } catch {
      // The page can expose the current account through its user store instead.
    }
    const { userInfoStore } = /** @type {Window & { userInfoStore?: { curLoginUserInfo?: PageUser } }} */ (window);
    /** @type {Account | null} */
    let account = null;
    for (const user of [userInfoStore?.curLoginUserInfo, rendered?.isLogin === true ? rendered.info : undefined]) {
      const uid = user?.uid_str ?? user?.uid;
      if (typeof uid === 'number' && !Number.isSafeInteger(uid)) continue;
      const id = String(uid ?? '');
      if (!/^\d{1,32}$/.test(id) || typeof user?.nickname !== 'string' || !user.nickname) continue;
      if (account && account.id !== id) continue;
      account ??= { id, name: user.nickname };
      if (typeof user.unique_id === 'string' && user.unique_id.trim()) {
        account.unique_id = user.unique_id.trim();
        break;
      }
    }
    if (account) return { account, loggedOut: false };
    return { account: null, loggedOut: rendered?.isLogin === false };
  });
}

export class Douyin {
  /** @param {{ directory: string, accountId?: string, testOrigin?: string, executablePath?: string, openDouyinReadSession: OpenDouyinReadSession }} config */
  constructor({ directory, accountId, testOrigin, executablePath, openDouyinReadSession }) {
    this.directory = directory;
    this.origin = testOrigin ?? 'https://www.douyin.com';
    this.testOrigin = testOrigin;
    this.executablePath = executablePath;
    this.accountId = accountId;
    this.openDouyinReadSession = openDouyinReadSession;
  }

  /**
   * @template T
   * @param {(page: Page, context: BrowserContext) => Promise<T>} work
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  async withBrowser(work, signal) {
    signal?.throwIfAborted();
    const context = await chromium.launchPersistentContext('', {
      ...(this.executablePath ? { executablePath: this.executablePath } : { channel: 'chrome' }),
      handleSIGINT: false,
      handleSIGTERM: false,
      headless: Boolean(this.testOrigin),
      timeout: 20_000,
    }).catch(() => {
      throw new DouyinLoginError('browser', '无法启动抖音浏览器。请确认已安装 Chrome，且没有其他命令正在使用该抖音会话。');
    });
    /** @type {Promise<void> | undefined} */
    let closing;
    const close = () => closing ??= context.close();
    const cancel = () => { void close().catch(() => {}); };
    signal?.addEventListener('abort', cancel, { once: true });
    let completed = false;
    try {
      signal?.throwIfAborted();
      const result = await work(context.pages()[0] ?? await context.newPage(), context);
      completed = true;
      return result;
    } finally {
      signal?.removeEventListener('abort', cancel);
      await close().catch(() => {
        if (completed && !signal?.aborted) throw new DouyinLoginError('interrupted', '抖音登录完成后无法关闭浏览器，请重试。');
      });
    }
  }

  /** @param {Page} page @param {string} path */
  async goto(page, path) {
    const response = await page.goto(new URL(path, this.origin).href, {
      waitUntil: 'domcontentloaded',
      timeout: 25_000,
    }).catch(() => null);
    if (!response?.ok() || new URL(page.url()).origin !== this.origin) {
      throw new DouyinLoginError('navigation', '无法打开抖音页面。');
    }
  }

  /** @param {Page} page @param {BrowserContext} context @param {Account} account */
  async captureReadSession(page, context, account) {
    // Chrome may also hold page-only cookies that cannot be sent in an HTTP header.
    // Keep login cookies subject to full validation before saving the session.
    const cookies = (await context.cookies(this.origin)).filter(cookie => isLoginCookie(cookie) || hasHttpCookiePair(cookie));
    if (!cookies.some(isLoginCookie)) return null;
    const userAgent = await page.evaluate(() => navigator.userAgent);
    try {
      return asReadSession({ version: 1, account, cookies, userAgent });
    } catch {
      throw new DouyinLoginError('session', '抖音扫码后未能建立查询会话，请重新运行 auth login。');
    }
  }

  get readSessionFile() {
    return accountSessionFile(this.directory, this.accountId);
  }

  /** @param {DouyinReadSession} session */
  async save(session) {
    if (this.accountId !== undefined && this.accountId !== session.account.id) {
      throw new DouyinLoginError('session', '抖音凭证与所选账号不一致。');
    }
    await saveSession(accountSessionFile(this.directory, session.account.id), session);
    return { platform: 'douyin', status: 'authenticated', account: session.account };
  }

  /** @param {ShowQr | undefined} showQr @param {{signal?: AbortSignal}} [options] */
  async login(showQr, { signal } = {}) {
    signal?.throwIfAborted();
    // The QR image is shared by scans on this platform, but never by separate accounts' saved sessions.
    const claim = await claimProcess(join(this.directory, 'login-process'), '此设备已有抖音登录正在进行。');
    try {
      const session = await this.scanLoginQr(showQr, signal);
      signal?.throwIfAborted();
      if (!session.account.unique_id) {
        const timeout = AbortSignal.timeout(3_000);
        try {
          session.account = await this.withReader(session, async (_reader, identity) => identity.account,
            signal ? AbortSignal.any([timeout, signal]) : timeout);
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof DouyinIdentityMismatch) throw error;
          if (readSessionExpired(error)) throw new DouyinAccountError('expired', expiredMessage);
          // The public handle is optional when the self-profile request is unavailable.
        }
      }
      signal?.throwIfAborted();
      return (await this.save(session)).account;
    } finally {
      await claim.release();
    }
  }

  /** @param {ShowQr | undefined} showQr @param {AbortSignal | undefined} signal */
  async scanLoginQr(showQr, signal) {
    const qrPath = join(this.directory, 'douyin-qr.png');
    return this.withBrowser(async (page, context) => {
      try {
        await rm(qrPath, { force: true });
        await this.goto(page, '/');
        const qr = page.locator(qrSelector).filter({ visible: true }).first();
        const verification = page.locator(verificationSelector).filter({ visible: true }).first();
        const verificationDialog = page.locator('#uc-second-verify').filter({ visible: true }).first();
        let previous;
        let lastVerifying = false;
        let waitingForQr = false;
        let prompted = false;
        let announced = false;
        const qrDeadline = performance.now() + 30_000;
        const deadline = performance.now() + 5 * 60_000;
        while (performance.now() < deadline) {
          signal?.throwIfAborted();
          if (page.isClosed()) throw new DouyinLoginError('interrupted', '抖音登录浏览器已关闭，请重新运行 auth login。');
          try {
            const verifying = await verificationDialog.isVisible();
            const identity = await readIdentity(page);
            if (!verifying && identity.account) {
              const signedIn = await this.captureReadSession(page, context, identity.account);
              if (signedIn) return signedIn;
            }
            const activeQr = verifying ? verification : qr;
            const activeDialog = verifying ? verificationDialog : page.locator('#douyin_login_comp_scan_code');
            const refresh = activeDialog.getByText(/点击刷新|刷新二维码|^刷新$/).filter({ visible: true }).first();
            const expired = await refresh.isVisible();
            if (lastVerifying !== verifying || expired) {
              if (!waitingForQr) showQr?.(qrPath, null, verifying);
              waitingForQr = true;
              if (lastVerifying !== verifying) previous = undefined;
              lastVerifying = verifying;
            }
            if (expired) {
              await refresh.click({ timeout: 1_500 });
            } else if (await activeQr.isVisible()) {
              const loaded = await activeQr.evaluate((element) =>
                element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0,
              undefined, { timeout: 1_000 }).catch(() => false);
              const image = loaded ? await activeQr.screenshot({ timeout: 2_000 }).catch(() => null) : null;
              if (image && !previous?.equals(image)) {
                await savePrivateQr(qrPath, image);
                showQr?.(qrPath, image, verifying);
                waitingForQr = false;
                announced = true;
                previous = image;
              }
            } else if (!announced && !prompted && await signInButton(page).isVisible()) {
              await signInButton(page).click({ timeout: 3_000 });
              prompted = true;
            }
          } catch (error) {
            signal?.throwIfAborted();
            if (page.isClosed()) throw new DouyinLoginError('interrupted', '抖音登录浏览器已关闭，请重新运行 auth login。');
            if (!navigationInterrupted(error)) throw error;
          }
          if (!announced && performance.now() >= qrDeadline) {
            throw new DouyinLoginError('qr', '抖音页面未显示登录二维码，请重新运行 auth login。');
          }
          await wait(500, undefined, { signal });
        }
        signal?.throwIfAborted();
        throw new DouyinLoginError('timeout', '抖音扫码未完成，请重新运行 auth login。');
      } finally {
        await rm(qrPath, { force: true });
      }
    }, signal);
  }

  async loadReadSession() {
    return readAccountSession(this.directory, this.accountId, asReadSession);
  }

  /** @param {DouyinReadSession} session @returns {import('./folder-watch.js').WatchSession} */
  watchSession(session) {
    const cookies = JSON.stringify(session.cookies);
    return {
      accountId: session.account.id,
      isCurrent: async () => {
        const current = await this.loadReadSession();
        return current?.account.id === session.account.id && current.userAgent === session.userAgent &&
          JSON.stringify(current.cookies) === cookies;
      },
      confirm: async (signal) => {
        try {
          return await this.withReader(session, async () => true, signal);
        } catch (error) {
          if (readSessionExpired(error)) return false;
          throw error;
        }
      },
      favoriteFolder: (folderId, signal) => this.withReader(
        session, (reader) => reader.favoriteFolder(folderId),
        AbortSignal.any([signal, AbortSignal.timeout(favoriteWatchTimeoutMs)]),
      ),
      isExpired: readSessionExpired,
    };
  }

  /** @param {AbortSignal} [signal] */
  async status(signal) {
    const session = await this.loadReadSession();
    if (!session) return { status: 'not_logged_in', account: null };
    try {
      return await this.withReader(session, async (_reader, identity) => ({
        status: 'authenticated',
        account: identity.account,
      }), signal);
    } catch (error) {
      if (readSessionExpired(error)) return { status: 'expired', account: session.account };
      throw error;
    }
  }

  /**
   * @template T
   * @param {DouyinReadSession} session
   * @param {(reader: DouyinReader, identity: Awaited<ReturnType<DouyinReader['identity']>>) => Promise<T>} work
   * @param {AbortSignal} [signal]
   */
  async withReader(session, work, signal) {
    signal?.throwIfAborted();
    const connection = await this.openDouyinReadSession(session);
    try {
      const reader = new DouyinReader(connection.request, signal);
      return await work(reader, await reader.identity(session.account));
    } finally {
      await connection.close?.();
    }
  }

  /**
   * @template T
   * @param {(reader: DouyinReader, identity: Awaited<ReturnType<DouyinReader['identity']>>) => Promise<T>} work
   * @param {AbortSignal} [signal]
   */
  async readAccountData(work, signal) {
    const session = await this.loadReadSession();
    if (!session) throw new DouyinAccountError('not_logged_in', '抖音还未登录，请运行 auth login。');
    try {
      return await this.withReader(session, work, signal);
    } catch (error) {
      if (readSessionExpired(error)) throw new DouyinAccountError('expired', expiredMessage);
      throw error;
    }
  }

  /** @param {AbortSignal} [signal] */
  async folders(signal) {
    return this.readAccountData((reader) => reader.folders(), signal);
  }

  /** @param {string} folderId @param {AbortSignal} [signal] */
  async favoriteItems(folderId, signal) {
    return this.readAccountData((reader) => reader.favoriteItems(folderId), signal);
  }

  /** @param {string} folderName @param {AbortSignal} [signal] */
  async favoriteItemsByName(folderName, signal) {
    return this.readAccountData((reader) => reader.favoriteItemsByName(folderName), signal);
  }
}
