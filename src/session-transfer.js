import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { BilibiliUser, notLoggedIn } from './bilibili-user.js';
import { asBilibiliSession, BilibiliError, expiredSession } from './bilibili.js';
import { CommandError } from './command-error.js';
import { asReadSession, expiredMessage } from './douyin-reader.js';
import { saveSession } from './session-store.js';
import { localBilibili, localDouyin } from './local-accounts.js';

/** @typedef {BilibiliUser | import('./douyin.js').Douyin} LocalUser */

const maxTransferBytes = 4 * 1024 * 1024;

/** @param {number} bytes */
function checkTransferSize(bytes) {
  if (bytes > maxTransferBytes) throw new CommandError('INVALID_ARGUMENT', '凭证 JSON 超过 4 MiB。');
}

function invalidFile() {
  return new CommandError('INVALID_ARGUMENT', '凭证 JSON 无效，请使用 auth export 生成的文件。');
}

/** @template T @param {(value: unknown) => T} parse @param {unknown} value */
function importedCredential(parse, value) {
  try {
    return parse(value);
  } catch {
    throw invalidFile();
  }
}

// Resolve the parent even when the user is exporting into a directory that does not exist yet.
/** @param {string} directory @returns {Promise<string>} */
async function canonicalDirectory(directory) {
  try {
    return await realpath(directory);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return join(await canonicalDirectory(dirname(directory)), basename(directory));
  }
}

/** @param {LocalUser} user @param {string} output */
async function resolveExportFile(user, output) {
  const home = await canonicalDirectory(dirname(dirname(resolve(user.directory))));
  const parent = await canonicalDirectory(dirname(resolve(output)));
  const target = join(parent, basename(output));
  for (const name of ['accounts', 'client', 'watch']) {
    const state = join(home, name);
    const inside = relative(await canonicalDirectory(state), target);
    if (target === state || inside === '' || (inside !== '..' && !inside.startsWith('..' + sep) && !inside.startsWith(sep))) {
      throw new CommandError('INVALID_ARGUMENT', '请选择本机账号、设置和监听目录之外的导出文件。');
    }
  }
  return target;
}

/** @param {string} input */
async function readTransfer(input) {
  const stream = input === '-' ? process.stdin : createReadStream(input);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      checkTransferSize(size);
      chunks.push(chunk);
    }
    return /** @type {unknown} */ (JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch (error) {
    if (error instanceof CommandError) throw error;
    if (error instanceof SyntaxError) throw invalidFile();
    throw new CommandError('INVALID_ARGUMENT', '无法读取凭证输入，请检查文件或管道。');
  }
}

/** @param {BilibiliUser} user @param {import('./bilibili.js').Session} session */
async function confirmBilibiliAccount(user, session) {
  const account = await user.bilibili.account(session.cookie);
  if (!account) throw new BilibiliError('expired', expiredSession);
  if (account.id !== session.account.id) throw new BilibiliError('account_mismatch', 'B 站凭证与声明的账号不一致。');
  return account;
}

/** @param {import('./douyin.js').Douyin} user @param {import('./douyin-reader.js').DouyinReadSession} session
 * @param {boolean} checkFolders */
async function confirmDouyinAccount(user, session, checkFolders) {
  try {
    return await user.withReader(session, async (reader, { account }) => {
      if (checkFolders) await reader.folders();
      return account;
    });
  } catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 401) {
      throw new CommandError('SESSION_EXPIRED', expiredMessage);
    }
    throw error;
  }
}

/** @param {LocalUser} user @param {string} output */
export async function exportSession(user, output) {
  const isBilibili = user instanceof BilibiliUser;
  const platform = isBilibili ? 'bilibili' : 'douyin';
  const fixture = Boolean(isBilibili ? user.bilibili.testOrigin : user.testOrigin);
  let session;
  if (user instanceof BilibiliUser) {
    const current = await user.loadSession();
    if (!current) throw new BilibiliError('not_logged_in', notLoggedIn);
    const account = await confirmBilibiliAccount(user, current);
    session = { account, cookie: current.cookie };
  } else {
    const current = await user.loadReadSession();
    if (!current) throw new CommandError('AUTH_REQUIRED', '抖音还未登录，请运行 auth login。');
    const account = await confirmDouyinAccount(user, current, false);
    session = { ...current, account };
  }
  await writeTransfer(user, output, { version: 1, platform, fixture, session });
}

/** @param {import('./douyin.js').Douyin} user @param {string} output @param {AbortSignal} signal */
export async function exportGuestSession(user, output, signal) {
  const { captureGuestSession } = await import('./douyin-guest.js');
  const session = await captureGuestSession(user, signal);
  signal.throwIfAborted();
  await writeTransfer(user, output, {
    version: 1, platform: 'douyin', access: 'guest', fixture: Boolean(user.testOrigin), session,
  });
}

/** @param {LocalUser} user @param {string} output @param {object} transfer */
async function writeTransfer(user, output, transfer) {
  const json = JSON.stringify(transfer) + '\n';
  checkTransferSize(Buffer.byteLength(json));
  if (output === '-') {
    await new Promise((resolve, reject) => {
      const failed = () => reject(new CommandError('INVALID_ARGUMENT', '凭证管道写入失败，请检查接收端后重试。'));
      process.stdout.once('error', failed);
      process.stdout.write(json, (error) => {
        // The stream emits its error after invoking the write callback.
        if (error) return failed();
        process.stdout.removeListener('error', failed);
        resolve(undefined);
      });
    });
    return;
  }
  await saveSession(await resolveExportFile(user, output), transfer);
}

/**
 * @param {string} home @param {Partial<Record<'bilibili' | 'douyin', string | undefined>>} origins
 * @param {string} input
 */
export async function importLocalSession(home, origins, input) {
  const transfer = await readTransfer(input);
  if (!transfer || typeof transfer !== 'object' || !('version' in transfer) || transfer.version !== 1 ||
      !('session' in transfer) || !('platform' in transfer) ||
      (transfer.platform !== 'bilibili' && transfer.platform !== 'douyin') ||
      !('fixture' in transfer) || typeof transfer.fixture !== 'boolean') throw invalidFile();
  const origin = origins[transfer.platform];
  if (transfer.fixture !== Boolean(origin)) {
    throw new CommandError('INVALID_ARGUMENT', '凭证与运行环境不匹配。');
  }
  if ('access' in transfer) {
    if (transfer.access !== 'guest' || transfer.platform !== 'douyin') throw invalidFile();
    const { asGuestSession, guestSessionFile } = await import('./douyin-guest.js');
    const client = await localDouyin(home, origin);
    const session = asGuestSession(transfer.session, client.origin);
    await saveSession(guestSessionFile(client), session);
    return { platform: 'douyin', access: 'guest', status: 'imported' };
  }
  if (transfer.platform === 'bilibili') {
    const session = importedCredential(asBilibiliSession, transfer.session);
    const user = localBilibili(home, origin);
    const account = await confirmBilibiliAccount(user, session);
    await user.bilibili.folders(session.cookie, account.id);
    return user.save({ account, cookie: session.cookie });
  }
  const session = importedCredential(asReadSession, transfer.session);
  const user = await localDouyin(home, origin);
  const account = await confirmDouyinAccount(user, session, true);
  return user.save({ ...session, account });
}
