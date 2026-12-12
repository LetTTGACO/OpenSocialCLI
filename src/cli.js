#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import encodeQR from 'qr';
import { douyinTerminalQr } from './douyin-terminal-qr.js';
import { listLocalAccounts, localBilibili, localDouyin, removeLocalAccount } from './local-accounts.js';
import { accountLabel, choose, loginPlatform, publicId, selectAccount } from './account-prompt.js';
import { changeAccounts, defaultAccount, preferenceFile, saveDefault } from './client-config.js';
import { CommandError } from './command-error.js';
import { FolderSelectionError } from './folder-selection.js';

/** @typedef {import('./bilibili-user.js').BilibiliQuery} BilibiliQuery */

const usage = `用法：opensocial <命令> [选项]

  version | --version                    查看版本
  auth login [--platform douyin|bilibili]  选择平台扫码，添加账号或更新同一账号的凭证
  auth list                              列出本机账号及默认账号
  auth status                            查看账号登录状态
  auth logout                            确认并退出本机账号
  auth export --output <文件或 ->         导出所选账号的凭证
  auth export --guest --platform douyin --output <文件或 ->  获取并导出抖音游客凭证
  auth import --input <文件或 ->          导入账号或游客凭证
  config set account <账号>              设置全局默认账号
  config unset account | config show     清除或查看默认账号
  user favorites folders                 列出收藏夹
  user favorites list --folder-id <ID>   按收藏夹 ID 查询作品
  user favorites list --folder-name <名> 按完整名称查询收藏夹
  watch status [--all-platforms]         查看所选账号或全部订阅状态
  watch run-now [--subscription-id <ID>]  让监听进程扫描全部已启用订阅或指定订阅
  server --config <订阅配置 JSON>        启动本机监听

  --account <昵称或ID>  为本次查询、退出或导出选择账号，同名时可用 平台:ID
  --json-errors    在标准错误输出结构化错误
`;

/** @typedef {import('./local-accounts.js').LocalAccount} LocalAccount */
/** @param {LocalAccount} account */
function publicAccount(account) {
  return { platform: account.platform, name: account.name, id: publicId(account) };
}

/** @param {object} result */
function print(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

/** @param {'bilibili'|'douyin'} platform
 * @param {{status: string, account: {id: string, name: string, unique_id?: string} | null}} result
 * @param {boolean} [showBinding] */
function printAuth(platform, result, showBinding = false) {
  const account = result.account;
  if (!process.stdout.isTTY || !account) return print({ platform, status: result.status, account });
  const state = result.status === 'expired' ? '需要重新扫码' : '已登录';
  process.stdout.write(`${accountLabel({ ...account, platform })}  ${state}\n`);
  if (showBinding) process.stdout.write(`订阅配置 account_id：${account.id}\n`);
}

/** @param {'bilibili' | 'douyin'} platform */
function testOrigin(platform) {
  const configured = process.env[`OPENSOCIAL_${platform.toUpperCase()}_TEST_ORIGIN`];
  if (!configured) return undefined;
  const isLoopbackOrigin = /^http:\/\/127\.0\.0\.1:\d+$/.test(configured);
  if (!isLoopbackOrigin || !process.env.OPENSOCIAL_HOME) {
    throw new CommandError('CONFIG_ERROR', '测试平台需要本地监听地址和独立的 OPENSOCIAL_HOME。');
  }
  return configured;
}

/** @param {string} url */
function printBilibiliQr(url) {
  const qr = encodeQR(url, 'ascii', { border: 4 });
  process.stderr.write(`用哔哩哔哩 App 扫码并确认登录。\n\x1b[97;40m${qr}\x1b[0m\n`);
}

/** @param {string} command @param {string} [folderId] @param {string} [folderName] @returns {BilibiliQuery} */
function accountQuery(command, folderId, folderName) {
  if (command === 'auth status') return { kind: 'status' };
  if (command === 'user favorites folders') return { kind: 'folders' };
  if (command === 'user favorites list' && folderId) return { kind: 'favorite-items', folderId };
  if (command === 'user favorites list' && folderName !== undefined) return { kind: 'favorite-items-by-name', folderName };
  throw new CommandError('INVALID_ARGUMENT', usage);
}

/** @param {import('./douyin.js').Douyin} douyin @param {string} command @param {string} [folderId] @param {string} [folderName] */
async function douyinCommand(douyin, command, folderId, folderName) {
  const platform = 'douyin';
  if (command === 'auth login') {
    const controller = new AbortController();
    const cancel = () => controller.abort(new CommandError('AUTH_REQUIRED', '已取消抖音登录。'));
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    const qr = douyinTerminalQr();
    let account;
    try {
      account = await douyin.login(qr.show, { signal: controller.signal });
    } finally {
      qr.close();
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
    printAuth(platform, { status: 'authenticated', account });
  } else if (command === 'auth status') {
    printAuth(platform, await douyin.status(), true);
  } else if (command === 'user favorites folders') {
    print({ platform, folders: await douyin.folders() });
  } else if (command === 'user favorites list' && folderId) {
    print({ platform, folder_id: folderId, items: await douyin.favoriteItems(folderId) });
  } else if (command === 'user favorites list' && folderName !== undefined) {
    print({ platform, ...await douyin.favoriteItemsByName(folderName) });
  } else {
    throw new CommandError('INVALID_ARGUMENT', usage);
  }
}

const args = process.argv.slice(2);

function parseCommandArguments() {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
        platform: { type: 'string' },
        'folder-id': { type: 'string' },
        'folder-name': { type: 'string' },
        input: { type: 'string' },
        output: { type: 'string' },
        'all-platforms': { type: 'boolean' },
        'subscription-id': { type: 'string', multiple: true },
        'json-errors': { type: 'boolean' },
        account: { type: 'string' },
        guest: { type: 'boolean' },
        config: { type: 'string' },
      },
    });
  } catch {
    throw new CommandError('INVALID_ARGUMENT', '参数无效。请运行 opensocial --help。');
  }
}

