import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { localDouyin } from '../src/local-accounts.js';
import { exportGuestSession } from '../src/session-transfer.js';
import { startWatch } from '../test-support/watch-process.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const folderId = '9007199254740994111';
const old = { aweme_id: '9007199254740995001' };
const oldest = { aweme_id: '9007199254740995002' };
const added = { aweme_id: '9007199254740995003' };

test('抖音游客导出使用临时浏览器，管道只包含匿名凭证', async t => {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-guest-browser-'));
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.setHeader('set-cookie', ['UIFID_TEMP=visitor; Path=/; HttpOnly', 'analytics=unrelated; Path=/']);
    response.end('<!doctype html><title>游客首页</title>');
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, OPENSOCIAL_HOME: home, OPENSOCIAL_DOUYIN_TEST_ORIGIN: `http://127.0.0.1:${server.address().port}` };
  const { stdout } = await exec(process.execPath, [cli, 'auth', 'export', '--guest', '--platform', 'douyin', '--output', '-'], {
    env, timeout: 20_000,
  });
  const transfer = JSON.parse(stdout);
  assert.equal(transfer.access, 'guest');
  assert.equal(transfer.fixture, true);
  assert.equal(transfer.session.account, undefined);
  assert.deepEqual(transfer.session.cookies.map(c => [c.name, c.value]), [['UIFID_TEMP', 'visitor']]);
  await assert.rejects(stat(join(home, 'accounts')), { code: 'ENOENT' });
});

