import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { CommandError } from './command-error.js';
import { saveSession } from './session-store.js';
import { maxWatchIntervalMs } from './watch-config.js';

/** @typedef {import('./watch-config.js').Subscription} Subscription */
/** @typedef {Subscription['platform']} Platform */
/** @typedef {{ id: string, url: string, title?: string, author?: string }} Item */
/** @typedef {{ accountId: string | null, accountName?: string, publicId?: string, expired?: boolean, isCurrent: (signal?: AbortSignal) => Promise<boolean>, confirm: (signal: AbortSignal) => Promise<boolean>, favoriteFolder: (folderId: string, signal: AbortSignal, since?: number) => Promise<{folderName: string | null, items: Item[], scannedThrough?: number}>, isExpired: (error: unknown) => boolean }} WatchSession */
/** @typedef {Pick<Subscription, 'id' | 'platform' | 'account_id' | 'folder_id' | 'source' | 'open_id'>} SubscriptionIdentity */
/** @typedef {{ session: WatchSession, controller: AbortController }} Activation */
/** @typedef {{ event_id: string, subscription_id: string, platform: Platform, folder_id: string, folder_name?: string | null, source?: 'douyin-open-cli', scope?: 'all_favorites', metadata?: Subscription['metadata'], discovered_at: string, item_id: string, url: string, title?: string, author?: string }} WatchEvent */
/** @typedef {{ event: WatchEvent, attempted_at: string | null }} PendingDelivery */
/** @typedef {{ status: 'succeeded' | 'failed', at: string, reason?: string }} ScanResult */
/** @typedef {{ status: 'delivered' | 'failed', at: string, event_id: string, http_status?: number, error?: 'network_error' | 'timeout' }} DeliveryResult */
/** @typedef {{ webhook_key: string, mode: 'configuration' } | { webhook_key: string, mode: 'retry', failures: number, at: string }} DeliveryDelay */
/** @typedef {{ result: DeliveryResult, retryAfter?: string | null }} DeliveryAttempt */
/** @typedef {{ version: 1, baseline_ready: boolean, official_scanned_through?: number, seen_item_ids: string[], pending: PendingDelivery[], last_scan: ScanResult | null, last_delivery: DeliveryResult | null, delivery_delay: DeliveryDelay | null }} WatchState */

const requestTimeoutMs = 10_000;
const firstRetryMs = 3_000;
const maxBackoffMs = 300_000;
const maxBackoffFailures = 8;
const latestRetryAt = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const dispatchBatchSize = 20;
const scanJitterMs = 20_000;
export const watchShutdownTimeoutMs = requestTimeoutMs + 2_000;

/** @param {unknown[]} values */
function digest(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/** @param {SubscriptionIdentity} subscription */
function subscriptionKey({ id, platform, account_id, folder_id, source, open_id }) {
  return source === 'douyin-open-cli' ? [id, platform, source, open_id] : [id, platform, account_id, folder_id];
}

/** @param {SubscriptionIdentity} subscription @param {Item} item @param {string} at @param {Pick<WatchEvent, 'folder_name' | 'metadata'>} context @returns {WatchEvent} */
function eventFor(subscription, item, at, context) {
  return {
    event_id: digest([...subscriptionKey(subscription), item.id]),
    subscription_id: subscription.id,
    platform: subscription.platform,
    folder_id: subscription.folder_id,
    ...(subscription.source ? { source: subscription.source, scope: /** @type {const} */ ('all_favorites') } : {}),
    folder_name: context.folder_name,
    metadata: context.metadata,
    discovered_at: at,
    item_id: item.id,
    url: item.url,
    ...(item.title === undefined ? {} : { title: item.title }),
    ...(item.author === undefined ? {} : { author: item.author }),
  };
}

/** @param {unknown} value */
function timestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
}

