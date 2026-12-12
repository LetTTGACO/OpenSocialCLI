import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWatch } from '../test-support/watch-process.js';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Douyin } from '../src/douyin.js';
import { openDouyinReadSession } from '../src/douyin-transport.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const account = { id: '900719925474099411', name: '抖音测试账号' };
const folderId = '900719925474099412';
const older = { aweme_id: '900719925474099521', aweme_type: 0 };
const oldest = { aweme_id: '900719925474099522', aweme_type: 0 };
const added = { aweme_id: '900719925474099523', aweme_type: 68, desc: '本地新增图文', author: { nickname: '测试作者' } };
const historical = { aweme_id: '900719925474099524', aweme_type: 0 };
const folderItemsPath = '/aweme/v1/web/collects/video/list/';

function reply(response, body, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

test('抖音读取使用游客标识回退，已登录会话优先使用原标识', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    requests.push({ url: new URL(target), headers: options.headers });
    return Response.json({ status_code: 0 });
  });
  const cookie = (name, value) => ({ name, value, domain: '.douyin.com', path: '/', secure: true, httpOnly: true, expires: -1, sameSite: 'Lax' });
  const guest = cookie('UIFID_TEMP', 'guest-visitor');
  const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/146.0.0.0 Safari/537.36';
  for (const cookies of [[guest], [guest, cookie('UIFID', 'signed-in-visitor')]]) {
    const connection = await openDouyinReadSession({ cookies, userAgent });
    await connection.request(folderItemsPath, { collects_id: folderId, count: '1', cursor: '0' });
  }
  assert.deepEqual(requests.map(({ url, headers }) => [url.searchParams.get('uifid'), headers.uifid]), [
    ['guest-visitor', 'guest-visitor'], ['signed-in-visitor', 'signed-in-visitor'],
  ]);
});

test('抖音后台收藏扫描的总时限会取消尚未完成的一页', async (t) => {
  const deadline = new AbortController();
  const switchingAccount = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (milliseconds) =>
    milliseconds === 5 * 60_000 ? deadline.signal : timeout(milliseconds));
  const page = Promise.withResolvers();
  const lab = new Douyin({
    directory: tmpdir(),
    async openDouyinReadSession() {
      return {
        async request(path, query, { signal }) {
          if (path === '/aweme/v1/web/user/profile/self/') return { status_code: 0, user: { uid_str: account.id } };
          if (path === '/aweme/v1/web/collects/list/') return {
            status_code: 0, collects_list: [{ collects_id_str: folderId, collects_name: '测试收藏夹', status: 0 }],
            has_more: 0, total_number: 1,
          };
          assert.equal(path, folderItemsPath);
          if (query.cursor === '0') return { status_code: 0, aweme_list: [older], has_more: 1, cursor: '20' };
          page.resolve(signal);
          await wait(5_000, undefined, { signal });
        },
      };
    },
  });
  const session = lab.watchSession({ version: 1, account, userAgent: 'fixture', cookies: [] });
  const rejected = assert.rejects(session.favoriteFolder(folderId, switchingAccount.signal), { name: 'AbortError' });
  try {
    const signal = await page.promise;
    deadline.abort();
    assert.equal(signal.aborted, true);
    assert.equal(switchingAccount.signal.aborted, false);
  } finally {
    switchingAccount.abort();
    await rejected;
  }
});

async function eventually(check) {
  const deadline = performance.now() + 9_000;
  while (performance.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(80);
  }
  assert.fail('No observable watch result before the deadline.');
}

