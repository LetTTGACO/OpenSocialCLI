import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const account = { id: '900719925474099411', name: '测试账号', unique_id: 'fixture.work' };

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function listen(t, handle) {
  const server = createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function workspace(t) {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-cli-errors-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, OPENSOCIAL_HOME: home };
  for (const key of [
    'OPENSOCIAL_PLATFORM', 'OPENSOCIAL_SERVER_URL', 'OPENSOCIAL_SERVER_KEY',
    'OPENSOCIAL_BILIBILI_TEST_ORIGIN', 'OPENSOCIAL_DOUYIN_TEST_ORIGIN',
  ]) delete env[key];
  env.OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE = join(home, 'no-browser');
  return {
    home, env,
    run(args, overrides) {
      return exec(process.execPath, [cli, ...args], { env: { ...env, ...overrides }, timeout: 8_000 });
    },
  };
}

async function fixture(t) {
  const lab = await workspace(t);
  const state = { status: 200, expired: false, calls: 0 };
  const origin = await listen(t, (request, response) => {
    state.calls += 1;
    const url = new URL(request.url, 'http://localhost');
    if (request.headers.cookie !== 'sessionid=authorized-fixture-cookie') return reply(response, 401, {});
    if (state.status !== 200) return reply(response, state.status, { message: 'UPSTREAM-FIXTURE-SECRET' });
    if (url.pathname === '/aweme/v1/web/user/profile/self/') {
      const user = state.expired ? null : { uid_str: account.id, nickname: account.name, unique_id: account.unique_id };
      return reply(response, 200, { status_code: 0, user });
    }
    return reply(response, 404, {});
  });
  lab.env.OPENSOCIAL_DOUYIN_TEST_ORIGIN = origin;
  const session = {
    version: 1, account, userAgent: 'OpenSocialCLI loopback fixture',
    cookies: [{ name: 'sessionid', value: 'authorized-fixture-cookie', domain: '127.0.0.1', path: '/', expires: -1,
      secure: false, httpOnly: true, sameSite: 'Lax' }],
  };
  const directory = join(lab.home, 'accounts', 'douyin-fixture', 'profiles');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, account.id + '.json'), JSON.stringify(session), { mode: 0o600 });
  return { ...lab, state };
}

async function assertFailure(lab, code, args, overrides) {
  await assert.rejects(lab.run(['--json-errors', ...args], overrides), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.doesNotMatch(error.stderr, /FIXTURE-SECRET|authorized-fixture-cookie/);
    const failure = JSON.parse(error.stderr);
    assert.deepEqual(Object.keys(failure).sort(), ['code', 'message']);
    assert.equal(failure.code, code);
    assert.ok(failure.message.length > 0);
    return true;
  });
}

test('本机保存的会话损坏时，两平台都提示重新登录', async (t) => {
  const lab = await fixture(t);
  lab.env.OPENSOCIAL_BILIBILI_TEST_ORIGIN = lab.env.OPENSOCIAL_DOUYIN_TEST_ORIGIN;
  for (const platform of ['douyin', 'bilibili']) {
    const directory = join(lab.home, 'accounts', platform + '-fixture', 'profiles');
    await mkdir(directory, { recursive: true });
    const path = join(directory, account.id + '.json');
    await writeFile(path, 'AUTH-FIXTURE-SECRET');
    await assertFailure(lab, 'AUTH_REQUIRED', ['auth', 'status']);
    await rm(path);
  }
});

test('已移除的点赞命令和参数在请求前拒绝，结构化错误不回显未知参数', async (t) => {
  const lab = await fixture(t);
  await assertFailure(lab, 'INVALID_ARGUMENT', ['user', 'likes', 'list']);
  await assertFailure(lab, 'INVALID_ARGUMENT', ['--account', account.unique_id, 'user', 'likes', 'list']);
  await assertFailure(lab, 'INVALID_ARGUMENT', ['user', 'favorites', 'folders', '--limit', '3']);
  await assertFailure(lab, 'INVALID_ARGUMENT', ['user', 'favorites', 'folders', '--all']);
  await assertFailure(lab, 'INVALID_ARGUMENT', ['--token=ARG-FIXTURE-SECRET']);
  await assert.rejects(lab.run(['--token=ARG-FIXTURE-SECRET']), (error) => {
    assert.match(error.stderr, /参数无效/);
    assert.doesNotMatch(error.stderr, /FIXTURE-SECRET/);
    return true;
  });
  assert.equal(lab.state.calls, 0);
});

test('结构化错误区分配置、会话和平台失败，成功的 auth status 仍输出原 JSON', async (t) => {
  const empty = await workspace(t);
  const douyin = ['--account', account.name];
  const folders = [...douyin, 'user', 'favorites', 'folders'];
  await assertFailure(empty, 'AUTH_REQUIRED', ['user', 'favorites', 'folders']);
  await assertFailure(empty, 'AUTH_REQUIRED', ['auth', 'status']);
  await assertFailure(empty, 'AUTH_REQUIRED', ['auth', 'status'], { OPENSOCIAL_PLATFORM: 'invalid' });

  const lab = await fixture(t);
  lab.state.expired = true;
  await assertFailure(lab, 'SESSION_EXPIRED', folders);
  const expired = await lab.run(['--json-errors', ...douyin, 'auth', 'status']);
  assert.equal(expired.stderr, '');
  assert.deepEqual(JSON.parse(expired.stdout), { platform: 'douyin', status: 'expired', account });
  lab.state.expired = false;
  lab.state.status = 503;
  await assertFailure(lab, 'PLATFORM_READ_FAILED', folders);

  const unusableHome = join(lab.home, 'HOME-FIXTURE-SECRET');
  await writeFile(unusableHome, 'blocked');
  await assertFailure(lab, 'UNEXPECTED_ERROR', ['auth', 'status'], { OPENSOCIAL_HOME: unusableHome });
});
