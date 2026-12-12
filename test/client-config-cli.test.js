import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { localBilibili, localDouyin } from '../src/local-accounts.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);

async function workspace(t) {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-client-config-'));
  const env = { ...process.env, OPENSOCIAL_HOME: home };
  for (const name of [
    'OPENSOCIAL_PLATFORM', 'OPENSOCIAL_SERVER_URL', 'OPENSOCIAL_SERVER_KEY',
    'OPENSOCIAL_BILIBILI_TEST_ORIGIN', 'OPENSOCIAL_DOUYIN_TEST_ORIGIN',
  ]) delete env[name];
  t.after(() => rm(home, { recursive: true, force: true }));
  return {
    home, env,
    async run(command, overrides) {
      const { stdout } = await exec(process.execPath, [cli, ...command], { env: { ...env, ...overrides }, timeout: 5_000 });
      return JSON.parse(stdout);
    },
  };
}

test('version 和 --version 从其他目录读取包版本，不受客户端配置影响', async (t) => {
  const { home, env } = await workspace(t);
  const blockedHome = join(home, 'blocked-home');
  await writeFile(blockedHome, 'fixture file');
  const options = {
    cwd: home,
    env: {
      ...env, OPENSOCIAL_HOME: blockedHome, OPENSOCIAL_PLATFORM: 'invalid', OPENSOCIAL_SERVER_URL: 'not an origin',
      OPENSOCIAL_SERVER_KEY: '', OPENSOCIAL_DOUYIN_TEST_ORIGIN: 'not an origin',
    },
    timeout: 5_000,
  };
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const command of ['version', '--version']) {
    const { stdout, stderr } = await exec(process.execPath, [cli, command], options);
    assert.equal(stdout, version + '\n');
    assert.equal(stderr, '');
  }
  const { stdout } = await exec(process.execPath, [cli, '--help'], options);
  assert.match(stdout, /version.*--version/);
});

async function inTerminal(env, args, replies) {
  const simulate = 'process.stdin.isTTY = true; process.stderr.isTTY = true;';
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(simulate), cli, ...args],
    { env, timeout: 8000 });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
    if (chunk.includes('请输入序号：') && replies.length) child.stdin.write(replies.shift() + '\n');
  });
  const [code] = await once(child, 'close');
  return { stdout, stderr, code };
}

test('全局默认账号跟随真实身份改名，临时选择不会更改它，确认退出后清除', async (t) => {
  const { home, env, run } = await workspace(t);
  const user = localBilibili(home);
  const save = (id, name) => user.save({ account: { id, name }, cookie: 'SESSDATA=fixture' });
  assert.deepEqual(await run(['config', 'show']), { account: null });
  assert.deepEqual(await run(['auth', 'logout']), { status: 'not_logged_in' });
  await save('7', '个人号');
  await run(['config', 'set', 'account', '个人号']);
  await save('9', '工作号');
  await save('7', '新昵称');
  const list = () => run(['auth', 'list']);
  assert.deepEqual((await list()).accounts.find(a => a.default), { platform: 'bilibili', name: '新昵称', id: '7', default: true });
  const logout = ['auth', 'logout', '--account', '新昵称'];
  await assert.rejects(run(logout), /交互终端/);
  const cancel = await inTerminal(env, logout, ['1']);
  assert.equal(cancel.code, 0, cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).status, 'cancelled');
  assert.equal((await list()).accounts.length, 2);
  assert.equal((await stat(join(home, 'client', 'account.json'))).mode & 0o777, 0o600);
  const done = await inTerminal(env, logout, ['2']);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(JSON.parse(done.stdout).status, 'logged_out');
  assert.deepEqual(await run(['config', 'show']), { account: null });
  assert.deepEqual((await list()).accounts, [{ platform: 'bilibili', name: '工作号', id: '9', default: false }]);
  await run(['config', 'set', 'account', '工作号']);
  await run(['config', 'unset', 'account']);
  assert.deepEqual(await run(['config', 'show']), { account: null });
});

