import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWatch } from '../test-support/watch-process.js';
import { removeLocalAccount } from '../src/local-accounts.js';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const account = { id: '42', name: 'B 站测试账号' };
const otherAccount = { id: '99', name: 'B 站另一测试账号' };
const original = 'BV1TEST00001';
const elsewhere = 'BV1TEST00002';
const added = 'BV1TEST00003';
const beforeBaseline = 'BV1TEST00004';
const otherAdded = 'BV1TEST00005';

function reply(response, body) {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}

async function eventually(check, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  let observed;
  while (performance.now() < deadline) {
    observed = await check();
    if (observed) return observed;
    await wait(80);
  }
  assert.fail('Timed out waiting for the observable watch status or webhook.');
}

async function fixture(t, { single = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-watch-'));
  const serverHome = join(home, 'server-host');
  const config = join(home, 'watch.json');
  const folders = new Map([
    ['351', [[original], [beforeBaseline]]], ['352', [[elsewhere]]], ['353', [[elsewhere]]],
  ]);
  let blocker = true;
  let navMode;
  let mediaCounts = [];
  let loginAccount = account;
  let credentialSerial = 0;
  let heldScan;
  const publicFolders = new Set();
  const cookies = new Map();
  const navChecks = [];
  const scans = [];
  const platform = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const authorized = cookies.get(request.headers.cookie);
    if (url.pathname === '/x/passport-login/web/qrcode/generate') {
      return reply(response, { code: 0, data: { url: 'https://www.bilibili.com/fixture-qr', qrcode_key: loginAccount.id } });
    }
    if (url.pathname === '/x/passport-login/web/qrcode/poll') {
      const id = url.searchParams.get('qrcode_key');
      const owner = loginAccount;
      if (owner.id !== id) return reply(response, { code: -400 });
      const cookie = `SESSDATA=fixture-${id}-${++credentialSerial}`;
      cookies.set(cookie, owner);
      response.setHeader('set-cookie', cookie + '; Path=/; HttpOnly');
      return reply(response, { code: 0, data: { code: 0 } });
    }
    if (url.pathname === '/x/web-interface/nav') {
      navChecks.push(authorized?.id);
      if (navMode === 'offline') {
        response.statusCode = 503;
        return reply(response, { code: -1 });
      }
      return reply(response, authorized && navMode !== 'expired'
        ? { code: 0, data: { isLogin: true, mid: authorized.id, uname: authorized.name } }
        : { code: -101 });
    }
    if (url.pathname === '/x/v3/fav/resource/list') {
      const id = url.searchParams.get('media_id');
      if (!authorized && !publicFolders.has(id)) return reply(response, { code: -101 });
      const page = Number(url.searchParams.get('pn'));
      scans.push({ id, page, accountId: authorized?.id });
      if ((id === '353') !== (authorized === otherAccount)) return reply(response, { code: -403 });
      const sendPage = () => {
        if (id === '351' && page === 2 && blocker) {
          response.statusCode = 503;
          return reply(response, { code: -1 });
        }
        const pages = folders.get(id);
        if (!pages?.[page - 1]) {
          response.statusCode = 404;
          return reply(response, { code: -404 });
        }
        return reply(response, {
          code: 0,
          data: {
            info: { id, title: id === '351' ? '收藏夹 351' : undefined, ...(id === '351' ? { media_count: mediaCounts[page - 1] } : {}) },
            has_more: page < pages.length,
            medias: pages[page - 1].map((bvid) => ({ bvid, title: `封面 ${bvid}`, upper: { name: '作者' } })),
          },
        });
      };
      if (heldScan?.folderId === id && heldScan.page === page) {
        heldScan.start(sendPage);
        response.once('close', heldScan.close);
        heldScan = undefined;
        return;
      }
      return sendPage();
    }
    response.statusCode = 404;
    reply(response, { code: -404 });
  });
  const deliveries = [];
  let holdDelivery = false;
  let heldResponse;
  let respondTo = () => ({ status: 202 });
  const receiver = createServer(async (request, response) => {
    const pieces = [];
    for await (const chunk of request) pieces.push(chunk);
    const delivery = {
      method: request.method, url: request.url, headers: request.headers,
      event: JSON.parse(Buffer.concat(pieces)), receivedAt: Date.now(),
    };
    deliveries.push(delivery);
    if (holdDelivery) {
      heldResponse = response;
      return;
    }
    const reply = respondTo(delivery);
    if (reply) response.writeHead(reply.status, reply.headers).end();
  });
  await Promise.all([platform, receiver].map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
  const platformUrl = `http://127.0.0.1:${platform.address().port}`;
  const receiverOrigin = `http://127.0.0.1:${receiver.address().port}`;
  const webhook = { url: receiverOrigin + '/receive?topic=fixture', headers: { 'X-Fixture-Key': 'watch-fixture-key' } };
  const subscription = (id, folderId, accountId = '42') => ({
    id, platform: 'bilibili', type: 'account-folder', account_id: accountId, folder_id: folderId, interval_seconds: 1, webhook,
  });
  const subscriptions = [subscription('a', '351')];
  if (!single) subscriptions.push(subscription('b', '352'), subscription('other-account', '353', '99'));
  const writeConfig = (configured = subscriptions) => writeFile(config, JSON.stringify({ subscriptions: configured }));
  await writeConfig();
  const stops = new Set();
  t.after(async () => {
    await Promise.all([...stops].map((stop) => stop()));
    for (const server of [platform, receiver]) {
      server.close();
      server.closeAllConnections();
    }
    await rm(home, { recursive: true, force: true });
  });

  async function start() {
    const env = { ...process.env, OPENSOCIAL_HOME: serverHome, OPENSOCIAL_BILIBILI_TEST_ORIGIN: platformUrl };
    let stderr = '';
    const stop = await startWatch(env, config, stops, chunk => { stderr += chunk; });
    async function run(...command) {
      const flags = command[0] === 'auth' && command[1] === 'login' ? ['--platform', 'bilibili'] : [];
      const { stdout } = await exec(process.execPath, [cli, ...flags, ...command], {
        env,
        timeout: 5_000,
      });
      return JSON.parse(stdout);
    }
    return {
      run, stop,
      get logs() { return stderr; },
      async statuses(name = account.name) { return (await run('watch', 'status', '--account', name)).subscriptions; },
      async aggregate() { return (await run('watch', 'status', '--all-platforms')).platforms[0].subscriptions; },
    };
  }

  return {
    start, serverHome, folders, publicFolders, scans, deliveries, navChecks,
    removeAccount(owner) { return removeLocalAccount(serverHome, 'bilibili', platformUrl, owner.id); },
    configure(update) { return writeConfig(update(subscriptions)); },
    selectAccount(value) { loginAccount = value; },
    holdScan(folderId, page) {
      const started = Promise.withResolvers();
      const closed = Promise.withResolvers();
      heldScan = { folderId, page, start: started.resolve, close: closed.resolve };
      return { started: started.promise, closed: closed.promise };
    },
    finishBaseline() { blocker = false; },
    setNavMode(value) { navMode = value; },
    setMediaCounts(value) { mediaCounts = value; },
    setReceiver(handler) { respondTo = handler; },
    async setWebhook(path, headers) {
      subscriptions[0].webhook = { url: new URL(path, receiverOrigin).href, headers };
      await writeConfig();
    },
    holdNextDelivery() { holdDelivery = true; },
    respondToDelivery(status) {
      assert.ok(heldResponse);
      heldResponse.writeHead(status).end();
      heldResponse = undefined;
      holdDelivery = false;
    },
  };
}

