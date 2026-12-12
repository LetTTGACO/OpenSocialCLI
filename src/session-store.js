import { CommandError } from './command-error.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** @param {string} path */
export async function readSession(path) {
  const text = await readFile(path, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (text === null) return null;
  try {
    return /** @type {unknown} */ (JSON.parse(text));
  } catch {
    throw new CommandError('AUTH_REQUIRED', '本机会话文件无法读取。请重新运行 auth login。');
  }
}

/** @param {string} path @param {object} session */
export async function saveSession(path, session) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const pending = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(pending, JSON.stringify(session), { flag: 'wx', mode: 0o600 });
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

/** @param {string} directory @param {string | undefined} id */
export function accountSessionFile(directory, id) {
  if (!id || !/^\d+$/.test(id)) throw new CommandError('INVALID_ARGUMENT', '请选择有效的本机账号。');
  return join(directory, 'profiles', id + '.json');
}

/** @template {{account: {id: string, name: string}}} T
 * @param {string} directory @param {string | undefined} accountId @param {(input: unknown) => T} parse */
export async function readAccountSession(directory, accountId, parse) {
  const stored = await readSession(accountSessionFile(directory, accountId));
  if (stored === null) return null;
  const session = parse(stored);
  if (session.account.id !== accountId) throw new CommandError('AUTH_REQUIRED', '凭证与所选账号不一致，请重新扫码登录。');
  return session;
}