test('退出多个账号时先选择再确认，包括有默认账号时', async (t) => {
  const { home, env, run } = await workspace(t);
  const user = localBilibili(home);
  await user.save({ account: { id: '1', name: 'A' }, cookie: 'a' });
  await user.save({ account: { id: '2', name: 'B' }, cookie: 'b' });
  await run(['config', 'set', 'account', 'A']);
  const done = await inTerminal(env, ['auth', 'logout'], ['2', '2']);
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(JSON.parse(done.stdout), { platform: 'bilibili', name: 'B', id: '2', status: 'logged_out' });
  assert.deepEqual(await run(['config', 'show']), { account: { platform: 'bilibili', name: 'A', id: '1' }});
});

test('旧远程地址、密钥和配置不会改变本机查询，已移除的参数会被拒绝', async (t) => {
  const { home, run } = await workspace(t);
  await localBilibili(home).save({ account: { id: '1', name: '本机账号' }, cookie: 'fixture' });
  const legacy = { OPENSOCIAL_SERVER_URL: 'not an origin', OPENSOCIAL_SERVER_KEY: 'private-fixture-value' };
  assert.deepEqual(await run(['config', 'show'], { ...legacy, OPENSOCIAL_PLATFORM:'invalid' }), { account: null });
  for (const command of [
    ['config','set','platform','douyin'], ['auth','login','--switch-account'], ['--platform','bilibili','auth','status'],
    ['--local', 'auth', 'status'], ['--server', 'http://127.0.0.1:1', 'auth', 'status'],
    ['server', '--listen', '127.0.0.1'], ['server', '--port', '0'], ['config', 'set', 'server', 'http://127.0.0.1:1'],
  ]) {
    await assert.rejects(run(['--json-errors', ...command], legacy), (error) => {
      assert.equal(error.stdout, '');
      assert.equal(JSON.parse(error.stderr).code, 'INVALID_ARGUMENT');
      assert.doesNotMatch(error.stderr, /private-fixture-value/);
      return true;
    });
  }
});

test('本机双平台状态按固定顺序展示，首次运行没有监听历史', async (t) => {
  const { run } = await workspace(t);
  const command = ['watch', 'status', '--all-platforms'];
  assert.deepEqual(await run(command, { OPENSOCIAL_PLATFORM: 'invalid' }), {
    process_status: 'never_started',
    platforms: [{ platform: 'bilibili', subscriptions: [] }, { platform: 'douyin', subscriptions: [] }],
  });
  for (const invalid of [[...command, '--platform', 'douyin'], ['auth', 'status', '--all-platforms']]) {
    await assert.rejects(run(['--json-errors', ...invalid]), (error) => {
      assert.equal(error.stdout, '');
      assert.equal(JSON.parse(error.stderr).code, 'INVALID_ARGUMENT');
      return true;
    });
  }
});

test('公开 ID 可以限定平台，默认账号用稳定身份绑定，抖音号变更后仍生效', async (t) => {
  const { home, run } = await workspace(t);
  const bili = localBilibili(home);
  const dy = await localDouyin(home);
  await bili.save({ account: { id: '12345', name: '同名' }, cookie: 'SESSDATA=fixture' });
  const session = { version: 1, account: { id: '77', name: '同名', unique_id: '12345' }, cookies: [], userAgent: 'fixture' };
  await dy.save(session);
  await assert.rejects(run(['config', 'set', 'account', '12345']), /多个账号匹配/);
  await run(['config', 'set', 'account', 'douyin:12345']);
  await dy.save({ ...session, account: { ...session.account, unique_id: 'new_handle' } });
  assert.deepEqual(await run(['config', 'show']), { account: { platform: 'douyin', name: '同名', id: 'new_handle' } });
  await assert.rejects(run(['config', 'set', 'account', 'douyin:77']), /找不到/);
  await run(['config', 'set', 'account', 'bilibili:12345']);
  assert.deepEqual(await run(['config', 'show']), { account: { platform: 'bilibili', name: '同名', id: '12345' } });
});