/** @param {string} path @param {SubscriptionIdentity} subscription @returns {Promise<WatchState>} */
async function loadState(path, subscription) {
  try {
    const contents = await readFile(path, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (contents === undefined) {
      return { version: 1, baseline_ready: false, seen_item_ids: [], pending: [], last_scan: null, last_delivery: null, delivery_delay: null };
    }
    const stored = /** @type {WatchState | null} */ (JSON.parse(contents));
    if (!stored || stored.version !== 1 || typeof stored.baseline_ready !== 'boolean' ||
      !Array.isArray(stored.seen_item_ids) || stored.seen_item_ids.some((id) => typeof id !== 'string') ||
      !Array.isArray(stored.pending)) throw new Error();
    const seen = new Set(stored.seen_item_ids);
    const pending = stored.pending.map((entry) => {
      const event = entry?.event;
      if (!event || !seen.has(event.item_id) || typeof event.url !== 'string' ||
        (event.folder_name != null && typeof event.folder_name !== 'string') ||
        (event.metadata !== undefined && (event.metadata === null || typeof event.metadata !== 'object' || Array.isArray(event.metadata))) ||
        (event.title !== undefined && typeof event.title !== 'string') ||
        (event.author !== undefined && typeof event.author !== 'string') ||
        !timestamp(event.discovered_at) || (entry.attempted_at !== null && !timestamp(entry.attempted_at)) ||
        event.platform !== subscription.platform || event.subscription_id !== subscription.id ||
        event.folder_id !== subscription.folder_id ||
        event.event_id !== digest([...subscriptionKey(subscription), event.item_id])) throw new Error();
      return {
        event: eventFor(subscription, { id: event.item_id, url: event.url, title: event.title, author: event.author }, event.discovered_at, event),
        attempted_at: entry.attempted_at,
      };
    });
    if (new Set(pending.map(({ event }) => event.event_id)).size !== pending.length ||
      (!stored.baseline_ready && seen.size)) throw new Error();
    const through = stored.official_scanned_through;
    if (through !== undefined && (!stored.baseline_ready || !Number.isSafeInteger(through) || through < 0)) throw new Error();
    const scan = stored.last_scan;
    if (scan !== null && (!scan || !['succeeded', 'failed'].includes(scan.status) || !timestamp(scan.at) ||
      (scan.reason !== undefined && (scan.status !== 'failed' || typeof scan.reason !== 'string')))) throw new Error();
    const delivery = stored.last_delivery;
    if (delivery !== null && (!delivery || !['delivered', 'failed'].includes(delivery.status) || !timestamp(delivery.at) ||
      typeof delivery.event_id !== 'string' || !/^[a-f\d]{64}$/.test(delivery.event_id) ||
      (delivery.http_status !== undefined && (!Number.isInteger(delivery.http_status) || delivery.http_status < 100 || delivery.http_status > 599)) ||
      (delivery.error !== undefined && !['network_error', 'timeout'].includes(delivery.error)))) throw new Error();
    const delay = stored.delivery_delay ?? null;
    if (delay !== null && (delivery?.status !== 'failed' || pending[0]?.event.event_id !== delivery.event_id ||
      typeof delay.webhook_key !== 'string' || !/^[a-f\d]{64}$/.test(delay.webhook_key) ||
      (delay.mode !== 'configuration' && (delay.mode !== 'retry' || !timestamp(delay.at) ||
        !Number.isSafeInteger(delay.failures) || delay.failures < 1 || delay.failures > maxBackoffFailures)))) throw new Error();
    return {
      version: 1,
      baseline_ready: stored.baseline_ready,
      ...(through === undefined ? {} : { official_scanned_through: through }),
      seen_item_ids: [...seen],
      pending,
      last_scan: scan ? { status: scan.status, at: scan.at, ...(scan.reason === undefined ? {} : { reason: scan.reason }) } : null,
      last_delivery: delivery ? {
        status: delivery.status, at: delivery.at, event_id: delivery.event_id,
        ...(delivery.http_status === undefined ? {} : { http_status: delivery.http_status }),
        ...(delivery.error === undefined ? {} : { error: delivery.error }),
      } : null,
      delivery_delay: delay,
    };
  } catch {
    throw new CommandError('CONFIG_ERROR', '无法读取 Server 保存的收藏夹订阅状态。');
  }
}

/** @param {Subscription['webhook']} webhook @param {WatchEvent} event @returns {Promise<DeliveryAttempt>} */
async function deliver(webhook, event) {
  const headers = new Headers(webhook.headers);
  headers.set('content-type', 'application/json');
  const signal = AbortSignal.timeout(requestTimeoutMs);
  try {
    const response = await fetch(webhook.url, {
      method: 'POST', headers, body: JSON.stringify(event), redirect: 'manual', signal,
    });
    await response.body?.cancel().catch(() => {});
    return {
      result: {
        status: response.ok ? 'delivered' : 'failed',
        at: new Date().toISOString(),
        event_id: event.event_id,
        http_status: response.status,
      },
      retryAfter: response.headers.get('retry-after'),
    };
  } catch {
    return { result: {
      status: 'failed',
      at: new Date().toISOString(),
      event_id: event.event_id,
      error: signal.aborted ? 'timeout' : 'network_error',
    } };
  }
}

/** @param {string | null | undefined} header @param {number} now */
function retryAfterMs(header, now) {
  if (!header) return 0;
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - now;
  return Number.isNaN(delay) ? 0 : Math.max(0, delay);
}

/** @param {number | undefined} code */
function configurationMessage(code) {
  const action = '修改 Server 订阅配置后重启。';
  if (code === 401 || code === 403) return `Webhook 授权失败（HTTP ${code}）。请检查授权请求头或 URL 中的授权信息。${action}`;
  if (code === 404) return `Webhook 地址未找到（HTTP 404）。请检查完整 URL。${action}`;
  return `Webhook 返回 HTTP ${code}。请检查接收端约定的 URL 和请求头。${action}`;
}

/** @param {number} timestampMs */
function beijingLogTime(timestampMs) {
  const offsetMs = 8 * 60 * 60_000;
  return new Date(timestampMs + offsetMs).toISOString().replace('Z', '+08:00');
}

class FolderSubscription {
  /** @param {Subscription} subscription @param {string} path @param {WatchState} state */
  constructor(subscription, path, state) {
    this.subscription = subscription;
    this.path = path;
    this.state = state;
    this.webhookKey = digest([subscription.webhook.url, Object.entries(subscription.webhook.headers).sort()]);
    this.cycleFailed = false;
    this.accountReady = false;
    this.stopping = false;
    /** @type {Promise<void> | undefined} */
    this.cycle = undefined;
    this.nextScanAt = 0;
    this.scanRequested = false;
    /** @type {Activation | undefined} */
    this.scanning = undefined;
    /** @type {Activation | undefined} */
    this.activation = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.wakeTimer = undefined;
    /** @type {{result: DeliveryResult, delay: DeliveryDelay | null} | undefined} */
    this.unsavedDelivery = undefined;
  }

  /** @param {'INFO' | 'WARN' | 'ERROR'} level @param {string} message @param {string | null | undefined} [folderName] */
  log(level, message, folderName = this.subscription.folder_name) {
    const { platform, id, folder_id } = this.subscription;
    const label = platform === 'douyin' ? '抖音' : 'B站';
    const line = `${beijingLogTime(Date.now())} ${level} ${label} ${id}「${folderName || folder_id}」 ${message}`;
    console.error(stripVTControlCharacters(line).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' '));
  }

  /** @param {WatchSession | null} session */
  useSession(session) {
    if (session) {
      this.accountName = session.accountName;
      this.publicId = session.publicId;
    }
    if (!this.subscription.enabled || this.stopping || this.activation?.session === (session ?? undefined)) return;
    this.activation?.controller.abort();
    this.activation = session ? { session, controller: new AbortController() } : undefined;
    this.accountReady = session?.accountId === null && !this.subscription.source;
    this.cycleFailed = false;
    this.nextScanAt = 0;
    this.scanRequested = false;
    clearTimeout(this.wakeTimer);
    if (this.activation && !this.cycle) this.schedule(0);
  }

  get waitingStatus() {
    return this.subscription.account_id === null && !this.subscription.source ? 'waiting_for_guest' : 'waiting_for_account';
  }

  get ready() {
    // A shared visitor session can expire while this subscription is sleeping.
    return this.accountReady && !this.activation?.session.expired;
  }

  /** @returns {import('./watch-control.js').RunNowStatus} */
  requestScan() {
    if (this.stopping) return 'stopping';
    if (!this.subscription.enabled) return 'paused';
    if (!this.activation || !this.ready) return this.waitingStatus;
    if (this.scanning === this.activation || this.scanRequested) return 'coalesced';
    this.scanRequested = true;
    if (!this.cycle) {
      clearTimeout(this.wakeTimer);
      this.schedule(0);
    }
    return 'scheduled';
  }

  /** @param {number} delay */
  schedule(delay) {
    this.wakeTimer = setTimeout(() => { this.cycle = this.runCycle(); }, Math.max(1, delay)).unref();
  }

  async runCycle() {
    const activation = this.activation;
    if (!activation || this.stopping) return;
    const interval = this.subscription.interval_seconds * 1_000;
    let waitMs = Math.min(interval, 60_000);
    let stage = '保存投递结果';
    try {
      await this.persistDeliveryResult();
      if (!this.isActive(activation)) return;
      const manual = this.scanRequested;
      if (manual || performance.now() >= this.nextScanAt) {
        this.scanRequested = false;
        this.scanning = activation;
        try {
          stage = '核对扫描账号';
          if (await this.confirmAccount(activation) && this.isActive(activation)) {
            stage = '扫描收藏夹或保存进度';
            await this.scan(activation, manual);
          }
        } finally {
          this.scanning = undefined;
          // An early manual scan keeps the existing automatic deadline. A
          // scan that overlaps the deadline also satisfies the automatic scan.
          if (this.isActive(activation) && performance.now() >= this.nextScanAt) {
            const earliest = Math.max(1, interval - scanJitterMs);
            const latest = Math.min(maxWatchIntervalMs, interval + scanJitterMs);
            const delay = earliest + Math.random() * (latest - earliest);
            this.nextScanAt = performance.now() + delay;
            waitMs = Math.min(waitMs, delay);
          }
        }
      }
      stage = '核对投递账号或保存投递结果';
      if (this.isActive(activation) && this.deliveryWaitMs() === 0) await this.dispatch(activation);
      if (this.isActive(activation)) {
        waitMs = Math.min(this.nextScanAt - performance.now(), this.deliveryWaitMs());
        this.cycleFailed = false;
      }
    } catch (error) {
      if (this.isActive(activation)) {
        this.cycleFailed = true;
        const reason = this.subscription.source && error instanceof CommandError ? `，${error.message}` : '';
        this.log('ERROR', stage + '失败' + reason);
      }
    } finally {
      this.cycle = undefined;
      if (!this.stopping && this.activation) {
        const wakeNow = !this.isActive(activation) || (this.scanRequested && !this.cycleFailed);
        this.schedule(wakeNow ? 0 : waitMs);
      }
    }
  }

  async stop() {
    this.stopping = true;
    this.activation?.controller.abort();
    clearTimeout(this.wakeTimer);
    await this.cycle;
    await this.persistDeliveryResult();
  }

  /** @param {Activation} activation */
  isActive(activation) {
    return !this.stopping && this.activation === activation;
  }

  /** @param {Activation} activation */
  async confirmAccount(activation) {
    const { session, controller } = activation;
    const confirmed = await session.confirm(controller.signal);
    if (!this.isActive(activation)) return false;
    if (!confirmed) this.log('WARN', this.waitingStatus === 'waiting_for_guest'
      ? '游客凭证已失效，请使用 auth import 重新导入' : '账号凭证已失效或身份不匹配，等待账号恢复');
    this.accountReady = confirmed;
    return this.accountReady;
  }

  /** @param {WatchState} next */
  async persist(next) {
    await saveSession(this.path, next);
    this.state = next;
  }

  async persistDeliveryResult() {
    if (!this.unsavedDelivery) return;
    const { result, delay } = this.unsavedDelivery;
    const [entry, ...remaining] = this.state.pending;
    const pending = result.status === 'delivered' ? remaining : [{ ...entry, attempted_at: result.at }, ...remaining];
    await this.persist({ ...this.state, pending, last_delivery: result, delivery_delay: delay });
    this.unsavedDelivery = undefined;
  }

  get deliveryDelay() {
    const delay = this.state.delivery_delay;
    return delay?.webhook_key === this.webhookKey ? delay : null;
  }

  deliveryWaitMs() {
    if (!this.ready || !this.state.pending.length) return Infinity;
    const delay = this.deliveryDelay;
    if (!delay) return 0;
    return delay.mode === 'configuration' ? Infinity : Math.max(0, Date.parse(delay.at) - Date.now());
  }

  /** @param {DeliveryAttempt} attempt @returns {DeliveryDelay | null} */
  nextDeliveryDelay({ result, retryAfter }) {
    if (result.status === 'delivered') return null;
    const code = result.http_status;
    if (code !== undefined && code !== 408 && code !== 429 && !(code >= 500 && code <= 599)) {
      return { webhook_key: this.webhookKey, mode: 'configuration' };
    }

    const previous = this.deliveryDelay;
    const failures = previous?.mode === 'retry' ? Math.min(maxBackoffFailures, previous.failures + 1) : 1;
    const backoff = Math.min(maxBackoffMs, firstRetryMs * 2 ** (failures - 1));
    const now = Date.parse(result.at);
    const wait = code === 429 || code === 503 ? Math.max(backoff, retryAfterMs(retryAfter, now)) : backoff;
    const retryAt = new Date(Math.min(latestRetryAt, now + wait)).toISOString();
    return { webhook_key: this.webhookKey, mode: 'retry', failures, at: retryAt };
  }

  /** @param {Activation} activation @param {boolean} manual */
  async scan(activation, manual) {
    const { session, controller } = activation;
    const scanLabel = manual ? '手动扫描' : '扫描';
    if (!await session.isCurrent(controller.signal) || !this.isActive(activation)) return;
    let folder;
    try {
      folder = await session.favoriteFolder(this.subscription.folder_id, controller.signal, this.state.official_scanned_through);
    } catch (error) {
      if (!this.isActive(activation) || !await session.isCurrent(controller.signal) || !this.isActive(activation)) return;
      if (session.isExpired(error)) this.accountReady = false;
      const reason = session.accountId === null && error instanceof CommandError ? error.message
        : this.accountReady ? '读取收藏夹失败' : '账号凭证已失效';
      this.log('WARN', `${scanLabel}失败，${reason}`);
      await this.persist({ ...this.state, last_scan: {
        status: 'failed', at: new Date().toISOString(), ...(session.accountId === null ? { reason } : {}),
      } });
      return;
    }
    if (!await session.isCurrent(controller.signal) || !this.isActive(activation)) return;
    const at = new Date().toISOString();
    const seen = new Set(this.state.seen_item_ids);
    const pending = [...this.state.pending];
    const context = {
      folder_name: folder.folderName || this.subscription.folder_name || null,
      metadata: this.subscription.metadata,
    };
    for (const work of folder.items) {
      if (seen.has(work.id)) continue;
      if (this.state.baseline_ready) pending.push({ event: eventFor(this.subscription, work, at, context), attempted_at: null });
      seen.add(work.id);
    }
    const summary = this.state.baseline_ready
      ? `${scanLabel}完成，本轮读取 ${folder.items.length} 条，新增 ${pending.length - this.state.pending.length} 条`
      : `${manual ? '手动扫描完成，' : ''}首次登记 ${seen.size} 条`;
    await this.persist({
      ...this.state,
      baseline_ready: true,
      ...(folder.scannedThrough === undefined ? {} : { official_scanned_through: folder.scannedThrough }),
      seen_item_ids: [...seen],
      pending,
      last_scan: { status: 'succeeded', at },
    });
    this.log('INFO', summary, context.folder_name);
  }

  /** @param {Activation} activation */
  async dispatch(activation) {
    if (!await this.confirmAccount(activation)) return;
    for (let count = 0; count < dispatchBatchSize && this.state.pending.length && this.isActive(activation); count += 1) {
      if (!await activation.session.isCurrent(activation.controller.signal) || !this.isActive(activation)) return;
      if (!await this.deliverNext(this.state.pending[0].event)) return;
    }
  }

  /** @param {WatchEvent} event */
  async deliverNext(event) {
    const attempt = await deliver(this.subscription.webhook, event);
    const { result } = attempt;
    const delay = this.nextDeliveryDelay(attempt);
    this.unsavedDelivery = { result, delay };
    const target = `作品 ${event.item_id}，事件 ${event.event_id}`;
    if (result.status === 'delivered') {
      this.log('INFO', `投递成功，HTTP ${result.http_status}，${target}`, event.folder_name);
    } else {
      const outcome = result.http_status === undefined
        ? (result.error === 'timeout' ? '请求超时' : '网络错误')
        : `HTTP ${result.http_status}`;
      const action = delay?.mode === 'retry'
        ? `下次重试 ${beijingLogTime(Date.parse(delay.at))}`
        : configurationMessage(result.http_status);
      this.log('WARN', `投递失败，${outcome}，${target}，${action}`, event.folder_name);
    }
    await this.persistDeliveryResult();
    return attempt.result.status === 'delivered';
  }

  descriptor() {
    const { id, platform, account_id, folder_id, source, open_id, enabled } = this.subscription;
    const activity = this.cycleFailed ? 'error' : this.ready ? 'ready' : this.waitingStatus;
    return { id, platform, account_id, account_name: this.accountName, account_public_id: this.publicId, folder_id, source, open_id, enabled, activity, webhook_key: this.webhookKey };
  }
}