test('订阅必须显式声明类型，游客订阅不能同时绑定账号', async (t) => {
  const lab = await fixture(t, { single: true });
  await lab.configure(([entry]) => [{ ...entry, account_id: undefined }]);
  await assert.rejects(lab.start(), /需要数字字符串形式的账号 ID/);
  await lab.configure(([entry]) => [{ ...entry, type: 'guest-folder' }]);
  await assert.rejects(lab.start(), /使用游客态时请省略 account_id/);
  await lab.configure(([entry]) => [{ ...entry, type: 'account-folder', access: 'guest' }]);
  await assert.rejects(lab.start(), /包含无法读取的字段/);
  await lab.configure(([entry]) => [{ ...entry, type: 'guest-folder', source: 'douyin-open-cli' }]);
  await assert.rejects(lab.start(), /包含无法读取的字段/);
  await lab.configure(([entry]) => [{ ...entry, type: undefined }]);
  await assert.rejects(lab.start(), /type 必须是 account-folder、guest-folder 或 douyin-open-cli/);
  await lab.configure(([entry]) => [{ ...entry, type: 'unknown' }]);
  await assert.rejects(lab.start(), /type 必须是 account-folder、guest-folder 或 douyin-open-cli/);
});

test('游客订阅独立读取公开夹，翻页失败不登记，重启后只投递一次新增作品', { timeout: 15_000 }, async (t) => {
  const lab = await fixture(t, { single: true });
  lab.publicFolders.add('351');
  await lab.configure(([entry]) => {
    const { account_id, ...guest } = entry;
    return [
      { ...entry, interval_seconds: 60 },
      { ...guest, id: 'public', type: 'guest-folder', interval_seconds: 60 },
      { ...guest, id: 'private', type: 'guest-folder', folder_id: '352', interval_seconds: 60 },
    ];
  });
  let server = await lab.start();
  const status = async (id) => (await server.aggregate()).find(entry => entry.id === id);
  const failed = await eventually(async () => {
    const entry = await status('public');
    return entry?.last_scan?.status === 'failed' && entry;
  });
  assert.equal(failed.access, 'guest');
  assert.equal(failed.account_id, null);
  assert.equal(failed.baseline_ready, false);
  assert.match(failed.last_scan.reason, /HTTP 503/);
  const privateFolder = await status('private');
  assert.equal(privateFolder.baseline_ready, false);
  assert.match(privateFolder.last_scan.reason, /检查收藏夹是否公开/);
  assert.equal((await status('a')).status, 'waiting_for_account');
  assert.deepEqual(lab.navChecks, []);
  assert.deepEqual(lab.scans, [
    { id: '351', page: 1, accountId: undefined }, { id: '351', page: 2, accountId: undefined },
  ]);

  lab.finishBaseline();
  await server.run('watch', 'run-now', '--subscription-id', 'public');
  await eventually(async () => (await status('public'))?.baseline_ready);
  assert.deepEqual(lab.deliveries, []);
  await server.run('auth', 'login');
  await eventually(async () => (await status('a'))?.baseline_ready);
  assert.deepEqual((await server.statuses()).map(entry => entry.id), ['a']);

  await server.stop();
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  server = await lab.start();
  await eventually(async () => (await status('public'))?.last_delivery?.status === 'delivered');
  await eventually(async () => (await status('a'))?.last_delivery?.status === 'delivered');
  const events = lab.deliveries.map(({ event }) => event);
  assert.deepEqual(events.map(({ subscription_id }) => subscription_id).sort(), ['a', 'public']);
  assert.deepEqual(events.map(({ item_id }) => item_id), [added, added]);
  assert.notEqual(events[0].event_id, events[1].event_id);
});

