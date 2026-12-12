import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CommandError } from './command-error.js';
import { Bilibili } from './bilibili.js';
import { DouyinOpenCli } from './douyin-open-cli.js';
import { FolderWatch, readSubscriptionStatus, watchShutdownTimeoutMs } from './folder-watch.js';
import { localBilibili, localDouyin } from './local-accounts.js';
import { saveSession } from './session-store.js';
import { readWatchConfig } from './watch-config.js';
import { claimProcess, liveClaim } from './process-claim.js';
import { requestWatchControl, startWatchControl, watchControlKey } from './watch-control.js';

/** @typedef {import('./watch-config.js').Platform} Platform */
/** @typedef {{ home: string, config?: string, testOrigin?: string, douyinTestOrigin?: string }} Settings */
/** @typedef {{ owner: string, runNow?: true, fixtures: Record<Platform, boolean>, subscriptions: ReturnType<FolderWatch['snapshot']> }} Snapshot */

/** @param {Settings} settings @param {Platform} platform */
function progressDirectory(settings, platform) {
  const fixture = platform === 'bilibili' ? settings.testOrigin : settings.douyinTestOrigin;
  return join(settings.home, 'watch', platform + (fixture ? '-fixture' : ''));
}

/** Session commits replace the file atomically. Checking the inode also detects an
 * identical session reinstalled after expiry or after a rapid switch away and back.
 * @param {FolderWatch} watch @param {string} file
 * @param {() => Promise<import('./folder-watch.js').WatchSession | null>} load */
function sessionUpdates(watch, file, load) {
  /** @type {string | undefined} */
  let previous;
  return async () => {
    try {
      const info = await stat(file, { bigint: true }).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      const stamp = info ? `${info.dev}:${info.ino}:${info.ctimeNs}` : 'absent';
      if (stamp !== previous) {
        watch.useSession(info ? await load() : null);
        previous = stamp;
      }
    } catch {
      watch.useSession(null);
      previous = undefined;
    }
  };
}

/** Drain every worker before releasing the exclusive claim, even if one write fails.
 * @param {FolderWatch[]} watches */
