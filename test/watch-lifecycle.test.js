import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { localBilibili } from '../src/local-accounts.js';
import { readWatchStatus } from '../src/server.js';
import { watchTimingArgs } from '../test-support/watch-process.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);

async function waitFor(check) {
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(50);
  }
  assert.fail('等待监听状态超时');
}

test('监听独占数据目录，正常和强制退出后能读取最后扫描并立即重启', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-watch-process-'));
  const account = { id: '42', name: 'fixture' };
  const items = [];
  let heldDelivery;
  const upstream = createServer((request, response) => {
    if (request.url === '/receive') {
      heldDelivery = response;
      return;
    }
    let data;
    if (request.url.startsWith('/x/web-interface/nav')) {
      data = { isLogin: true, mid: account.id, uname: account.name };
    } else {
      data = { info: { id: '351', media_count: items.length }, has_more: false, medias: items };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ code: 0, data }));
  });
  const children = new Map();
  t.after(async () => {
    for (const [child, done] of children) {
      child.kill('SIGKILL');
      await done;
    }
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const config = join(home, 'subscriptions.json');
  await writeFile(config, JSON.stringify({ subscriptions: [{
    id: 'one', platform: 'bilibili', type: 'account-folder', account_id: account.id, folder_id: '351', interval_seconds: 1,
    webhook: { url: origin + '/receive' },
  }] }));
  await mkdir(join(home, 'server'));
  const oldFile = join(home, 'server', 'watch-status.json');
  await writeFile(oldFile, 'unrelated data');
  await localBilibili(home, origin).save({ account, cookie: 'SESSDATA=name' });
  const status = () => readWatchStatus({ home, testOrigin: origin, platform: 'bilibili', accountId: account.id });
  assert.deepEqual(await status(), { process_status: 'never_started', platform: 'bilibili', subscriptions: [] });

  const env = { ...process.env, OPENSOCIAL_HOME: home, OPENSOCIAL_BILIBILI_TEST_ORIGIN: origin };
  const args = [cli, 'server', '--config', config];
  const launch = async () => {
    const child = spawn(process.execPath, [...watchTimingArgs, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const done = once(child, 'exit');
    children.set(child, done);
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(8_000) }),
      done.then(() => { throw new Error('监听意外退出'); })]);
    lines.close();
    assert.equal(JSON.parse(line).status, 'running');
    return async (signal) => { child.kill(signal); await done; children.delete(child); };
  };

  let lastScan;
  for (const signal of ['SIGKILL', 'SIGTERM']) {
    const stop = await launch();
    await assert.rejects(exec(process.execPath, args, { env, timeout: 5_000 }), /已有监听进程/);
    const before = await waitFor(async () => {
      const view = await status();
      const scan = view.subscriptions[0]?.last_scan;
      return view.process_status === 'running' && scan?.status === 'succeeded' && scan.at !== lastScan && scan;
    });
    lastScan = before.at;
    let lastCommitted = before;
    if (signal === 'SIGTERM') {
      items.push({ bvid: 'BV1TEST00003', title: 'fixture', upper: { name: 'fixture' } });
      await waitFor(() => heldDelivery);
      lastCommitted = (await status()).subscriptions[0].last_scan;
      const stopping = stop(signal);
      // The first instance still owns the directory while waiting for its webhook.
      await assert.rejects(exec(process.execPath, args, { env, timeout: 5_000 }), /已有监听进程/);
      heldDelivery.writeHead(204).end();
      await stopping;
    } else {
      await stop(signal);
    }
    const after = await status();
    assert.equal(after.process_status, 'stopped');
    assert.deepEqual(after.subscriptions[0].last_scan, lastCommitted);
    assert.equal(after.subscriptions[0].baseline_ready, true);
    if (heldDelivery) {
      assert.equal(after.subscriptions[0].last_delivery.http_status, 204);
      assert.equal(after.subscriptions[0].pending_count, 0);
    }
  }
  assert.equal(await readFile(oldFile, 'utf8'), 'unrelated data');
});

test('Linux 上未被父进程回收的监听进程不占用目录', { skip: process.platform !== 'linux', timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-watch-zombie-'));
  // Hold the parent after its listener starts, so SIGKILL leaves a genuine zombie.
  const parent = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    const listener = spawn(process.execPath, [process.argv[1], 'server'], { stdio: ['ignore', 'pipe', 'inherit'] });
    listener.stdout.once('data', () => {
      process.stdout.write(String(listener.pid) + '\\n', () => process.kill(process.pid, 'SIGSTOP'));
    });
  `, cli], { env: { ...process.env, OPENSOCIAL_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  const parentDone = once(parent, 'exit');
  let pid;
  t.after(async () => {
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    parent.kill('SIGCONT');
    parent.kill('SIGKILL');
    await parentDone;
    await rm(home, { recursive: true, force: true });
  });
  const reader = createInterface({ input: parent.stdout });
  const [line] = await once(reader, 'line', { signal: AbortSignal.timeout(8_000) });
  reader.close();
  pid = Number(line);
  const stateOf = async (processId) => {
    const text = await readFile(`/proc/${processId}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ')[0];
  };
  await waitFor(async () => (await stateOf(parent.pid)) === 'T');
  process.kill(pid, 'SIGKILL');
  await waitFor(async () => (await stateOf(pid)) === 'Z');
  assert.equal((await readWatchStatus({ home })).process_status, 'stopped');
  const { startServer } = await import('../src/server.js');
  const replacement = await startServer({ home });
  try {
    assert.equal((await readWatchStatus({ home })).process_status, 'running');
  } finally {
    await replacement.close();
  }
});
