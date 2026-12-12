import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startWatch } from '../test-support/watch-process.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const account = { id: '900719925474099412', name: '抖音用户', unique_id: 'dy.personal' };
const secondAccount = { id: '900719925474099999', name: '抖音用户', unique_id: 'dy.work' };
const authenticated = { platform: 'douyin', status: 'authenticated', account };
const expired = { platform: 'douyin', status: 'expired', account };
const folders = [
  { collects_id: 900719925474099400, collects_id_str: '900719925474099412', collects_name: '私密收藏', status: 0 },
  { collects_id_str: '900719925474099413', collects_name: '公开收藏', status: 1 },
];
const rows = [
  { aweme_id: '900719925474099521', aweme_type: 0, desc: '视频作品', author: { nickname: '甲' } },
  { aweme_id: '900719925474099522', aweme_type: 68, desc: '图文作品' },
  { aweme_id: '900719925474099523', aweme_type: 0, desc: '另一夹的作品' },
];
const items = [
  { id: '900719925474099521', url: 'https://www.douyin.com/video/900719925474099521', title: '视频作品', author: '甲' },
  { id: '900719925474099522', url: 'https://www.douyin.com/note/900719925474099522', title: '图文作品' },
];
const folderItemsPath = '/aweme/v1/web/collects/video/list/';
const folderListPath = '/aweme/v1/web/collects/list/';
const selfPath = '/aweme/v1/web/user/profile/self/';

