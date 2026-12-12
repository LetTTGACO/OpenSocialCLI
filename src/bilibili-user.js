import { asBilibiliSession, BilibiliError, expiredSession } from './bilibili.js';
import { folderIdByName } from './folder-selection.js';
import { accountSessionFile, readAccountSession, saveSession } from './session-store.js';

/** @typedef {import('./bilibili.js').Bilibili} Bilibili */
/** @typedef {import('./bilibili.js').Session} Session */
/** @typedef {{ kind: 'status' | 'folders' } | { kind: 'favorite-items', folderId: string } | { kind: 'favorite-items-by-name', folderName: string }} BilibiliQuery */

const platform = 'bilibili';
export const notLoggedIn = 'B 站还未登录，请运行 auth login。';

export class BilibiliUser {
  /** @param {Bilibili} bilibili @param {string} directory @param {string} [accountId] */
  constructor(bilibili, directory, accountId) {
    this.bilibili = bilibili;
    this.directory = directory;
    this.accountId = accountId;
  }

  get sessionFile() {
    return accountSessionFile(this.directory, this.accountId);
  }

  /** @param {Session} session */
  async save(session) {
    if (this.accountId !== undefined && this.accountId !== session.account.id) {
      throw new BilibiliError('account_mismatch', 'B 站凭证与所选账号不一致。');
    }
    await saveSession(accountSessionFile(this.directory, session.account.id), session);
    return { platform, status: 'authenticated', account: session.account };
  }

  async loadSession() {
    return readAccountSession(this.directory, this.accountId, asBilibiliSession);
  }

  /** @param {Session} expected */
  async sessionIsCurrent(expected) {
    const current = await this.loadSession();
    return current?.account.id === expected.account.id && current.cookie === expected.cookie;
  }

  /** @param {Session} session @returns {import('./folder-watch.js').WatchSession} */
  watchSession(session) {
    return {
      accountId: session.account.id,
      isCurrent: () => this.sessionIsCurrent(session),
      confirm: async (signal) => (await this.bilibili.account(session.cookie, signal))?.id === session.account.id,
      favoriteFolder: (folderId, signal) => this.bilibili.favoriteFolder(session.cookie, folderId, signal),
      isExpired: (error) => error instanceof BilibiliError && error.code === 'expired',
    };
  }

  /** @param {BilibiliQuery} query */
  async read(query) {
    const session = await this.loadSession();
    const account = session ? await this.bilibili.account(session.cookie) : null;
    if (account && account.id !== session?.account.id) {
      throw new BilibiliError('account_mismatch', 'B 站会话与当前账号不一致，请重新运行 auth login。');
    }
    if (query.kind === 'status') {
      const status = account ? 'authenticated' : session ? 'expired' : 'not_logged_in';
      const cached = session?.account;
      return { platform, status, account: account ?? (cached ? { id: cached.id, name: cached.name } : null) };
    }
    if (!session) throw new BilibiliError('not_logged_in', notLoggedIn);
    if (!account) throw new BilibiliError('expired', expiredSession);
    if (query.kind === 'favorite-items' || query.kind === 'favorite-items-by-name') {
      const folderId = query.kind === 'favorite-items' ? query.folderId
        : folderIdByName(await this.bilibili.folders(session.cookie, account.id), query.folderName);
      return { platform, folder_id: folderId, items: await this.bilibili.favoriteItems(session.cookie, folderId) };
    }
    return { platform, folders: await this.bilibili.folders(session.cookie, account.id) };
  }
}