test('watch run-now 只扫描指定订阅，合并并发请求且同一新增只投递一次', { timeout: 15_000 }, async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  const id = '待讨论 & archive';
  await lab.configure(entries => entries.map(entry => ({
    ...entry, id: entry.id === 'a' ? id : entry.id, interval_seconds: 60,
  })));
  const server = await lab.start();
  await server.run('auth', 'login');
  const status = async () => (await server.aggregate()).find(entry => entry.id === id);
  await eventually(async () => {
    const entries = await server.statuses();
    return entries.length === 2 && entries.every(entry => entry.baseline_ready);
  });
  assert.equal(lab.deliveries.length, 0);

  const scanCount = lab.scans.length;
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  lab.folders.set('352', [[elsewhere, otherAdded]]);
  const held = lab.holdScan('351', 1);
  const trigger = () => server.run('watch', 'run-now', '--subscription-id', id);
  assert.deepEqual(await trigger(), { subscription_id: id, status: 'scheduled' });
  const release = await held.started;
  const coalesced = { subscription_id: id, status: 'coalesced' };
  assert.deepEqual(await Promise.all([trigger(), trigger()]), [coalesced, coalesced]);
  assert.deepEqual(lab.scans.slice(scanCount).map(({ id, page }) => [id, page]), [['351', 1]]);
  release();
  const delivered = await eventually(async () => {
    const entry = await status();
    return entry?.last_delivery?.status === 'delivered' && entry;
  });
  assert.match(server.logs, /手动扫描完成.*新增 1 条/);
  assert.deepEqual(await trigger(), { subscription_id: id, status: 'scheduled' });
  await eventually(async () => (await status())?.last_scan?.at > delivered.last_scan.at);
  assert.deepEqual(lab.deliveries.map(({ event }) => [event.subscription_id, event.item_id]), [[id, added]]);
  assert.deepEqual(lab.scans.slice(scanCount).map(({ id, page }) => [id, page]),
    [['351', 1], ['351', 2], ['351', 1], ['351', 2]]);
});

test('watch run-now 合并到正在进行的定时扫描，之后继续按时扫描', { timeout: 15_000 }, async (t) => {
  const lab = await fixture(t, { single: true });
  lab.finishBaseline();
  const server = await lab.start();
  const held = lab.holdScan('351', 1);
  await server.run('auth', 'login');
  (await held.started)();
  await eventually(async () => (await server.aggregate())[0].baseline_ready);

  const next = lab.holdScan('351', 1);
  const release = await next.started;
  const scanCount = lab.scans.length;
  assert.deepEqual(await server.run('watch', 'run-now', '--subscription-id', 'a'),
    { subscription_id: 'a', status: 'coalesced' });
  assert.equal(lab.scans.length, scanCount);
  const resumedAt = performance.now();
  release();
  await eventually(() => lab.scans.length > scanCount);
  assert.deepEqual(lab.scans.slice(scanCount).map(({ page }) => page), [2]);
  await eventually(() => lab.scans.length >= scanCount + 3);
  assert.ok(performance.now() - resumedAt >= 1_000);
  assert.deepEqual(lab.scans.slice(scanCount).map(({ page }) => page), [2, 1, 2]);
  assert.equal(lab.deliveries.length, 0);
  assert.doesNotMatch(server.logs, /手动扫描完成/);
});

test('watch run-now 省略 ID 时刷新全部可扫描订阅，分别报告等待账号的订阅', { timeout: 15_000 }, async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  await lab.configure(entries => entries.map(entry => ({ ...entry, interval_seconds: 60 })));
  const server = await lab.start();
  await server.run('auth', 'login');
  await eventually(async () => {
    const entries = await server.statuses();
    return entries.length === 2 && entries.every(entry => entry.baseline_ready);
  });

  const scanCount = lab.scans.length;
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  lab.folders.set('352', [[elsewhere, otherAdded]]);
  assert.deepEqual(await server.run('watch', 'run-now'), { subscriptions: [
    { subscription_id: 'a', status: 'scheduled' },
    { subscription_id: 'b', status: 'scheduled' },
    { subscription_id: 'other-account', status: 'waiting_for_account' },
  ] });
  await eventually(() => lab.deliveries.length === 2);
  assert.deepEqual(lab.deliveries.map(({ event }) => [event.subscription_id, event.item_id]).sort(),
    [['a', added], ['b', otherAdded]]);
  assert.deepEqual(lab.scans.slice(scanCount).map(({ id, page }) => [id, page]).sort(),
    [['351', 1], ['351', 2], ['352', 1]]);
});

test('watch run-now 跳过暂停订阅并报告无账号、无监听和无效 ID', async (t) => {
  const lab = await fixture(t);
  await lab.configure(entries => entries.map(entry => ({ ...entry, enabled: entry.id !== 'b' })));
  const server = await lab.start();
  const run = (...args) => server.run('watch', 'run-now', ...args);
  await assert.rejects(run('--subscription-id', ''), /指定一个非空订阅 ID/);
  await assert.rejects(run('--subscription-id', 'a', '--subscription-id', 'b'), /指定一个非空订阅 ID/);
  await assert.rejects(run('--subscription-id', 'unspecified'), /未找到此订阅/);
  await assert.rejects(run('--subscription-id', 'b'), /订阅已暂停/);
  await assert.rejects(run('--subscription-id', 'a'), /等待账号恢复/);
  assert.deepEqual(await run(), { subscriptions: [
    { subscription_id: 'a', status: 'waiting_for_account' },
    { subscription_id: 'b', status: 'paused' },
    { subscription_id: 'other-account', status: 'waiting_for_account' },
  ] });
  assert.deepEqual(lab.scans, []);
  await server.stop();
  await assert.rejects(run('--subscription-id', 'a'), /没有正在运行的监听进程/);
  await assert.rejects(run(), /没有正在运行的监听进程/);
});