async function stopWatches(watches) {
  const results = await Promise.allSettled(watches.map((watch) => watch.stop()));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

/** @param {Settings} settings */
export async function startServer(settings) {
  const { home, config, testOrigin, douyinTestOrigin } = settings;
  const subscriptions = await readWatchConfig(config);
  const directory = join(home, 'watch');
  const claim = await claimProcess(join(directory, 'processes'), '此数据目录已有监听进程，或另一个监听进程正在启动。');
  /** @type {FolderWatch[]} */
  const watches = [];
  /** @type {Awaited<ReturnType<typeof startWatchControl>> | undefined} */
  let control;
  try {
    /** @type {Map<string, typeof subscriptions>} */
    const groups = new Map();
    for (const subscription of subscriptions) {
      const key = subscription.source === 'douyin-open-cli'
        ? 'douyin-open-cli:' + subscription.open_id : subscription.platform + ':' + subscription.account_id;
      const group = groups.get(key);
      if (group) group.push(subscription);
      else groups.set(key, [subscription]);
    }
    /** @type {Array<() => Promise<void>>} */
    const updates = [];
    for (const entries of groups.values()) {
      const { platform, account_id, open_id } = entries[0];
      const watch = await FolderWatch.load(entries, progressDirectory(settings, platform));
      watches.push(watch);
      if (entries[0].source === 'douyin-open-cli' && open_id) {
        watch.useSession(new DouyinOpenCli().watchSession(open_id));
      } else if (account_id === null && platform === 'douyin') {
        const { guestSessionFile, loadGuestWatchSession } = await import('./douyin-guest.js');
        const client = await localDouyin(home, douyinTestOrigin);
        updates.push(sessionUpdates(watch, guestSessionFile(client), () => loadGuestWatchSession(client)));
      } else if (account_id === null) {
        const bilibili = new Bilibili(testOrigin);
        watch.useSession({
          accountId: null,
          isCurrent: async () => true,
          confirm: async () => true,
          favoriteFolder: (folderId, signal) => bilibili.favoriteFolder(undefined, folderId, signal),
          isExpired: () => false,
        });
      } else if (platform === 'bilibili') {
        const user = localBilibili(home, testOrigin, account_id);
        updates.push(sessionUpdates(watch, user.sessionFile, async () => {
          const session = await user.loadSession();
          return session && { ...user.watchSession(session), accountName: session.account.name };
        }));
      } else {
        const user = await localDouyin(home, douyinTestOrigin, undefined, account_id);
        updates.push(sessionUpdates(watch, user.readSessionFile, async () => {
          const session = await user.loadReadSession();
          return session && { ...user.watchSession(session), accountName: session.account.name, publicId: session.account.unique_id };
        }));
      }
    }

    const workers = new Map(watches.flatMap(({ subscriptions }) => subscriptions.map((worker) =>
      /** @type {const} */ ([watchControlKey(worker.subscription.id), worker]))));
    let closing = false;
    const runningControl = control = await startWatchControl(directory, claim.name, (key) =>
      closing ? 'stopping' : workers.get(key)?.requestScan() ?? 'not_found');
    let lastSnapshot = '';
    const publish = async () => {
      /** @type {Snapshot} */
      const snapshot = {
        owner: claim.name, runNow: true,
        fixtures: { bilibili: Boolean(testOrigin), douyin: Boolean(douyinTestOrigin) },
        subscriptions: watches.flatMap((watch) => watch.snapshot()),
      };
      const json = JSON.stringify(snapshot);
      if (json !== lastSnapshot) {
        await saveSession(join(directory, 'status.json'), snapshot);
        lastSnapshot = json;
      }
    };
    const update = async () => {
      await Promise.all(updates.map((refresh) => refresh()));
      if (!closing) await runningControl.poll().catch(() => {});
      await publish();
    };
    await update();
    /** @type {Promise<void> | undefined} */
    let updating;
    const timer = setInterval(() => {
      // Retry transient status-write failures. Polls never overlap or accumulate.
      if (!updating) updating = update().catch(() => {}).finally(() => { updating = undefined; });
    }, 125);
    return {
      shutdownTimeoutMs: watchShutdownTimeoutMs,
      async close() {
        closing = true;
        clearInterval(timer);
        try {
          await updating;
          await stopWatches(watches);
          await publish();
        } finally {
          try {
            await runningControl.close();
          } finally {
            await claim.release();
          }
        }
      },
    };
  } catch (error) {
    try {
      await control?.close();
    } finally {
      try {
        await stopWatches(watches);
      } finally {
        await claim.release();
      }
    }
    throw error;
  }
}

/** @param {Settings} settings @param {string} [id] */
export async function runWatchNow(settings, id) {
  const directory = join(settings.home, 'watch');
  const notFound = '未找到此订阅，请用 watch status --all-platforms 核对订阅 ID。';
  const snapshot = await loadSnapshot(join(directory, 'status.json'));
  if (!snapshot || !await liveClaim(join(directory, 'processes'), snapshot.owner)) {
    throw new CommandError('CONFIG_ERROR', '此数据目录没有正在运行的监听进程。');
  }
  if (snapshot.runNow !== true) {
    throw new CommandError('CONFIG_ERROR', '正在运行的监听进程不支持 watch run-now，请更新并重启监听进程。');
  }
  const subscriptions = snapshot.subscriptions.map(({ descriptor }) => descriptor).filter(({ platform }) => {
    const fixture = platform === 'bilibili' ? settings.testOrigin : settings.douyinTestOrigin;
    return snapshot.fixtures[platform] === Boolean(fixture);
  });
  /** @param {string} subscriptionId */
  const request = (subscriptionId) => requestWatchControl(directory, snapshot.owner, subscriptionId).catch(() => 'unavailable');
  if (id === undefined) {
    return {
      subscriptions: await Promise.all(subscriptions.map(async ({ id, enabled }) => ({
        subscription_id: id,
        status: enabled ? await request(id) : 'paused',
      }))),
    };
  }
  const subscription = subscriptions.find((entry) => entry.id === id);
  if (!subscription) {
    throw new CommandError('CONFIG_ERROR', notFound);
  }
  const status = await request(id);
  switch (status) {
    case 'scheduled':
    case 'coalesced':
      return { subscription_id: id, status };
    case 'paused':
      throw new CommandError('CONFIG_ERROR', '该订阅已暂停，请先启用订阅。');
    case 'waiting_for_guest':
      throw new CommandError('AUTH_REQUIRED', '该订阅正在等待抖音游客凭证，请用 auth import 导入有效的游客凭证。');
    case 'waiting_for_account':
      if (subscription.source === 'douyin-open-cli') {
        throw new CommandError('AUTH_REQUIRED', '该订阅正在等待官方 CLI 授权，请运行 douyin-open-cli auth status 核对 open_id 和授权状态。');
      }
      throw new CommandError('AUTH_REQUIRED', '该订阅正在等待账号恢复，请重新登录或导入对应账号的凭证。');
    case 'not_found':
      throw new CommandError('CONFIG_ERROR', notFound);
    case 'unavailable':
      throw new CommandError('CONFIG_ERROR', '无法联系监听进程，请用 watch status --all-platforms 核对运行状态。');
    default:
      throw new CommandError('CONFIG_ERROR', '监听进程暂时无法接收手动扫描请求。');
  }
}

/** @param {string} path @returns {Promise<Snapshot | null>} */
async function loadSnapshot(path) {
  try {
    const data = await readFile(path, 'utf8');
    const snapshot = /** @type {Snapshot} */ (JSON.parse(data));
    if (typeof snapshot?.owner !== 'string' || !snapshot.fixtures || !Array.isArray(snapshot.subscriptions)) throw new Error();
    return snapshot;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new CommandError('CONFIG_ERROR', '无法读取本机监听状态。');
  }
}

/** @param {Settings & { platform?: Platform, accountId?: string }} settings */
export async function readWatchStatus(settings) {
  const directory = join(settings.home, 'watch');
  const snapshot = await loadSnapshot(join(directory, 'status.json'));
  const running = snapshot && await liveClaim(join(directory, 'processes'), snapshot.owner);
  const process_status = running ? 'running' : snapshot ? 'stopped' : 'never_started';
  /** @param {Platform} platform */
  const read = async (platform) => {
    const origin = platform === 'bilibili' ? settings.testOrigin : settings.douyinTestOrigin;
    const rows = snapshot?.fixtures[platform] === Boolean(origin)
      ? snapshot.subscriptions.filter(({ descriptor }) => descriptor.platform === platform) : [];
    const currentRows = rows.filter(({ descriptor }) => !settings.accountId || descriptor.account_id === settings.accountId);
    const subscriptions = await Promise.all(currentRows.map(async ({ descriptor, result }) => {
      try {
        // Read the authoritative scan/delivery commit even between manifest updates.
        return await readSubscriptionStatus(descriptor, progressDirectory(settings, platform));
      } catch (error) {
        // A live worker can retain pending work in memory during a disk failure.
        if (running) return { ...result, reason: '暂时无法读取订阅进度，显示监听进程最近保存的状态。' };
        throw error;
      }
    }));
    return { platform, subscriptions };
  };
  if (settings.platform) return { process_status, ...await read(settings.platform) };
  return { process_status, platforms: await Promise.all([read('bilibili'), read('douyin')]) };
}