function json(response, body, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function loginPage(owner, stepped, nextOwner) {
  const rendered = encodeURIComponent(JSON.stringify({
    app: { user: { isLogin: Boolean(owner), info: owner ? { uid: owner.id, nickname: owner.name, unique_id: owner === secondAccount ? undefined : owner.unique_id } : undefined } },
  }));
  return `<!doctype html><script id="RENDER_DATA" type="application/json">${rendered}</script>
    ${owner ? '已登录' : `<button onclick="scan()">登录</button>
      <div id="douyin_login_comp_scan_code" hidden><img aria-label="二维码" width="100" height="100"
        src="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='100'%20height='100'%3E%3Crect%20width='100'%20height='100'/%3E%3C/svg%3E">
        <button hidden>点击刷新</button>
      </div>
      <div id="uc-second-verify" hidden><img aria-label="二维码" width="100" height="100"></div>
      <script>
        function scan() {
          const normal = document.querySelector('#douyin_login_comp_scan_code');
          const verification = document.querySelector('#uc-second-verify');
          normal.hidden = false;
          if (${stepped}) {
            const qr = (color) => 'data:image/svg+xml,' + encodeURIComponent(
              '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="' +
              color + '"/></svg>');
            const refresh = normal.querySelector('button');
            refresh.onclick = () => {
              normal.querySelector('img').src = qr('blue');
              refresh.hidden = true;
            };
            let previous = 0;
            let working = false;
            setInterval(async () => {
              if (working) return;
              working = true;
              try {
                const { stage } = await (await fetch('/fixture-stage')).json();
                if (stage === previous) return;
                previous = stage;
                if (stage === 1) refresh.hidden = false;
                if (stage === 2) {
                  verification.querySelector('img').src = qr('red');
                  verification.hidden = false;
                  await fetch('/fixture-login');
                  window.userInfoStore = { curLoginUserInfo: ${JSON.stringify({ uid: nextOwner.id, nickname: nextOwner.name })} };
                }
                if (stage === 3) location.assign('/fixture-login-return');
              } finally {
                working = false;
              }
            }, 100);
            return;
          }
          setTimeout(async () => {
            await fetch('/fixture-login');
            document.cookie = 'scan:state=confirmed; Path=/';
            document.cookie = 'scan_notice=扫码确认; Path=/';
            location.reload();
          }, 1200);
        }
      </script>`}`;
}

async function douyinFixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'opensocialcli-douyin-test-'));
  const directory = join(home, 'accounts', 'douyin-fixture');
  const folderId = folders[0].collects_id_str;
  const otherId = folders[1].collects_id_str;
  const workspace = {
    session: 1,
    uid: account.id,
    readStatus: 200,
    stallFolders: false,
    oversizeFolders: false,
    invalidFolders: false,
    browserPageLoads: 0,
    stepped: false,
    stage: 0,
    nextOwner: account,
    loginPageOffline: false,
  };
  const activeServers = new Set();
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/fixture-login') {
      const session = workspace.nextOwner === secondAccount ? 'fixture-second' : `fixture-${workspace.session}`;
      response.setHeader('set-cookie', `sessionid=${session}; Path=/; Max-Age=3600; HttpOnly`);
      response.end('ok');
      return;
    }
    if (url.pathname === '/fixture-stage') return json(response, { stage: workspace.stage });
    if (url.pathname === '/fixture-login-return') {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end('<script>location.replace("/")</script>');
      return;
    }

    const cookies = request.headers.cookie?.split('; ') ?? [];
    const owner = cookies.includes('sessionid=fixture-second') ? secondAccount
      : cookies.includes(`sessionid=fixture-${workspace.session}`) ? account : null;
    if (url.pathname === '/') {
      workspace.browserPageLoads += 1;
      if (cookies.includes('scan:state=confirmed')) workspace.sawNonTokenCookie = true;
      if (workspace.loginPageOffline) return json(response, { status_code: 503 }, 503);
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(loginPage(owner, workspace.stepped, workspace.nextOwner));
      return;
    }

    if (request.method !== 'GET') return json(response, { status_code: 405 }, 405);
    if (workspace.readStatus !== 200) return json(response, { status_code: 1 }, workspace.readStatus);
    if (!owner) return json(response, { status_code: 8 }, 401);
    if (url.pathname === selfPath) {
      const uid = owner === secondAccount ? owner.id : workspace.uid;
      const user = uid === null ? null : { uid, nickname: owner.name, unique_id: owner.unique_id };
      return json(response, { data: { status_code: 0, user } });
    }

    const cursor = url.searchParams.get('cursor');
    const count = url.searchParams.get('count');
    if (url.pathname === folderListPath && count === '20') {
      if (!['0', '20'].includes(cursor)) return json(response, { status_code: 400 }, 400);
      if (cursor === '20' && workspace.stallFolders) {
        response.setHeader('content-type', 'application/json');
        response.write('{"status_code":0,');
        return;
      }
      if (cursor === '20' && workspace.oversizeFolders) {
        response.setHeader('content-type', 'application/json');
        response.write('{"status_code":0,');
        response.end(Buffer.alloc(24 * 1024 * 1024, 0x20));
        return;
      }
      if (workspace.invalidFolders) return json(response, { status_code: 0, collects_list: folders, has_more: '不明' });
      const first = cursor === '0';
      return json(response, {
        status_code: 0, collects_list: [folders[first ? 0 : 1]], has_more: first, cursor: 20, total_number: 2,
      });
    }
    if (url.pathname === folderItemsPath && count === '20') {
      const selected = url.searchParams.get('collects_id');
      if (selected === otherId && cursor === '0') return json(response, { status_code: 0, aweme_list: [rows[2]], has_more: 0 });
      if (selected === folderId) {
        if (workspace.handleFolderPage?.(owner, cursor, response)) return;
        if (['0', '20'].includes(cursor)) {
          return json(response, {
            status_code: 0, aweme_list: [rows[cursor === '0' ? 0 : 1]], has_more: cursor === '0' ? 1 : 0, cursor: 20,
          });
        }
      }
    }
    return json(response, { status_code: 404 }, 404);
  });
  t.after(async () => {
    await Promise.all([...activeServers].map((stop) => stop()));
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const env = {
    ...process.env, OPENSOCIAL_HOME: home,
    OPENSOCIAL_DOUYIN_TEST_ORIGIN: `http://127.0.0.1:${server.address().port}`,
  };
  function run(withBrowser, command) {
    const args = command[0] === 'auth' && command[1] === 'login' ? ['--platform', 'douyin', ...command] : command;
    return exec(process.execPath, [cli, ...args], {
      env: withBrowser ? env : { ...env, OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE: join(home, 'no-browser'), DEBUG: 'pw:api' },
      timeout: 25_000,
    });
  }

  return {
    directory, home, workspace, env,
    startWatch: (config) => startWatch(env, config, activeServers),
    login: (...options) => run(true, ['auth', 'login', ...options]),
    run: (...command) => run(false, command),
  };
}

function observeLogin(t, fixture, ...options) {
  const child = spawn(process.execPath, [cli, '--platform', 'douyin', 'auth', 'login', ...options], {
    env: fixture.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exited = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  t.after(async () => { child.kill(); await exited; });
  const path = join(fixture.directory, 'douyin-qr.png');
  let previous;
  return {
    child, exited,
    async nextQr() {
      const deadline = performance.now() + 12_000;
      while (performance.now() < deadline && child.exitCode === null) {
        try {
          const image = await readFile(path);
          if (!image.equals(previous ?? Buffer.alloc(0))) {
            assert.equal((await stat(path)).mode & 0o777, 0o600);
            assert.equal(image.subarray(1, 4).toString(), 'PNG');
            previous = image;
            return image;
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await wait(50);
      }
      assert.fail('没有观察到新的登录二维码。' + stderr);
    },
  };
}

test('抖音扫码时提供私有 PNG，独立进程无需浏览器即可确认同一账号', async (t) => {
  const fixture = await douyinFixture(t);
  const path = join(fixture.directory, 'douyin-qr.png');
  const login = fixture.login();
  const image = await Promise.race([
    login.then(() => null),
    (async () => {
      const deadline = performance.now() + 15_000;
      while (performance.now() < deadline) {
        try {
          const info = await stat(path);
          return { info, png: await readFile(path) };
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await wait(25);
        }
      }
      return null;
    })(),
  ]);
  assert.ok(image);
  assert.equal(image.info.mode & 0o777, 0o600);
  assert.equal(image.png.subarray(1, 4).toString(), 'PNG');
  const { stdout, stderr } = await login;
  assert.ok(stderr.includes(path));
  assert.doesNotMatch(stdout + stderr, /fixture-1/);
  assert.deepEqual(JSON.parse(stdout), authenticated);
  assert.equal(fixture.workspace.sawNonTokenCookie, true);
  const session = JSON.parse(await readFile(join(fixture.directory, 'profiles', account.id + '.json')));
  assert.ok(session.cookies.some(cookie => cookie.name === 'sessionid'));
  assert.ok(!session.cookies.some(cookie => ['scan:state', 'scan_notice'].includes(cookie.name)));
  await assert.rejects(stat(path), { code: 'ENOENT' });
  assert.equal((await stat(join(fixture.directory, 'profiles', account.id + '.json'))).mode & 0o777, 0o600);
  const previousLoads = fixture.workspace.browserPageLoads;
  const status = await fixture.run('auth', 'status');
  assert.deepEqual(JSON.parse(status.stdout), authenticated);
  assert.equal(status.stderr, '');
  assert.equal(fixture.workspace.browserPageLoads, previousLoads);
});

test('抖音添加账号支持换码与二次验证，取消保留 A，成功后 A、B 各自可查', async (t) => {
  const lab = await douyinFixture(t);
  await lab.login();
  lab.workspace.stepped = true;
  lab.workspace.nextOwner = secondAccount;

  const cancelled = observeLogin(t, lab);
  await cancelled.nextQr();
  lab.workspace.stage = 1;
  await cancelled.nextQr();
  lab.workspace.stage = 2;
  await cancelled.nextQr();
  assert.deepEqual(JSON.parse((await lab.run('auth', 'status')).stdout), authenticated);
  cancelled.child.kill('SIGINT');
  const cancelledResult = await cancelled.exited;
  assert.notEqual(cancelledResult.code, 0);
  assert.equal(cancelledResult.stderr.match(/二维码图片保存在/g)?.length, 3);
  assert.match(cancelledResult.stderr, /请用抖音 App 扫码完成二次验证/);
  assert.deepEqual(JSON.parse((await lab.run('auth', 'status')).stdout), authenticated);
  assert.deepEqual((await readdir(lab.directory)).filter((name) => name.startsWith('browser-')), []);
  await assert.rejects(stat(join(lab.directory, 'douyin-qr.png')), { code: 'ENOENT' });

  lab.workspace.stage = 0;
  const confirmed = observeLogin(t, lab);
  await confirmed.nextQr();
  lab.workspace.stage = 2;
  await confirmed.nextQr();
  lab.workspace.stage = 3;
  const second = { ...authenticated, account: secondAccount };
  const result = await confirmed.exited;
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), second);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-second/);
  const listed = JSON.parse((await lab.run('auth', 'list')).stdout).accounts;
  assert.deepEqual(listed.map(entry => entry.name).sort(), [account.name, secondAccount.name].sort());
  assert.deepEqual(listed.map(entry => entry.id).sort(), [account.unique_id, secondAccount.unique_id].sort());
  assert.ok(listed.every(entry => entry.platform === 'douyin' && entry.default === false));
  await assert.rejects(lab.run('auth', 'status'), /--account/);
  for (const identity of [account, secondAccount]) {
    const status = await lab.run('auth', 'status', '--account', 'douyin:' + identity.unique_id);
    assert.deepEqual(JSON.parse(status.stdout).account, identity);
  }
  await assert.rejects(lab.run('auth', 'status', '--account', account.name));
  await assert.rejects(lab.run('auth', 'status', '--account', account.id));
  const unrelated = join(lab.directory, 'browser-user-data');
  await mkdir(unrelated);
  lab.workspace.nextOwner = account;
  lab.workspace.stepped = false;
  const renewed = await lab.login();
  assert.match(renewed.stderr, /二维码图片保存在/);
  assert.deepEqual(JSON.parse(renewed.stdout), authenticated);
  assert.equal(JSON.parse((await lab.run('auth', 'list')).stdout).accounts.length, 2);
  assert.ok((await stat(unrelated)).isDirectory());
  await assert.rejects(lab.login('--switch-account'), /参数无效/);
});

test('抖音 A 正在等待分页时，新登录 B 能独立建基线；移除 A 凭证后取消 A 的在途请求', { timeout: 25_000 }, async (t) => {
  const lab = await douyinFixture(t);
  const calls = [];
  const stalled = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  lab.workspace.handleFolderPage = (owner, cursor, response) => {
    calls.push([owner.id, cursor]);
    if (owner !== account || cursor !== '20') return false;
    response.setHeader('content-type', 'application/json');
    response.write('{"status_code":0,');
    response.once('close', cancelled.resolve);
    stalled.resolve();
    return true;
  };
  const received = [];
  const receiver = createServer((request, response) => {
    received.push(request.url);
    response.writeHead(202).end();
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => { receiver.close(); receiver.closeAllConnections(); });
  const config = join(lab.home, 'watch.json');
  await writeFile(config, JSON.stringify({ subscriptions: [account, secondAccount].map((owner) => ({
    id: `watch-${owner.id}`, platform: 'douyin', type: 'account-folder', account_id: owner.id, folder_id: folders[0].collects_id_str,
    interval_seconds: 60, webhook: { url: `http://127.0.0.1:${receiver.address().port}/receive` },
  })) }));
  await lab.startWatch(config);
  const statuses = async (name) => JSON.parse((await lab.run('watch', 'status', '--account', name)).stdout).subscriptions;
  assert.deepEqual(JSON.parse((await lab.login()).stdout), authenticated);
  await stalled.promise;
  const before = await statuses(account.unique_id);
  assert.equal(before.length, 1);
  assert.equal(before[0].account_id, account.id);
  assert.equal(before[0].baseline_ready, false);

  lab.workspace.nextOwner = secondAccount;
  const switched = await lab.login();
  assert.deepEqual(JSON.parse(switched.stdout).account, secondAccount);
  let current;
  const deadline = performance.now() + 7_000;
  while (performance.now() < deadline) {
    current = await statuses(secondAccount.unique_id);
    if (current[0]?.baseline_ready) break;
    await wait(75);
  }
  assert.equal(current.length, 1);
  assert.equal(current[0].account_id, secondAccount.id);
  assert.equal(current[0].baseline_ready, true);
  assert.equal((await statuses(account.unique_id))[0].baseline_ready, false);
  await rm(join(lab.directory, 'profiles', account.id + '.json'));
  await cancelled.promise;
  assert.deepEqual(calls, [[account.id, '0'], [account.id, '20'], [secondAccount.id, '0'], [secondAccount.id, '20']]);
  assert.deepEqual(received, []);
});

test('抖音本地登录区分浏览器启动失败和页面不可用', async (t) => {
  const lab = await douyinFixture(t);
  await assert.rejects(lab.run('auth', 'login'), (error) => {
    assert.match(error.stderr, /无法启动抖音浏览器/);
    assert.doesNotMatch(error.stderr, /no-browser|二维码图片保存在/);
    return true;
  });
  lab.workspace.loginPageOffline = true;
  await assert.rejects(lab.login(), /无法打开抖音页面/);
});

test('抖音收藏夹沿游标读取全部页面，保留长 ID 和隐私状态', async (t) => {
  const fixture = await douyinFixture(t);
  await fixture.login();
  const result = JSON.parse((await fixture.run('user', 'favorites', 'folders')).stdout);
  assert.deepEqual(result, {
    platform: 'douyin',
    folders: [
      { id: folders[0].collects_id_str, title: '私密收藏', private: true },
      { id: folders[1].collects_id_str, title: '公开收藏', private: false },
    ],
  });
  fixture.workspace.invalidFolders = true;
  await assert.rejects(fixture.run('user', 'favorites', 'folders'), /收藏夹分页响应不完整/);
});

test('按抖音收藏夹 ID 读取指定夹的全部作品，视频和图文链接均正确', async (t) => {
  const fixture = await douyinFixture(t);
  await fixture.login();
  const id = folders[0].collects_id_str;
  const other = folders[1].collects_id_str;
  assert.deepEqual(JSON.parse((await fixture.run('user', 'favorites', 'list', '--folder-id', id)).stdout), {
    platform: 'douyin', folder_id: id, items,
  });
  assert.deepEqual(JSON.parse((await fixture.run('user', 'favorites', 'list', '--folder-id', other)).stdout), {
    platform: 'douyin',
    folder_id: other,
    items: [{ id: rows[2].aweme_id, url: 'https://www.douyin.com/video/900719925474099523', title: '另一夹的作品' }],
  });
  await assert.rejects(fixture.run('user', 'favorites', 'list', '--folder-id', '999'), /没有指定的收藏夹/);
});

test('抖音收藏夹翻过有重叠作品的页面，重复游标不会返回残缺结果', async (t) => {
  const fixture = await douyinFixture(t);
  await fixture.login();
  let nextCursor = 30;
  fixture.workspace.handleFolderPage = (_owner, cursor, response) => {
    if (cursor === '20') {
      json(response, { data: { status_code: 0, aweme_list: [rows[0]], has_more: 1, cursor: nextCursor } });
      return true;
    }
    if (cursor === '30') {
      json(response, { status_code: 0, aweme_list: [rows[1]], has_more: 0 });
      return true;
    }
    return false;
  };
  const id = folders[0].collects_id_str;
  const run = () => fixture.run('user', 'favorites', 'list', '--folder-id', id);
  assert.deepEqual(JSON.parse((await run()).stdout), { platform: 'douyin', folder_id: id, items });

  nextCursor = 20;
  await assert.rejects(run(), (error) => {
    assert.match(error.stderr, /抖音收藏夹作品分页响应不完整/);
    assert.equal(error.stdout, '');
    return true;
  });
});

test('抖音明确区分身份不一致、拒绝访问、网站故障和登录会话过期', async (t) => {
  const fixture = await douyinFixture(t);
  await assert.rejects(fixture.run('auth', 'status'), /auth login/);
  await fixture.login();
  fixture.workspace.uid = '99';
  await assert.rejects(fixture.run('auth', 'status'), /账号不一致/);
  fixture.workspace.uid = account.id;

  fixture.workspace.readStatus = 403;
  await assert.rejects(fixture.run('auth', 'status'), /HTTP 403/);
  await assert.rejects(fixture.run('user', 'favorites', 'folders'), /HTTP 403/);
  fixture.workspace.readStatus = 503;
  await assert.rejects(fixture.run('auth', 'status'), /HTTP 503/);
  fixture.workspace.readStatus = 200;

  fixture.workspace.uid = null;
  assert.deepEqual(JSON.parse((await fixture.run('auth', 'status')).stdout), expired);
  fixture.workspace.uid = account.id;
  fixture.workspace.session += 1;
  assert.deepEqual(JSON.parse((await fixture.run('auth', 'status')).stdout), expired);
  await assert.rejects(fixture.run('user', 'favorites', 'folders'), /抖音用户.*过期.*auth login --platform douyin/);
  assert.deepEqual(JSON.parse((await fixture.login()).stdout), authenticated);
  assert.deepEqual(JSON.parse((await fixture.run('auth', 'status')).stdout), authenticated);
});

test('抖音测试资料与正式凭证和浏览器目录隔离', async (t) => {
  const fixture = await douyinFixture(t);
  const real = join(fixture.home, 'accounts', 'douyin');
  await mkdir(join(real, 'browser'), { recursive: true });
  const profileMarker = join(real, 'browser', 'keep-fixture-out');
  await mkdir(join(real, 'profiles'));
  const sessionFile = join(real, 'profiles', account.id + '.json');
  const marker = 'private-session-marker';
  await Promise.all([writeFile(profileMarker, 'kept'), writeFile(sessionFile, marker)]);
  await assert.rejects(fixture.run('auth', 'status'), /auth login/);
  assert.deepEqual(JSON.parse((await fixture.login()).stdout), authenticated);
  assert.deepEqual(JSON.parse((await fixture.run('auth', 'status')).stdout), authenticated);
  assert.equal(await readFile(profileMarker, 'utf8'), 'kept');
  assert.equal(await readFile(sessionFile, 'utf8'), marker);
});

test('抖音后续页正文停滞时返回失败，之后可用同一会话重新读取', async (t) => {
  const fixture = await douyinFixture(t);
  await fixture.login();
  fixture.workspace.stallFolders = true;
  await assert.rejects(fixture.run('user', 'favorites', 'folders'), (error) => {
    assert.match(error.stderr, /抖音只读接口返回了无法读取的响应/);
    assert.equal(error.stdout, '');
    return true;
  });
  fixture.workspace.stallFolders = false;
  fixture.workspace.oversizeFolders = true;
  await assert.rejects(fixture.run('user', 'favorites', 'folders'), (error) => {
    assert.match(error.stderr, /抖音读取响应过大/);
    assert.equal(error.stdout, '');
    return true;
  });
  fixture.workspace.oversizeFolders = false;
  const result = JSON.parse((await fixture.run('user', 'favorites', 'folders')).stdout);
  assert.equal(result.folders.length, 2);
});