test('Server 完整建基线后独立发现作品，同夹重复放回不投递，另一个订阅独立处理', async (t) => {
  const lab = await fixture(t);
  await lab.configure(entries => entries.map(entry => entry.id === 'b'
    ? { ...entry, folder_name: '备用夹名', metadata: {} } : entry));
  const first = await lab.start();
  assert.ok((await first.aggregate()).every(entry => entry.status === 'waiting_for_account'));
  await first.run('auth', 'login');
  const status = async (id) => (await first.statuses()).find((entry) => entry.id === id);
  await eventually(async () => (await status('a'))?.last_scan?.status === 'failed');
  assert.equal((await status('a')).baseline_ready, false);
  assert.equal(lab.deliveries.length, 0);

  lab.finishBaseline();
  await eventually(async () => (await status('a'))?.baseline_ready && (await status('b'))?.baseline_ready);
  assert.equal(lab.deliveries.length, 0);
  lab.folders.set('351', [[original, added, elsewhere], [beforeBaseline]]);
  await eventually(() => lab.deliveries.length >= 2);
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id).sort(), [added, elsewhere].sort());

  const observed = lab.deliveries.find(({ event }) => event.item_id === added);
  assert.equal(observed.method, 'POST');
  assert.equal(observed.url, '/receive?topic=fixture');
  assert.equal(observed.headers['content-type'], 'application/json');
  assert.equal(observed.headers['x-fixture-key'], 'watch-fixture-key');
  assert.match(observed.event.event_id, /^[a-f0-9-]+$/);
  assert.deepEqual({ ...observed.event, event_id: 'stable', discovered_at: 'now' }, {
    event_id: 'stable', subscription_id: 'a', platform: 'bilibili', folder_id: '351', folder_name: '收藏夹 351', discovered_at: 'now',
    item_id: added, url: `https://www.bilibili.com/video/${added}`, title: `封面 ${added}`, author: '作者',
  });
  assert.equal(new Date(observed.event.discovered_at).toISOString(), observed.event.discovered_at);
  await eventually(async () => (await status('a'))?.last_delivery?.status === 'delivered' && (await status('a')).pending_count === 0);
  const last = (await status('a')).last_scan.at;
  lab.folders.set('351', [[original], [beforeBaseline]]);
  await eventually(async () => (await status('a'))?.last_scan.at > last);
  lab.folders.set('351', [[original, added, elsewhere], [beforeBaseline]]);
  lab.folders.set('352', [[elsewhere, added]]);
  await eventually(() => lab.deliveries.length >= 3);
  assert.equal(lab.deliveries[2].event.subscription_id, 'b');
  assert.equal(lab.deliveries[2].event.folder_name, '备用夹名');
  assert.deepEqual(lab.deliveries[2].event.metadata, {});
  assert.equal(lab.deliveries[2].event.item_id, added);
  assert.notEqual(lab.deliveries[2].event.event_id, observed.event.event_id);
  assert.deepEqual((await first.statuses()).map(({ id }) => id), ['a', 'b']);
  assert.ok(lab.scans.every(({ id }) => id !== '353'));

  await first.stop();
  assert.match(first.logs, /扫描失败，读取收藏夹失败/);
  assert.match(first.logs, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+08:00 INFO .*首次登记 2 条$/m);
  assert.match(first.logs, /本轮读取 4 条，新增 2 条/);
  assert.match(first.logs, /新增 0 条/);
  assert.ok(first.logs.includes(`作品 ${added}，事件 ${observed.event.event_id}`));
  const restarted = await lab.start();
  const restartedAt = new Date().toISOString();
  await eventually(async () => {
    const statuses = await restarted.statuses();
    return statuses.length === 2 && statuses.every((entry) => entry.baseline_ready && entry.last_scan?.at >= restartedAt);
  });
  assert.equal(lab.deliveries.length, 3);
});

test('监听重启保留基线和已确认投递，待发事件沿用原 ID 重试', async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  const first = await lab.start();
  await first.run('auth', 'login');
  const status = async (server) => (await server.statuses()).find((entry) => entry.id === 'a');
  await eventually(async () => (await status(first))?.baseline_ready);
  lab.folders.set('351', [[original, elsewhere], [beforeBaseline]]);
  const confirmed = await eventually(async () => {
    const current = await status(first);
    return current?.last_delivery?.status === 'delivered' && current.last_delivery;
  });
  assert.equal(lab.deliveries[0].event.event_id, confirmed.event_id);

  lab.holdNextDelivery();
  lab.folders.set('351', [[original, elsewhere, added], [beforeBaseline]]);
  await eventually(() => lab.deliveries.length === 2);
  const beforeResponse = await eventually(async () => {
    const current = await status(first);
    return current?.pending_count === 1 && current;
  });
  assert.deepEqual(beforeResponse.last_delivery, confirmed);

  lab.respondToDelivery(503);
  await eventually(async () => (await status(first))?.last_delivery?.status === 'failed');
  const failed = await status(first);
  assert.equal(failed.pending_count, 1);
  assert.equal(failed.last_delivery.event_id, lab.deliveries[1].event.event_id);
  assert.equal(failed.last_delivery.http_status, 503);
  assert.ok(Date.parse(failed.last_delivery.next_attempt_at) > Date.parse(failed.last_delivery.at));

  await first.stop();
  const restarted = await lab.start();
  const persisted = await status(restarted);
  assert.equal(persisted.pending_count, 1);
  assert.deepEqual(persisted.last_delivery, failed.last_delivery);
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id), [elsewhere, added]);

  const delivered = await eventually(async () => {
    const result = await status(restarted);
    return result?.last_delivery?.status === 'delivered' && result;
  });
  assert.equal(delivered.pending_count, 0);
  assert.equal(delivered.last_delivery.http_status, 202);
  assert.deepEqual(lab.deliveries[1].event, lab.deliveries[2].event);
  assert.ok(lab.deliveries[2].receivedAt >= Date.parse(failed.last_delivery.next_attempt_at));

  await restarted.stop();
  const again = await lab.start();
  await eventually(async () => (await status(again))?.last_scan.at > delivered.last_scan.at);
  assert.equal((await status(again)).pending_count, 0);
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id), [elsewhere, added, added]);
});