test('抖音私密夹使用导入凭证独立监听，重启不重复投递，重新交接后续投待发事件', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-douyin-watch-'));
  const serverHome = join(home, 'server-host');
  const config = join(home, 'watch.json');
  const sourceHome = join(home, 'source-host');
  const sessionDirectory = join(sourceHome, 'accounts', 'douyin-fixture', 'profiles');
  let cookie = 'fixture-owner';
  let deliveryStatus = 202;
  const received = [];
  const calls = [];
  const cursors = [];
  let upstreamAccountId = account.id;
  let handle;
  let failLaterPage = true;
  let pages = [[historical], [oldest]];
  const platform = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    calls.push(url.pathname);
    if (url.pathname === '/receive') {
      const pieces = [];
      for await (const chunk of request) pieces.push(chunk);
      received.push({ url: request.url, method: request.method, headers: request.headers, event: JSON.parse(Buffer.concat(pieces)) });
      response.writeHead(deliveryStatus).end();
      return;
    }
    if (request.method !== 'GET' || request.headers.cookie !== 'sessionid=' + cookie) {
      return reply(response, { status_code: 8 }, 401);
    }
    if (url.pathname === '/aweme/v1/web/user/profile/self/') {
      return reply(response, { status_code: 0, user: { uid_str: upstreamAccountId, nickname: account.name, unique_id: handle } });
    }
    if (url.pathname === '/aweme/v1/web/collects/list/') {
      return reply(response, {
        status_code: 0, collects_list: [{ collects_id_str: folderId, collects_name: '测试私密收藏夹', status: 0 }],
        has_more: 0, total_number: 1,
      });
    }
    if (url.pathname === folderItemsPath && url.searchParams.get('collects_id') === folderId) {
      const cursor = url.searchParams.get('cursor');
      cursors.push(cursor);
      if (cursor === '0') return reply(response, { status_code: 0, aweme_list: pages[0], has_more: 1, cursor: '20' });
      if (cursor === '20' && !failLaterPage) return reply(response, { status_code: 0, aweme_list: pages[1], has_more: 0 });
      return reply(response, { status_code: 1 }, 503);
    }
    return reply(response, { status_code: 1 }, 404);
  });
  const stops = new Set();
  t.after(async () => {
    await Promise.all([...stops].map((stop) => stop()));
    platform.close();
    platform.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${platform.address().port}`;
  await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env, OPENSOCIAL_HOME: serverHome, OPENSOCIAL_DOUYIN_TEST_ORIGIN: origin,
    OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE: join(home, 'no-browser'),
  };
  async function handoff() {
    await writeFile(join(sessionDirectory, account.id + '.json'), JSON.stringify({
      version: 1, account, userAgent: 'OpenSocialCLI loopback fixture',
      cookies: [{ name: 'sessionid', value: cookie, domain: '127.0.0.1', path: '/', expires: -1,
        secure: false, httpOnly: true, sameSite: 'Lax' }],
    }), { mode: 0o600 });
    const file = join(home, 'transfer.json');
    await exec(process.execPath, [cli, '--account', account.name, 'auth', 'export', '--output', file], {
      env: { ...env, OPENSOCIAL_HOME: sourceHome }, timeout: 5_000,
    });
    await exec(process.execPath, [cli, 'auth', 'import', '--input', file], { env, timeout: 5_000 });
    await rm(file);
  }
  await handoff();
  await writeFile(config, JSON.stringify({ subscriptions: [{
    id: 'private-douyin', platform: 'douyin', type: 'account-folder', account_id: account.id, folder_id: folderId, interval_seconds: 1,
    webhook: { url: origin + '/receive?fixture=private', headers: { 'X-Fixture': 'douyin-watch' } },
  }] }));

  async function start() {
    const stop = await startWatch(env, config, stops);
    async function run(...command) {
      const { stdout } = await exec(process.execPath, [cli, ...command], { env, timeout: 5_000 });
      return JSON.parse(stdout);
    }
    return { run, stop, async status() { return (await run('watch', 'status')).subscriptions[0]; } };
  }

  const incomplete = await start();
  const partial = await eventually(async () => {
    const status = await incomplete.status();
    return status?.last_scan?.status === 'failed' && status;
  });
  assert.equal(partial.baseline_ready, false);
  assert.equal(partial.account_public_id, null);
  assert.deepEqual(cursors.slice(0, 2), ['0', '20']);
  assert.equal(received.length, 0);
  assert.deepEqual((await incomplete.run('watch', 'status', '--all-platforms')).platforms[0], { platform: 'bilibili', subscriptions: [] });
  assert.equal((await incomplete.run('auth', 'status')).account.id, account.id);
  assert.equal((await incomplete.run('user', 'favorites', 'folders')).folders[0].private, true);

  // Finish this run before switching the contents and outcome of page two.
  await incomplete.stop();
  pages = [[older], [oldest]];
  failLaterPage = false;
  const baseline = await start();
  await eventually(async () => (await baseline.status())?.baseline_ready);
  await baseline.stop();
  const complete = await baseline.status();
  assert.equal(received.length, 0);
  assert.ok((await stat(join(serverHome, 'watch', 'douyin-fixture'))).isDirectory());
  await assert.rejects(stat(join(serverHome, 'watch', 'douyin')), { code: 'ENOENT' });

  upstreamAccountId = '900719925474099400';
  pages = [[older, added], [added, oldest, historical]];
  // Every request in this run sees the mismatched account until the assertion.
  const priorPages = cursors.length;
  const first = await start();
  const mismatch = await eventually(async () => {
    const status = await first.status();
    return status?.status === 'error' && status;
  });
  assert.equal(mismatch.account_id, account.id);
  assert.deepEqual(mismatch.last_scan, complete.last_scan);
  assert.equal(cursors.length, priorPages);
  assert.equal(received.length, 0);

  upstreamAccountId = account.id;
  const delivered = await eventually(async () => {
    const status = await first.status();
    return status?.last_delivery?.status === 'delivered' && status.pending_count === 0 && status;
  });
  assert.deepEqual(received.map(({ event }) => event.item_id), [added.aweme_id, historical.aweme_id]);
  const [note] = received;
  assert.equal(note.method, 'POST');
  assert.equal(note.url, '/receive?fixture=private');
  assert.equal(note.headers['content-type'], 'application/json');
  assert.equal(note.headers['x-fixture'], 'douyin-watch');
  assert.equal(note.headers.cookie, undefined);
  assert.match(note.event.event_id, /^[a-f\d]{64}$/);
  assert.equal(new Date(note.event.discovered_at).toISOString(), note.event.discovered_at);
  const queried = await first.run('user', 'favorites', 'list', '--folder-id', folderId);
  const actual = queried.items.find((item) => item.id === added.aweme_id);
  assert.deepEqual(actual, { id: added.aweme_id, url: `https://www.douyin.com/note/${added.aweme_id}`, title: added.desc, author: added.author.nickname });
  assert.deepEqual({ ...note.event, event_id: 'stable', discovered_at: 'now' }, {
    event_id: 'stable', subscription_id: 'private-douyin', platform: 'douyin', folder_id: folderId, folder_name: '测试私密收藏夹', discovered_at: 'now',
    item_id: actual.id, url: actual.url, title: actual.title, author: actual.author,
  });
  pages = [[older], [oldest, historical]];
  const removed = await eventually(async () => {
    const status = await first.status();
    return status?.last_scan?.at > delivered.last_scan.at && status;
  });
  pages = [[older, added], [oldest, historical]];
  const readded = await eventually(async () => {
    const status = await first.status();
    return status?.last_scan?.at > removed.last_scan.at && status;
  });
  assert.equal(received.length, 2);
  await first.stop();

  const restarted = await start();
  await eventually(async () => (await restarted.status())?.last_scan?.at > readded.last_scan.at);
  assert.deepEqual((await restarted.status()).last_delivery, delivered.last_delivery);
  assert.equal(received.length, 2);
  const pending = { aweme_id: '900719925474099525', aweme_type: 0 };
  deliveryStatus = 503;
  pages[0].push(pending);
  await eventually(async () => (await restarted.status())?.last_delivery?.http_status === 503);
  const pendingEvent = received.at(-1).event;
  assert.equal(pendingEvent.item_id, pending.aweme_id);

  cookie = 'fixture-renewed';
  await eventually(async () => (await restarted.status())?.status === 'waiting_for_account');
  const expired = await restarted.status();
  assert.equal(expired.baseline_ready, true);
  assert.equal(expired.pending_count, 1);
  deliveryStatus = 202;
  assert.equal(expired.account_public_id, null);
  handle = 'new-public-handle';
  await handoff();
  await eventually(async () => {
    const status = await restarted.status();
    return status?.pending_count === 0 && status.last_delivery?.event_id === pendingEvent.event_id;
  });
  assert.equal((await restarted.status()).account_public_id, handle);
  assert.equal((await restarted.status()).account_id, account.id);
  assert.deepEqual(received.slice(2).map(({ event }) => event), [pendingEvent, pendingEvent]);
  assert.equal(calls.some((path) => path === '/' || path === '/aweme/v1/web/aweme/favorite/'), false);
});
