import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const token = 'fixture-private-session';
const account = { id: '42', name: '测试 B 站账号' };
const authenticated = { platform: 'bilibili', status: 'authenticated', account };

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'opensocialcli-server-'));
  const clientHome = join(workspace, 'client');
  const serverHome = join(workspace, 'server-host');
  const received = [];
  let expiredQuery;
  const platform = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    received.push(url.pathname);
    const canRead = request.headers.cookie?.split('; ').includes(`SESSDATA=${token}`);
    let body;
    switch (url.pathname) {
      case '/x/passport-login/web/qrcode/generate':
        body = { code: 0, data: { url: 'https://www.bilibili.com/fixture-qr', qrcode_key: 'fixture-key' } };
        break;
      case '/x/passport-login/web/qrcode/poll':
        response.setHeader('Set-Cookie', [`SESSDATA=${token}; Path=/; HttpOnly`, 'DedeUserID=42; Path=/']);
        body = { code: 0, data: { code: 0 } };
        break;
      case '/x/web-interface/nav':
        body = canRead ? { code: 0, data: { isLogin: true, mid: 42, uname: account.name } } : { code: -101 };
        break;
      case '/x/v3/fav/folder/created/list-all':
        body = canRead && url.searchParams.get('up_mid') === '42'
          ? { code: 0, data: { list: [{ id: 351, title: '私密收藏夹' }] } } : { code: -403 };
        if (canRead && expiredQuery === 'folders') body = { code: -101 };
        break;
      case '/x/v3/fav/resource/list':
        if (!canRead || url.searchParams.get('media_id') !== '351') {
          body = { code: -403 };
          break;
        }
        body = expiredQuery === 'later-page' && url.searchParams.get('pn') === '2'
          ? { code: -101 }
          : { code: 0, data: { has_more: expiredQuery === 'later-page', medias: [{ bvid: 'BV1TEST00001', title: '私密夹作品' }] } };
        break;
      default:
        response.statusCode = 404;
        body = { code: -404 };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
  const platformUrl = `http://127.0.0.1:${platform.address().port}`;
  t.after(async () => {
    platform.close();
    platform.closeAllConnections();
    await rm(workspace, { recursive: true, force: true });
  });

  function run(home, ...command) {
    return exec(process.execPath, [cli, ...command], {
      env: { ...process.env, OPENSOCIAL_HOME: home, OPENSOCIAL_BILIBILI_TEST_ORIGIN: platformUrl },
      timeout: 12_000,
    });
  }
  return { run, workspace, received, clientHome, serverHome, expireQuery(value) { expiredQuery = value; } };
}

test('B 站在源设备登录，目标设备导入后可独立查询私密夹', async (t) => {
  const { run, workspace, clientHome, serverHome, received } = await fixture(t);
  const local = (...args) => run(clientHome, ...args);
  const target = (...args) => run(serverHome, ...args);
  const filename = join(workspace, 'transfer.json');
  await assert.rejects(target('auth', 'status'), /auth login/);
  const login = await local('auth', 'login', '--platform', 'bilibili');
  assert.match(login.stderr, /扫码/);
  assert.deepEqual(JSON.parse(login.stdout), authenticated);
  await local('auth', 'export', '--output', filename);
  await target('auth', 'import', '--input', filename);
  await rm(filename);
  await rm(clientHome, { recursive: true });
  const status = await target('auth', 'status');
  assert.deepEqual(JSON.parse(status.stdout), authenticated);
  assert.doesNotMatch(login.stdout + login.stderr + status.stdout + status.stderr, new RegExp(token));
  assert.deepEqual(JSON.parse((await target('user', 'favorites', 'folders')).stdout).folders,
    [{ id: '351', title: '私密收藏夹' }]);
  assert.deepEqual(JSON.parse((await target('user', 'favorites', 'list', '--folder-id', '351')).stdout).items,
    [{ id: 'BV1TEST00001', title: '私密夹作品', url: 'https://www.bilibili.com/video/BV1TEST00001' }]);
  assert.equal(received.filter((path) => path.endsWith('/qrcode/generate')).length, 1);
});

test('身份检查通过后，B 站查询中途失效时仍显示续登提示', async (t) => {
  const { run, clientHome, expireQuery, received } = await fixture(t);
  await run(clientHome, 'auth', 'login', '--platform', 'bilibili');

  for (const [query, command, paths] of [
    ['folders', ['user', 'favorites', 'folders'], ['/x/v3/fav/folder/created/list-all']],
    ['later-page', ['user', 'favorites', 'list', '--folder-id', '351'], ['/x/v3/fav/resource/list', '/x/v3/fav/resource/list']],
  ]) {
    expireQuery(query);
    const offset = received.length;
    await assert.rejects(run(clientHome, ...command), (error) => {
      assert.match(error.stderr, /测试 B 站账号.*已过期.*auth login --platform bilibili/);
      assert.equal(error.stdout, '');
      return true;
    });
    assert.deepEqual(received.slice(offset), ['/x/web-interface/nav', ...paths]);
  }
});
