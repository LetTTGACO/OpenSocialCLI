import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { claimProcess } from './process-claim.js';
import { CommandError } from './command-error.js';
import { readSession, saveSession } from './session-store.js';

/** @typedef {import('./local-accounts.js').LocalAccount} LocalAccount */
/** @param {string} home @param {{bilibili?:string, douyin?:string}} origins */
export function preferenceFile(home, origins) {
  const suffix = (origins.bilibili ? '-bilibili-fixture' : '') + (origins.douyin ? '-douyin-fixture' : '');
  return join(home, 'client', 'account' + suffix + '.json');
}

/** @param {string} file @param {LocalAccount[]} accounts */
export async function defaultAccount(file, accounts) {
  const saved = await readSession(file);
  if (saved === null) return null;
  if (typeof saved !== 'object' || !('platform' in saved) || (saved.platform !== 'bilibili' && saved.platform !== 'douyin') ||
      !('id' in saved) || typeof saved.id !== 'string') {
    throw new CommandError('CONFIG_ERROR', '默认账号配置损坏，请运行 config unset account。');
  }
  return accounts.find(a => a.platform === saved.platform && a.id === saved.id) ?? null;
}

/** @param {string} file @param {LocalAccount | null} account */
export async function saveDefault(file, account) {
  if (account) await saveSession(file, { platform: account.platform, id: account.id });
  else await rm(file, { force: true });
}

/** @template T @param {string} file @param {()=>Promise<T>} work */
export async function changeAccounts(file, work) {
  const claim = await claimProcess(file + '.lock', '账号设置正在更新，请重试。');
  try {
    return await work();
  } finally {
    await claim.release();
  }
}