async function main() {
  const { positionals, values } = parseCommandArguments();
  const command = positionals.join(' ');
  const allPlatforms = values['all-platforms'];
  const subscriptionIds = values['subscription-id'];
  const folderName = values['folder-name'];
  if (folderName !== undefined && command !== 'user favorites list') {
    throw new CommandError('INVALID_ARGUMENT', '--folder-name 仅用于 user favorites list。');
  }
  if (allPlatforms && command !== 'watch status') {
    throw new CommandError('INVALID_ARGUMENT', '--all-platforms 仅用于 watch status。');
  }
  if (subscriptionIds && command !== 'watch run-now') {
    throw new CommandError('INVALID_ARGUMENT', '--subscription-id 仅用于 watch run-now。');
  }
  if (values.version || command === 'version') {
    const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof version !== 'string') throw new CommandError('CONFIG_ERROR', '无法读取 OpenSocialCLI 版本。');
    process.stdout.write(`${version}\n`);
    return;
  }
  if (values.help || !positionals.length) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  const folderId = values['folder-id'];
  const home = process.env.OPENSOCIAL_HOME || join(homedir(), '.opensocialcli');
  if ((values.input !== undefined && command !== 'auth import') || (values.output !== undefined && command !== 'auth export')) {
    throw new CommandError('INVALID_ARGUMENT', '--input 用于 auth import，--output 用于 auth export。');
  }
  if (values.guest) {
    if (command !== 'auth export' || values.platform !== 'douyin' || !values.output ||
        values.account !== undefined || folderId !== undefined || values.config !== undefined) {
      throw new CommandError('INVALID_ARGUMENT', '请使用 auth export --guest --platform douyin --output <文件或 ->，游客模式不指定账号。');
    }
    const { exportGuestSession } = await import('./session-transfer.js');
    const client = await localDouyin(home, testOrigin('douyin'), process.env.OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE);
    const controller = new AbortController();
    const cancel = () => controller.abort(new CommandError('INVALID_ARGUMENT', '已取消导出抖音游客凭证。'));
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      await exportGuestSession(client, values.output, controller.signal);
    } finally {
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
    return;
  }
  if (command === 'server') {
    if (values.platform !== undefined || values.account !== undefined || folderId !== undefined) {
      throw new CommandError('INVALID_ARGUMENT', usage);
    }
    const { startServer } = await import('./server.js');
    const { close, shutdownTimeoutMs } = await startServer({
      home, testOrigin: testOrigin('bilibili'), douyinTestOrigin: testOrigin('douyin'), config: values.config,
    });
    let stopping = false;
    /** @param {NodeJS.Signals} signal */
    const shutdown = (signal) => {
      const code = signal === 'SIGINT' ? 130 : 143;
      if (stopping) process.exit(code);
      stopping = true;
      const finish = () => process.exit(code);
      const deadline = setTimeout(finish, shutdownTimeoutMs);
      void close().finally(() => {
        clearTimeout(deadline);
        finish();
      });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    print({ status: 'running' });
    return;
  }
  if (values.config !== undefined) throw new CommandError('INVALID_ARGUMENT', '--config 用于 server。');
  if (values.platform !== undefined && command !== 'auth login') {
    throw new CommandError('INVALID_ARGUMENT', '--platform 用于 auth login 或 auth export --guest。');
  }
  const query = ['user favorites folders', 'user favorites list', 'auth status',
    'watch status', 'auth export', 'auth logout'].includes(command);
  if (values.account !== undefined && (!query || allPlatforms)) throw new CommandError('INVALID_ARGUMENT', '--account 仅用于单账号操作。');
  if (!query && folderId !== undefined) throw new CommandError('INVALID_ARGUMENT', usage);
  const origins = { bilibili: testOrigin('bilibili'), douyin: testOrigin('douyin') };
  if (command === 'watch run-now') {
    if (subscriptionIds && (subscriptionIds.length !== 1 || !subscriptionIds[0].trim())) {
      throw new CommandError('INVALID_ARGUMENT', '--subscription-id 必须指定一个非空订阅 ID。');
    }
    const { runWatchNow } = await import('./server.js');
    print(await runWatchNow({ home, testOrigin: origins.bilibili, douyinTestOrigin: origins.douyin }, subscriptionIds?.[0]));
    return;
  }
  const file = preferenceFile(home, origins);
  const list = () => listLocalAccounts(home, origins);
  if (positionals[0] === 'config') {
    if (command === 'config show') {
      const current = await defaultAccount(file, await list());
      print({ account: current && publicAccount(current) });
    } else if (command === 'config unset account') {
      await changeAccounts(file, () => saveDefault(file, null));
      print({ account: null });
    } else if (positionals.length === 4 && positionals[1] === 'set' && positionals[2] === 'account') {
      const target = await selectAccount(await list(), positionals[3]);
      await changeAccounts(file, async () => {
        const current = (await list()).find(a => a.platform === target.platform && a.id === target.id);
        if (!current) throw new CommandError('AUTH_REQUIRED', '该账号已退出。');
        await saveDefault(file, current);
        print({ account: publicAccount(current) });
      });
    } else throw new CommandError('INVALID_ARGUMENT', usage);
    return;
  }
  if (command === 'auth list') {
    const accounts = await list();
    const preferred = await defaultAccount(file, accounts);
    if (process.stdout.isTTY) {
      const lines = accounts.map(a => accountLabel(a) + (a === preferred ? ' ★ 默认' : ''));
      process.stdout.write((lines.join('\n') || '本机还未登录，请运行 opensocial auth login。') + '\n');
    } else print({ accounts: accounts.map(a => ({ ...publicAccount(a), default: a === preferred })) });
    return;
  }
  if (allPlatforms) {
    if (folderId !== undefined) throw new CommandError('INVALID_ARGUMENT', usage);
    const { readWatchStatus } = await import('./server.js');
    print(await readWatchStatus({ home, testOrigin: origins.bilibili, douyinTestOrigin: origins.douyin }));
    return;
  }
  if (!query && command !== 'auth login' && command !== 'auth import') throw new CommandError('INVALID_ARGUMENT', usage);
  if (command === 'user favorites list') {
    if (folderId !== undefined && folderName !== undefined) {
      throw new CommandError('INVALID_ARGUMENT', '--folder-id 和 --folder-name 不能同时使用。');
    }
    if (folderName !== undefined) {
      if (!folderName.trim()) throw new CommandError('INVALID_ARGUMENT', '请填写要查询的收藏夹名称。');
    } else if (!folderId || !/^\d+$/.test(folderId)) {
      throw new CommandError('INVALID_ARGUMENT', '请用 --folder-id <ID> 或 --folder-name <名称> 指定收藏夹。');
    }
  } else if (folderId !== undefined) {
    throw new CommandError('INVALID_ARGUMENT', '--folder-id 用于 user favorites list。');
  }
  if (command === 'auth import') {
    if (!values.input) throw new CommandError('INVALID_ARGUMENT', 'auth import 需要 --input。');
    const { importLocalSession } = await import('./session-transfer.js');
    print(await importLocalSession(home, origins, values.input));
    return;
  }
  if (command === 'auth export' && !values.output) throw new CommandError('INVALID_ARGUMENT', 'auth export 需要 --output。');
  /** @type {LocalAccount | undefined} */
  let selected;
  if (query) {
    const accounts = await list();
    if (command === 'auth logout' && !accounts.length) {
      print({ status: 'not_logged_in' });
      return;
    }
    const preferred = command === 'auth logout' || values.account !== undefined ? null : await defaultAccount(file, accounts);
    selected = await selectAccount(accounts, values.account, preferred);
  }
  const platform = selected?.platform ?? await loginPlatform(values.platform);
  const origin = origins[platform];
  if (command === 'auth logout' && selected) {
    const target = selected;
    const confirm = await choose(`退出这台设备上的 ${accountLabel(target)}？`, ['取消', '确认退出'], '请在交互终端中确认退出账号。');
    if (confirm) {
      await changeAccounts(file, async () => {
        const preferred = await defaultAccount(file, await list());
        if (preferred?.platform === target.platform && preferred.id === target.id) await saveDefault(file, null);
        await removeLocalAccount(home, target.platform, origin, target.id);
      });
    }
    print({ ...publicAccount(target), status: confirm ? 'logged_out' : 'cancelled' });
    return;
  }
  if (command === 'watch status' && selected) {
    const { readWatchStatus } = await import('./server.js');
    print(await readWatchStatus({ home, platform, accountId: selected.id, testOrigin: origins.bilibili, douyinTestOrigin: origins.douyin }));
    return;
  }
  try {
    if (platform === 'douyin') {
      const user = await localDouyin(home, origin, process.env.OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE, selected?.id);
      if (command === 'auth export') {
        const { exportSession } = await import('./session-transfer.js');
        await exportSession(user, /** @type {string} */ (values.output));
      } else await douyinCommand(user, command, folderId, folderName);
    } else {
      const user = localBilibili(home, origin, selected?.id);
      if (command === 'auth login') printAuth(platform, await user.save(await user.bilibili.login(printBilibiliQr)));
      else if (command === 'auth export') {
        const { exportSession } = await import('./session-transfer.js');
        await exportSession(user, /** @type {string} */ (values.output));
      } else {
        const result = await user.read(accountQuery(command, folderId, folderName));
        if (result.status && result.account !== undefined) printAuth(platform, { status: result.status, account: result.account }, true);
        else print(result);
      }
    }
  } catch (error) {
    if (selected && error instanceof CommandError && error.errorCode === 'SESSION_EXPIRED') {
      throw new CommandError('SESSION_EXPIRED', `${accountLabel(selected)} 的会话已过期，请运行 opensocial auth login --platform ${platform} 并使用该账号扫码。`);
    }
    throw error;
  }
}

const optionsEnd = args.indexOf('--');
const jsonErrors = (optionsEnd === -1 ? args : args.slice(0, optionsEnd)).includes('--json-errors');

try {
  await main();
} catch (error) {
  const failure = error instanceof CommandError ? {
    code: error.errorCode,
    message: error.message,
    ...(error instanceof FolderSelectionError && error.folderIds.length ? { folder_ids: error.folderIds } : {}),
  }
    : { code: 'UNEXPECTED_ERROR', message: '命令执行失败。' };
  process.stderr.write(`${jsonErrors ? JSON.stringify(failure) : failure.message}\n`);
  process.exitCode = 1;
}