test('Server 正常退出时保存正在投递的确认，重启后只发送剩余事件', async (t) => {
  const lab = await fixture(t, { single: true });
  lab.finishBaseline();
  const first = await lab.start();
  await first.run('auth', 'login');
  await eventually(async () => (await first.statuses())[0]?.baseline_ready);

  lab.holdNextDelivery();
  lab.folders.set('351', [[original, added, elsewhere], [beforeBaseline]]);
  await eventually(() => lab.deliveries.length === 1);
  await eventually(async () => (await first.statuses())[0]?.pending_count === 2);
  const stopping = first.stop();
  await wait(100);
  lab.respondToDelivery(202);
  await stopping;
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id), [added]);

  const restarted = await lab.start();
  await eventually(async () => (await restarted.statuses())[0]?.pending_count === 0);
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id), [added, elsewhere]);
});

test('Webhook 401 和 404 保留多条待发，修正请求头和完整 URL 后继续原事件', async (t) => {
  const lab = await fixture(t, { single: true });
  lab.finishBaseline();
  const metadata = { prompt: 'private-prompt-marker', fields: [null, true, 42, { event_id: '自定义值' }] };
  await lab.configure(entries => entries.map(entry => ({ ...entry, metadata })));
  lab.setReceiver(({ headers, url }) => {
    if (headers['x-fixture-key'] !== 'updated-key') return { status: 401 };
    return { status: url === '/fixed?topic=fixture&mode=corrected' ? 204 : 404 };
  });
  const status = async (server) => (await server.statuses())[0];
  const first = await lab.start();
  await first.run('auth', 'login');
  await eventually(async () => (await status(first))?.baseline_ready);
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  const authFailed = await eventually(async () => {
    const result = await status(first);
    return result?.last_delivery?.http_status === 401 && result;
  });
  assert.match(authFailed.last_delivery.reason, /授权.*请求头.*重启/);
  assert.equal(authFailed.pending_count, 1);
  assert.deepEqual(lab.deliveries[0].event.metadata, metadata);

  lab.folders.set('351', [[original, added, elsewhere], [beforeBaseline]]);
  await eventually(async () => (await status(first))?.pending_count === 2);
  await first.stop();
  assert.match(first.logs, /投递失败，HTTP 401.*Webhook 授权失败/);
  assert.doesNotMatch(first.logs, /watch-fixture-key|topic=fixture|private-prompt-marker|自定义值|SESSDATA/);
  const unchanged = await lab.start();
  const unchangedAfter = new Date().toISOString();
  const stillBlocked = await eventually(async () => {
    const result = await status(unchanged);
    return result?.last_scan?.at > unchangedAfter && result;
  });
  assert.equal(stillBlocked.pending_count, 2);
  assert.deepEqual(stillBlocked.last_delivery, authFailed.last_delivery);
  assert.equal(lab.deliveries.length, 1);

  await unchanged.stop();
  const headers = { 'X-Fixture-Key': 'updated-key' };
  await lab.setWebhook('/receive?topic=fixture', headers);
  const updatedAuth = await lab.start();
  const addressFailed = await eventually(async () => {
    const result = await status(updatedAuth);
    return result?.last_delivery?.http_status === 404 && result;
  });
  assert.match(addressFailed.last_delivery.reason, /检查完整 URL.*重启/);
  assert.equal(addressFailed.pending_count, 2);
  assert.equal(lab.deliveries.length, 2);

  await updatedAuth.stop();
  await lab.setWebhook('/fixed?topic=fixture&mode=corrected', headers);
  const updatedUrl = await lab.start();
  const delivered = await eventually(async () => {
    const result = await status(updatedUrl);
    return result?.pending_count === 0 && result;
  });
  assert.equal(delivered.last_delivery.http_status, 204);
  assert.equal(lab.deliveries.length, 4);
  assert.deepEqual(lab.deliveries[0].event, lab.deliveries[1].event);
  assert.deepEqual(lab.deliveries[0].event, lab.deliveries[2].event);
  assert.deepEqual(lab.deliveries.slice(2).map(({ event, url }) => [event.item_id, url]), [
    [added, '/fixed?topic=fixture&mode=corrected'], [elsewhere, '/fixed?topic=fixture&mode=corrected'],
  ]);
});