test('抖音游客订阅等待导入，翻页失败保留进度，重新导入后续扫并跨重启去重', { timeout: 25_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-douyin-guest-'));
  const config = join(home, 'subscriptions.json');
  const stops = new Set();
  const events = [];
  const pages = [];
  let phase = 'baseline';
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/receive') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      events.push(JSON.parse(Buffer.concat(chunks)));
      return response.writeHead(204).end();
    }
    if (url.pathname !== '/aweme/v1/web/collects/video/list/') return response.writeHead(404).end();
    const cookie = request.headers.cookie;
    const id = url.searchParams.get('collects_id');
    const cursor = url.searchParams.get('cursor');
    if (id === folderId) pages.push([cookie, cursor]);
    if (id === '102' && phase === 'baseline') return response.writeHead(403).end();
    if (id === '102' && phase === 'private') return response.end(JSON.stringify({ status_code: 4, aweme_list: null }));
    if (cursor === '0') {
      const rows = phase === 'baseline' ? [old] : [added, old];
      return response.end(JSON.stringify({ status_code: 0, aweme_list: rows, has_more: 1, cursor: '20' }));
    }
    if (cursor !== '20') return response.writeHead(400).end();
    if (phase === 'incomplete') return response.writeHead(503).end();
    if (phase === 'expired' && cookie === 'UIFID_TEMP=guest-1') {
      return response.end(JSON.stringify({ status_code: 8 }));
    }
    if (phase === 'unauthorized') return response.writeHead(401).end();
    response.end(JSON.stringify({ status_code: 0, aweme_list: [oldest], has_more: 0 }));
  });
  t.after(async () => {
    await Promise.all([...stops].map(stop => stop()));
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const source = await localDouyin(join(home, 'source'), origin);
  const env = { ...process.env, OPENSOCIAL_DOUYIN_TEST_ORIGIN: origin,
    OPENSOCIAL_HOME: join(home, 'server'), OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE: join(home, 'no-browser') };
  const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args], { env, timeout: 5000 })).stdout);
  // Stub only the source browser. The independent receiving CLI and Server run without Chrome.
  const marker = { name: 'UIFID_TEMP', domain: '127.0.0.1', path: '/', expires: -1, secure: false, httpOnly: true, sameSite: 'Lax' };
  const page = { goto: async () => ({ ok: () => true }), url: () => origin, evaluate: async () => 'guest-test' };
  let cookies;
  source.withBrowser = work => work(page, { cookies: async () => cookies });
  const path = join(home, 'guest.json');
  const exportGuest = () => exportGuestSession(source, path, new AbortController().signal);
  async function handoff(value) {
    cookies = [{ ...marker, value }, { ...marker, name: 'analytics', value: 'unrelated' }];
    await exportGuest();
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).session.cookies, [cookies[0]]);
    await run('auth', 'import', '--input', path);
    await rm(path);
  }
  const guest = {
    platform: 'douyin', type: 'guest-folder', interval_seconds: 3600, webhook: { url: origin + '/receive' },
  };
  await writeFile(config, JSON.stringify({ subscriptions: [
    { ...guest, id: 'first', folder_id: folderId, folder_name: '本机夹名' },
    { ...guest, id: 'second', folder_id: '102' },
  ] }));

  async function waitForStatus(check) {
    const deadline = performance.now() + 12_000;
    let rows;
    do {
      rows = (await run('watch', 'status', '--all-platforms')).platforms[1].subscriptions;
      if (check(...rows)) return rows;
      await wait(100);
    } while (performance.now() < deadline);
    assert.fail('未等到预期的游客扫描状态 ' + JSON.stringify(rows));
  }

  const stop = await startWatch(env, config, stops);
  const waiting = (a, b) => a.status === 'waiting_for_guest' && b.status === 'waiting_for_guest';
  const [initial] = await waitForStatus(waiting);
  assert.equal(initial.last_scan, null);
  assert.ok((await run('watch', 'run-now')).subscriptions.every(s => s.status === 'waiting_for_guest'));
  await assert.rejects(run('watch', 'run-now', '--subscription-id', 'first'), /auth import/);
  assert.deepEqual(pages, []);
  cookies = [{ ...marker, value: 'guest' }, { ...marker, name: 'sessionid', value: 'login' }];
  await assert.rejects(exportGuest(), /登录凭证/);
  await handoff('guest-1');
  const [first, second] = await waitForStatus((a, b) => a.status === 'running' && b.status === 'baselining' && b.last_scan);
  assert.equal(first.access, 'guest');
  assert.equal(first.account_id, null);
  assert.equal(first.baseline_ready, true);
  assert.equal(second.baseline_ready, false);
  assert.match(second.last_scan.reason, /403/);
  assert.deepEqual((await run('auth', 'list')).accounts, []);
  assert.deepEqual(pages, [['UIFID_TEMP=guest-1', '0'], ['UIFID_TEMP=guest-1', '20']]);

  phase = 'private';
  await run('watch', 'run-now', '--subscription-id', 'second');
  const [, inaccessible] = await waitForStatus((a, b) => b.last_scan.at !== second.last_scan.at);
  assert.equal(inaccessible.baseline_ready, false);
  assert.match(inaccessible.last_scan.reason, /核对收藏夹 ID 和公开状态/);

  phase = 'incomplete';
  await run('watch', 'run-now', '--subscription-id', 'first');
  const [failed] = await waitForStatus(a => a.last_scan.status === 'failed');
  assert.match(failed.last_scan.reason, /503/);
  assert.equal(failed.baseline_ready, true);
  assert.equal(failed.pending_count, 0);
  assert.deepEqual(events, []);

  phase = 'expired';
  pages.length = 0;
  await run('watch', 'run-now', '--subscription-id', 'first');
  const [expired] = await waitForStatus(waiting);
  assert.equal(expired.baseline_ready, true);
  assert.equal(expired.pending_count, 0);
  assert.deepEqual(events, []);
  await handoff('guest-2');
  const [complete] = await waitForStatus((a, b) => a.last_delivery?.status === 'delivered' && b.baseline_ready);
  assert.deepEqual(pages, [
    ['UIFID_TEMP=guest-1', '0'], ['UIFID_TEMP=guest-1', '20'],
    ['UIFID_TEMP=guest-2', '0'], ['UIFID_TEMP=guest-2', '20'],
  ]);
  assert.deepEqual(events.map(e => [e.subscription_id, e.folder_id, e.folder_name, e.item_id]), [
    ['first', folderId, '本机夹名', added.aweme_id],
  ]);
  await stop();

  pages.length = 0;
  await startWatch(env, config, stops);
  const [restarted] = await waitForStatus(a => a.last_scan.at !== complete.last_scan.at);
  assert.equal(restarted.last_scan.status, 'succeeded');
  assert.equal(restarted.pending_count, 0);
  assert.deepEqual(pages, [['UIFID_TEMP=guest-2', '0'], ['UIFID_TEMP=guest-2', '20']]);
  assert.equal(events.length, 1);

  phase = 'unauthorized';
  await run('watch', 'run-now', '--subscription-id', 'first');
  const [rejected] = await waitForStatus(waiting);
  assert.match(rejected.last_scan.reason, /auth import/);
  assert.equal(events.length, 1);
});
