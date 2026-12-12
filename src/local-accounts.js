import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { asBilibiliSession, Bilibili } from './bilibili.js';
import { BilibiliUser } from './bilibili-user.js';
import { asReadSession } from './douyin-reader.js';
import { accountSessionFile, readAccountSession } from './session-store.js';

/** @typedef {import('./watch-config.js').Platform} Platform */
/** @typedef {{platform: Platform, id: string, name: string, unique_id?: string}} LocalAccount */

/** @param {string} home @param {Platform} platform @param {string | undefined} origin */
function accountDirectory(home, platform, origin) {
  return join(home, 'accounts', origin ? platform + '-fixture' : platform);
}

/** @param {string} home @param {string} [testOrigin] @param {string} [accountId] */
export function localBilibili(home, testOrigin, accountId) {
  return new BilibiliUser(new Bilibili(testOrigin), accountDirectory(home, 'bilibili', testOrigin), accountId);
}

/** @param {string} home @param {string} [testOrigin] @param {string} [executablePath] @param {string} [accountId] */
export async function localDouyin(home, testOrigin, executablePath, accountId) {
  const { Douyin } = await import('./douyin.js');
  const { openDouyinReadSession, openFixtureReadSession } = await import('./douyin-transport.js');
  return new Douyin({
    directory: accountDirectory(home, 'douyin', testOrigin),
    accountId,
    testOrigin,
    executablePath,
    openDouyinReadSession: testOrigin ? openFixtureReadSession(testOrigin) : openDouyinReadSession,
  });
}

/** @param {string} home @param {Partial<Record<Platform, string | undefined>>} [origins] @returns {Promise<LocalAccount[]>} */
export async function listLocalAccounts(home, origins = {}) {
  /** @type {LocalAccount[]} */
  const accounts = [];
  for (const platform of /** @type {const} */ (['douyin', 'bilibili'])) {
    const directory = accountDirectory(home, platform, origins[platform]);
    const entries = await readdir(join(directory, 'profiles'), { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      const match = /^(\d+)\.json$/.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      if (platform === 'douyin') {
        const session = await readAccountSession(directory, match[1], asReadSession);
        if (session) accounts.push({ platform, ...session.account });
      } else {
        const session = await readAccountSession(directory, match[1], asBilibiliSession);
        if (session) accounts.push({ platform, id: session.account.id, name: session.account.name });
      }
    }
  }
  return accounts.sort((a, b) => a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
}

/** @param {string} home @param {Platform} platform @param {string | undefined} origin @param {string} id */
export async function removeLocalAccount(home, platform, origin, id) {
  await rm(accountSessionFile(accountDirectory(home, platform, origin), id), { force: true });
}