/** @typedef {ReturnType<FolderSubscription['descriptor']>} Descriptor */

/** Read the same committed progress used for resuming, including after an abrupt exit.
 * @param {Descriptor} descriptor @param {string} directory */
export async function readSubscriptionStatus(descriptor, directory) {
  const path = join(directory, `${digest(subscriptionKey(descriptor))}.json`);
  return statusFor(descriptor, await loadState(path, descriptor));
}

/** @param {Descriptor} descriptor @param {WatchState} state */
function statusFor(descriptor, state) {
  const { id, platform, account_id, folder_id, source, open_id, enabled, activity, webhook_key } = descriptor;
  const { baseline_ready, last_scan, last_delivery, pending, delivery_delay } = state;
  const delay = delivery_delay?.webhook_key === webhook_key ? delivery_delay : null;
  const status = activity === 'ready' ? (baseline_ready ? 'running' : 'baselining') : activity;
  return {
    id, platform, account_id, ...(descriptor.account_name ? { account_name: descriptor.account_name } : {}),
    ...(source ? { source, open_id, scope: 'all_favorites' } : account_id === null ? { access: 'guest' } : {}),
    account_public_id: platform === 'bilibili' ? account_id : descriptor.account_public_id ?? null,
    folder_id, baseline_ready,
    status: enabled ? status : 'paused',
    last_scan,
    last_delivery: last_delivery && {
      ...last_delivery,
      ...(delay?.mode === 'configuration' ? { reason: configurationMessage(last_delivery.http_status) } : {}),
      ...(enabled && delay?.mode === 'retry' ? { next_attempt_at: delay.at } : {}),
    },
    pending_count: pending.length,
  };
}

export class FolderWatch {
  /** @param {FolderSubscription[]} subscriptions */
  constructor(subscriptions) {
    this.subscriptions = subscriptions;
  }

  /** @param {Subscription[]} subscriptions @param {string} directory */
  static async load(subscriptions, directory) {
    const watches = await Promise.all(subscriptions.map(async (subscription) => {
      const path = join(directory, `${digest(subscriptionKey(subscription))}.json`);
      return new FolderSubscription(subscription, path, await loadState(path, subscription));
    }));
    return new FolderWatch(watches);
  }

  /** @param {WatchSession | null} session */
  useSession(session) {
    for (const subscription of this.subscriptions) {
      subscription.useSession(session?.accountId === subscription.subscription.account_id ? session : null);
    }
  }

  async stop() {
    const results = await Promise.allSettled(this.subscriptions.map((subscription) => subscription.stop()));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  snapshot() {
    return this.subscriptions.map((subscription) => {
      const descriptor = subscription.descriptor();
      return { descriptor, result: statusFor(descriptor, subscription.state) };
    });
  }
}