test('Webhook 按 Retry-After 等待，随后超时仍以原事件延迟重试', async (t) => {
  const lab = await fixture(t, { single: true });
  lab.finishBaseline();
  lab.setReceiver(() => {
    if (lab.deliveries.length === 1) return { status: 429, headers: { 'Retry-After': '5' } };
    if (lab.deliveries.length === 2) return undefined;
    return { status: 200 };
  });
  const server = await lab.start();
  await server.run('auth', 'login');
  const status = async () => (await server.statuses())[0];
  await eventually(async () => (await status())?.baseline_ready);
  lab.folders.set('351', [[original, added], [beforeBaseline]]);

  const limited = await eventually(async () => {
    const result = await status();
    return result?.last_delivery?.http_status === 429 && result;
  });
  const limitedDeadline = Date.parse(limited.last_delivery.next_attempt_at);
  const loggedDeadline = server.logs.match(/下次重试 (\S+\+08:00)/)?.[1];
  assert.ok(loggedDeadline);
  assert.equal(Date.parse(loggedDeadline), limitedDeadline);
  assert.ok(limitedDeadline - Date.parse(limited.last_delivery.at) >= 5_000);
  await eventually(async () => (await status())?.last_scan?.at > limited.last_scan.at);
  assert.equal(lab.deliveries.length, 1);
  await eventually(() => lab.deliveries.length === 2);
  assert.ok(lab.deliveries[1].receivedAt >= limitedDeadline);

  const timedOut = await eventually(async () => {
    const result = await status();
    return result?.last_delivery?.error === 'timeout' && result;
  }, 14_000);
  assert.equal(timedOut.pending_count, 1);
  assert.match(server.logs, /投递失败，请求超时/);
  const timeoutDeadline = Date.parse(timedOut.last_delivery.next_attempt_at);
  assert.ok(timeoutDeadline - Date.parse(timedOut.last_delivery.at) > 0);

  const delivered = await eventually(async () => {
    const result = await status();
    return result?.last_delivery?.status === 'delivered' && result;
  });
  assert.equal(delivered.pending_count, 0);
  assert.equal(lab.deliveries.length, 3);
  assert.ok(lab.deliveries[2].receivedAt >= timeoutDeadline);
  assert.deepEqual(lab.deliveries.map(({ event }) => event), Array(3).fill(lab.deliveries[0].event));
});

test('Webhook 接收端要求等待两天时仍保留完整 Retry-After', async (t) => {
  const lab = await fixture(t, { single: true });
  lab.finishBaseline();
  lab.setReceiver(() => ({ status: 429, headers: { 'Retry-After': '172800' } }));
  const server = await lab.start();
  await server.run('auth', 'login');
  const status = async () => (await server.statuses())[0];
  await eventually(async () => (await status())?.baseline_ready);
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  const limited = await eventually(async () => {
    const result = await status();
    return result?.last_delivery?.http_status === 429 && result;
  });
  assert.equal(Date.parse(limited.last_delivery.next_attempt_at) - Date.parse(limited.last_delivery.at), 172_800_000);
  assert.equal(lab.deliveries.length, 1);
});

test('暂停订阅时保留到期重试，恢复后继续投递并补扫仍在夹内的作品', async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  lab.setReceiver(() => lab.deliveries.length === 1
    ? { status: 503, headers: { 'Retry-After': '4' } } : { status: 202 });
  const status = async (server, id) => (await server.statuses()).find((entry) => entry.id === id);
  const first = await lab.start();
  await first.run('auth', 'login');
  await eventually(async () => (await status(first, 'a'))?.baseline_ready && (await status(first, 'b'))?.baseline_ready);

  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  const failed = await eventually(async () => {
    const entry = await status(first, 'a');
    return entry?.last_delivery?.http_status === 503 && entry;
  });
  assert.equal(failed.pending_count, 1);
  await first.stop();
  const scansBeforePause = lab.scans.filter(({ id }) => id === '351').length;
  await lab.configure((subscriptions) => subscriptions.map((entry) =>
    entry.id === 'b' ? entry : { ...entry, enabled: false }));
  const paused = await lab.start();
  assert.deepEqual((await paused.statuses()).map(({ id, status }) => [id, status === 'paused']), [['a', true], ['b', false]]);
  lab.folders.set('351', [[original, added, elsewhere], [beforeBaseline]]);

  const { next_attempt_at: retryAt, ...lastDelivery } = failed.last_delivery;
  await eventually(async () => (await status(paused, 'b'))?.last_scan?.at > retryAt);
  assert.deepEqual(await status(paused, 'a'), { ...failed, status: 'paused', last_delivery: lastDelivery });
  assert.equal(lab.scans.filter(({ id }) => id === '351').length, scansBeforePause);
  assert.equal(lab.deliveries.length, 1);

  await paused.stop();
  await lab.configure((subscriptions) => subscriptions.map((entry) => ({ ...entry, enabled: true })));
  const resumed = await lab.start();
  await eventually(async () => {
    const entry = await status(resumed, 'a');
    return entry?.status === 'running' && entry.pending_count === 0;
  });
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id), [added, added, elsewhere]);
  assert.deepEqual(lab.deliveries[0].event, lab.deliveries[1].event);
  assert.ok(lab.scans.filter(({ id }) => id === '351').length > scansBeforePause);
});

test('移除后隐藏订阅，按同一身份加回时保留待发事件和移除期间新增作品', async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  lab.setReceiver(({ headers }) => ({ status: headers['x-fixture-key'] === 'repaired' ? 204 : 401 }));
  const status = async (server, id) => (await server.statuses()).find((entry) => entry.id === id);
  const first = await lab.start();
  await first.run('auth', 'login');
  await eventually(async () => (await status(first, 'a'))?.baseline_ready && (await status(first, 'b'))?.baseline_ready);
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  const failed = await eventually(async () => {
    const entry = await status(first, 'a');
    return entry?.last_delivery?.http_status === 401 && entry;
  });
  await first.stop();
  const scansBeforeRemoval = lab.scans.filter(({ id }) => id === '351').length;

  await lab.configure((subscriptions) => subscriptions.filter(({ id }) => id !== 'a'));
  const removed = await lab.start();
  const removedAt = new Date().toISOString();
  lab.folders.set('351', [[original, added, elsewhere], [beforeBaseline]]);
  await eventually(async () => (await status(removed, 'b'))?.last_scan?.at > removedAt);
  assert.deepEqual((await removed.statuses()).map(({ id }) => id), ['b']);
  assert.equal(lab.scans.filter(({ id }) => id === '351').length, scansBeforeRemoval);
  assert.equal(lab.deliveries.length, 1);

  const configureRepaired = (enabled) => lab.configure((subscriptions) => subscriptions.map((entry) => entry.id === 'a'
    ? { ...entry, enabled, webhook: { ...entry.webhook, headers: { 'X-Fixture-Key': 'repaired' } } } : entry));
  await removed.stop();
  await configureRepaired(false);
  const readdedPaused = await lab.start();
  const readdedAt = new Date().toISOString();
  await eventually(async () => (await status(readdedPaused, 'b'))?.last_scan?.at > readdedAt);
  const paused = await status(readdedPaused, 'a');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pending_count, 1);
  assert.deepEqual(paused.last_scan, failed.last_scan);
  assert.equal(paused.last_delivery.event_id, failed.last_delivery.event_id);
  assert.equal(paused.last_delivery.http_status, 401);
  assert.equal(lab.scans.filter(({ id }) => id === '351').length, scansBeforeRemoval);
  assert.equal(lab.deliveries.length, 1);

  await readdedPaused.stop();
  await configureRepaired(true);
  const resumed = await lab.start();
  const finished = await eventually(async () => {
    const entry = await status(resumed, 'a');
    return entry?.last_delivery?.http_status === 204 && entry.pending_count === 0 && entry;
  });
  assert.equal(finished.status, 'running');
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id), [added, added, elsewhere]);
  assert.deepEqual(lab.deliveries[0].event, lab.deliveries[1].event);
});

test('同平台账号并行监听，退出 A 仅暂停 A，重新登录 A 接续原待发事件', async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  await lab.configure((subscriptions) => subscriptions.map((entry) => ({
    ...entry, interval_seconds: 60, ...(entry.id === 'b' ? { enabled: false } : {}),
  })));
  const server = await lab.start();
  const status = async (id) => (await server.aggregate()).find((entry) => entry.id === id);
  assert.equal((await status('a')).status, 'waiting_for_account');
  assert.deepEqual(lab.navChecks, []);
  assert.deepEqual(lab.scans, []);

  assert.deepEqual((await server.run('auth', 'login')).account, account);
  await eventually(async () => (await status('a'))?.baseline_ready);
  assert.equal((await status('b')).status, 'paused');
  assert.ok(lab.navChecks.length > 0 && lab.navChecks.every((id) => id === account.id));
  assert.equal(lab.scans.every(({ id, accountId }) => id === '351' && accountId === account.id), true);

  lab.setReceiver(() => lab.deliveries.length === 1
    ? { status: 503, headers: { 'Retry-After': '6' } } : { status: 202 });
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  await server.run('auth', 'login');
  const failed = await eventually(async () => {
    const entry = await status('a');
    return entry?.last_delivery?.http_status === 503 && entry;
  });
  assert.equal(failed.pending_count, 1);
  const scansByA = lab.scans.filter(({ id }) => id === '351').length;
  lab.selectAccount(otherAccount);
  assert.deepEqual((await server.run('auth', 'login')).account, otherAccount);
  await eventually(async () => (await status('other-account'))?.baseline_ready);
  assert.deepEqual((await server.statuses(otherAccount.name)).map(({ id }) => id), ['other-account']);
  assert.equal((await status('a')).status, 'running');
  assert.deepEqual((await server.aggregate()).map(row => row.account_name), [account.name, account.name, otherAccount.name]);
  assert.deepEqual((await server.aggregate()).map(row => row.account_public_id), [account.id, account.id, otherAccount.id]);
  await server.run('config', 'set', 'account', otherAccount.name);
  assert.deepEqual((await server.run('watch', 'status')).subscriptions.map(row => row.id), ['other-account']);
  await lab.removeAccount(account);
  await eventually(async () => (await status('a')).status === 'waiting_for_account');
  assert.equal((await status('a')).account_public_id, account.id);
  const third = { id: '101', name: '第三账号' };
  lab.selectAccount(third);
  await server.run('auth', 'login');
  assert.equal((await status('a')).status, 'waiting_for_account');
  lab.folders.set('351', [[original, added, elsewhere], [beforeBaseline]]);
  const waitForOldRetry = Date.parse(failed.last_delivery.next_attempt_at) - Date.now() + 200;
  await wait(Math.max(0, waitForOldRetry));
  assert.equal(lab.scans.filter(({ id }) => id === '351').length, scansByA);
  assert.ok(!lab.scans.some(scan => scan.accountId === third.id));
  assert.equal(lab.deliveries.length, 1);

  lab.folders.set('353', [[elsewhere, otherAdded]]);
  lab.selectAccount(otherAccount);
  await server.run('auth', 'login');
  await eventually(() => lab.deliveries.length === 2);
  assert.equal(lab.deliveries[1].event.item_id, otherAdded);
  assert.equal(lab.deliveries[1].event.subscription_id, 'other-account');
  const scansByB = lab.scans.filter(({ id }) => id === '353').length;

  lab.selectAccount(account);
  assert.deepEqual((await server.run('auth', 'login')).account, account);
  await eventually(async () => (await status('a'))?.last_delivery?.http_status === 202 && (await status('a')).pending_count === 0);
  assert.deepEqual((await server.statuses()).map(({ id, status }) => [id, status]), [['a', 'running'], ['b', 'paused']]);
  assert.equal(lab.scans.filter(({ id }) => id === '353').length, scansByB);
  assert.equal(lab.scans.some(({ id }) => id === '352'), false);
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id), [added, otherAdded, added, elsewhere]);
  assert.deepEqual(lab.deliveries[0].event, lab.deliveries[2].event);
});

test('账号退出时取消该账号未完成的收藏夹分页，重新登录后建立完整基线', { timeout: 20_000 }, async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  await lab.configure((subscriptions) => subscriptions.filter(({ id }) => id !== 'b'));
  const scan = lab.holdScan('351', 2);
  const server = await lab.start();
  await server.run('auth', 'login');
  await scan.started;
  assert.equal((await server.statuses())[0].baseline_ready, false);

  lab.selectAccount(otherAccount);
  await server.run('auth', 'login');
  await eventually(async () => (await server.statuses(otherAccount.name))[0]?.baseline_ready);
  assert.equal((await server.statuses())[0].baseline_ready, false);
  await lab.removeAccount(account);
  await scan.closed;
  assert.equal((await server.statuses(otherAccount.name))[0].id, 'other-account');
  assert.equal(lab.scans.filter(({ id }) => id === '351').length, 2);
  assert.equal(lab.deliveries.length, 0);

  lab.selectAccount(account);
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  await server.run('auth', 'login');
  await eventually(async () => {
    const [entry] = await server.statuses();
    return entry?.id === 'a' && entry.baseline_ready;
  });
  assert.equal((await server.statuses())[0].id, 'a');
  assert.equal(lab.deliveries.length, 0);
});

test('平台离线或会话过期时，Server 仍可显示保存的订阅历史', async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  const first = await lab.start();
  await first.run('auth', 'login');
  const status = async (server) => (await server.statuses()).find(({ id }) => id === 'a');
  await eventually(async () => (await status(first))?.baseline_ready);
  lab.folders.set('351', [[original, added], [beforeBaseline]]);
  const saved = await eventually(async () => {
    const result = await status(first);
    return result?.last_delivery?.status === 'delivered' && result;
  });
  await first.stop();

  lab.setNavMode('offline');
  const restarted = await lab.start();
  const offline = await eventually(async () => {
    const result = await status(restarted);
    return result?.status === 'error' && result;
  });
  assert.deepEqual(offline.last_scan, saved.last_scan);
  assert.deepEqual(offline.last_delivery, saved.last_delivery);
  lab.setNavMode('expired');
  const expired = await eventually(async () => {
    const result = await status(restarted);
    return result?.status === 'waiting_for_account' && result;
  });
  assert.deepEqual(expired.last_scan, saved.last_scan);
  assert.deepEqual(expired.last_delivery, saved.last_delivery);
  assert.equal(lab.deliveries.length, 1);
});

test('B 站分页过程中报告的收藏数量变化时，Server 不建立残缺基线', async (t) => {
  const lab = await fixture(t);
  lab.finishBaseline();
  lab.setMediaCounts([2, 1]);
  const server = await lab.start();
  await server.run('auth', 'login');
  await assert.rejects(server.run('user', 'favorites', 'list', '--folder-id', '351'));
  const status = async () => (await server.statuses()).find(({ id }) => id === 'a');
  await eventually(async () => (await status())?.last_scan?.status === 'failed');
  assert.equal((await status()).baseline_ready, false);
  assert.equal(lab.deliveries.length, 0);

  lab.setMediaCounts([9, '9']);
  await eventually(async () => (await status())?.baseline_ready);
  assert.equal((await status()).last_scan.status, 'succeeded');
  assert.equal(lab.deliveries.length, 0);
});

test('接收端已确认但本地保存失败时，Server 只重试保存确认', async (t) => {
  const lab = await fixture(t, { single: true });
  lab.finishBaseline();
  const server = await lab.start();
  await server.run('auth', 'login');
  const status = async () => (await server.statuses())[0];
  await eventually(async () => (await status())?.baseline_ready);

  lab.holdNextDelivery();
  lab.folders.set('351', [[original, added, elsewhere], [beforeBaseline]]);
  await eventually(() => lab.deliveries.length === 1);
  await eventually(async () => (await status())?.pending_count === 2);
  const watchPath = join(lab.serverHome, 'watch', 'bilibili-fixture');
  const backup = watchPath + '.backup';
  await rename(watchPath, backup);
  await writeFile(watchPath, 'blocking file');
  lab.respondToDelivery(202);
  const failed = await eventually(async () => {
    const result = await status();
    return result?.status === 'error' && result;
  });
  assert.equal(failed.pending_count, 2);
  assert.equal(failed.last_delivery, null);
  assert.equal(lab.deliveries.length, 1);

  await rm(watchPath);
  await rename(backup, watchPath);
  const recovered = await eventually(async () => {
    const result = await status();
    return result?.pending_count === 0 && result;
  });
  assert.deepEqual(lab.deliveries.map(({ event }) => event.item_id), [added, elsewhere]);
  assert.equal(recovered.last_delivery.event_id, lab.deliveries[1].event.event_id);
});
