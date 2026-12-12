import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import decodeQR from 'qr/decode.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);

async function biliFixture(t, handleRequest, prepareHome = async () => {}) {
  const home = await mkdtemp(join(tmpdir(), 'opensocialcli-test-'));
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    response.setHeader('Content-Type', 'application/json');
    const body = handleRequest(url, request, response);
    response.end(JSON.stringify(body));
  });
  t.after(async () => {
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await prepareHome(home);

  const options = {
    env: { ...process.env, OPENSOCIAL_HOME: home, OPENSOCIAL_BILIBILI_TEST_ORIGIN: `http://127.0.0.1:${server.address().port}` },
    timeout: 12_000,
  };
  function run(...command) {
    const prefix = command[0] === 'auth' && command[1] === 'login' ? ['--platform', 'bilibili'] : [];
    return exec(process.execPath, [cli, ...prefix, ...command], options);
  }
  run.terminal = (input, ...command) => {
    const tty = 'data:text/javascript,process.stdin.isTTY=true;process.stderr.isTTY=true;';
    const result = exec(process.execPath, ['--import', tty + 'process.stdout.isTTY=true', cli, ...command], options);
    result.child.stdin.end(input);
    return result;
  };
  return run;
}

const account = { id: '42', name: 'B 站用户' };
const authenticated = { platform: 'bilibili', status: 'authenticated', account };
const qrUrl = 'https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=01234567890123456789012345678901&from=';

function signedInBili(url, request, response, session = 'fixture-valid') {
  switch (url.pathname) {
    case '/x/passport-login/web/qrcode/generate':
      return { code: 0, data: { url: qrUrl, qrcode_key: 'fixture-qr' } };
    case '/x/passport-login/web/qrcode/poll':
      if (url.searchParams.get('qrcode_key') !== 'fixture-qr') return { code: -400 };
      response.setHeader('Set-Cookie', [`SESSDATA=${session}; Domain=.bilibili.com; Path=/; HttpOnly`, 'DedeUserID=42; Path=/']);
      return { code: 0, data: { code: 0 } };
    case '/x/web-interface/nav':
      if (!request.headers.cookie?.split('; ').includes(`SESSDATA=${session}`)) {
        return { code: -101, data: { isLogin: false } };
      }
      return { code: 0, data: { isLogin: true, mid: 42, uname: 'B 站用户' } };
    default:
      response.statusCode = 404;
      return { code: -404 };
  }
}

test('扫码登录后，新的 CLI 进程仍能确认 B 站账号', async (t) => {
  const run = await biliFixture(t, signedInBili);
  const login = await run.terminal('2\n', 'auth', 'login');
  assert.match(login.stderr, /抖音/);
  assert.match(login.stderr, /B 站/);
  assert.match(login.stderr, /扫码/);
  assert.doesNotMatch(login.stderr + login.stdout, /fixture-valid/);
  assert.match(login.stdout, /B 站 · B 站用户（42）\s+已登录/);
  assert.deepEqual(JSON.parse((await run('auth', 'status')).stdout), authenticated);
});

test('B 站扫码以平台身份区分同名账号，改名重登只更新原账号', async (t) => {
  const owners = [{ id: '42', name: '个人号' }, { id: '43', name: '个人号' }];
  let scanning = owners[0];
  let privateReads = 0;
  const run = await biliFixture(t, (url, request, response) => {
    if (url.pathname.endsWith('/qrcode/poll')) {
      response.setHeader('Set-Cookie', [`SESSDATA=fixture-${scanning.id}; Path=/`, `DedeUserID=${scanning.id}; Path=/`]);
      return { code: 0, data: { code: 0 } };
    }
    if (url.pathname.endsWith('/qrcode/generate')) return signedInBili(url, request, response);
    const owner = owners.find(entry => request.headers.cookie?.split('; ').includes(`SESSDATA=fixture-${entry.id}`));
    if (!owner) return { code: -101 };
    if (url.pathname === '/x/web-interface/nav') return { code: 0, data: { isLogin: true, mid: owner.id, uname: owner.name } };
    if (url.pathname === '/x/v3/fav/folder/created/list-all') {
      privateReads++;
      assert.equal(url.searchParams.get('up_mid'), owner.id);
      return { code: 0, data: { list: [{ id: Number(owner.id), title: owner.name + '的收藏' }] } };
    }
    return { code: -404 };
  });

  await run('auth', 'login');
  scanning = owners[1];
  const adding = await run.terminal('2\n', 'auth', 'login');
  assert.match(adding.stderr, /请选择登录平台/);
  const sameNames = JSON.parse((await run('auth', 'list')).stdout).accounts;
  assert.deepEqual(sameNames.map(entry => entry.name), ['个人号', '个人号']);
  assert.deepEqual(sameNames.map(entry => entry.id).sort(), ['42', '43']);
  await assert.rejects(run('--account', '个人号', 'user', 'favorites', 'folders'));
  assert.equal(privateReads, 0);

  const visible = (await run.terminal('', 'auth', 'list')).stdout;
  for (const owner of owners) assert.match(visible, new RegExp('B 站[^\n]*个人号[^\n]*' + owner.id));
  const chosen = sameNames.findIndex(entry => entry.id === '43') + 1;
  const selected = await run.terminal(chosen + '\n', 'user', 'favorites', 'folders');
  for (const owner of owners) assert.match(selected.stderr, new RegExp('个人号[^\n]*' + owner.id));
  assert.deepEqual(JSON.parse(selected.stdout).folders, [{ id: '43', title: '个人号的收藏' }]);
  for (const key of ['42', 'bilibili:42']) {
    const result = await run('--account', key, 'auth', 'status');
    assert.equal(JSON.parse(result.stdout).account.id, '42');
  }

  scanning.name = '工作号';
  await run('auth', 'login');
  const renamed = JSON.parse((await run('auth', 'list')).stdout).accounts;
  assert.deepEqual(renamed.map(entry => entry.name).sort(), ['个人号', '工作号'].sort());
  for (const owner of owners) {
    const read = JSON.parse((await run('--account', owner.name, 'user', 'favorites', 'folders')).stdout);
    assert.deepEqual(read.folders, [{ id: owner.id, title: owner.name + '的收藏' }]);
  }
});

test('测试平台不读取或替换同目录的真实会话', async (t) => {
  const original = JSON.stringify({ account, cookie: 'SESSDATA=real-session-marker' });
  const receivedCookies = [];
  let realSessionPath;
  const run = await biliFixture(t, (url, request, response) => {
    if (request.headers.cookie) receivedCookies.push(request.headers.cookie);
    return signedInBili(url, request, response);
  }, async (home) => {
    const directory = join(home, 'accounts', 'bilibili', 'profiles');
    await mkdir(directory, { recursive: true });
    realSessionPath = join(directory, account.id + '.json');
    await writeFile(realSessionPath, original, { mode: 0o600 });
  });

  await assert.rejects(run('auth', 'status'), /auth login/);
  await run('auth', 'login');
  assert.deepEqual(JSON.parse((await run('auth', 'status')).stdout), authenticated);
  assert.doesNotMatch(receivedCookies.join(' '), /real-session-marker/);
  assert.equal(await readFile(realSessionPath, 'utf8'), original);
});

test('本机会话损坏时，CLI 提示续登且不输出凭据', async (t) => {
  const run = await biliFixture(t, signedInBili, async (home) => {
    const invalid = JSON.stringify({ account, cookie: 'SESSDATA=damaged\nprivate-session-marker' });
    const directory = join(home, 'accounts', 'bilibili-fixture', 'profiles');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, account.id + '.json'), invalid, { mode: 0o600 });
  });

  await assert.rejects(run('auth', 'status'), (error) => {
    assert.match(error.stderr, /请重新运行 auth login/);
    assert.doesNotMatch(error.stderr + error.stdout, /private-session-marker/);
    return true;
  });
});

test('登录二维码可从 80 列宽的终端输出解码', async (t) => {
  const run = await biliFixture(t, signedInBili);
  const { stderr } = await run('auth', 'login');
  const colored = /\x1b\[97;40m([█▀▄ \n]+)\x1b\[0m/.exec(stderr);
  assert.ok(colored, '二维码使用白色前景和黑色背景');

  const rows = colored[1].trimEnd().split('\n');
  const columns = rows[0].length;
  assert.ok(columns <= 80);
  const scale = 4;
  const width = columns * scale;
  const height = rows.length * 2 * scale;
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const row = rows[Math.floor(y / (scale * 2))];
    const upper = y % (scale * 2) < scale;
    for (let x = 0; x < width; x++) {
      const glyph = row[Math.floor(x / scale)];
      const light = glyph === '█' || glyph === (upper ? '▀' : '▄');
      const offset = (y * width + x) * 3;
      pixels.fill(light ? 255 : 0, offset, offset + 3);
    }
  }
  assert.equal(decodeQR({ width, height, data: pixels }), qrUrl);
});

test('独立 CLI 返回当前 B 站账号的收藏夹名称和 ID', async (t) => {
  const run = await biliFixture(t, (url, request, response) => {
    if (url.pathname === '/x/v3/fav/folder/created/list-all') {
      if (url.searchParams.get('up_mid') !== '42' || !request.headers.cookie?.includes('SESSDATA=fixture-valid')) {
        return { code: -101 };
      }
      return { code: 0, data: { list: [{ id: 357, title: '我的收藏' }, { id: '820', title: '稍后参考' }] } };
    }
    return signedInBili(url, request, response);
  });

  await run('auth', 'login');
  assert.deepEqual(JSON.parse((await run('user', 'favorites', 'folders')).stdout), {
    platform: 'bilibili',
    folders: [{ id: '357', title: '我的收藏' }, { id: '820', title: '稍后参考' }],
  });
});

test('按收藏夹 ID 查询各自的作品，并读取收藏夹的后续页面', async (t) => {
  const favorites = new Map([
    ['357', [
      [{ bvid: 'BV1TEST00001', title: '第一页', upper: { name: '甲' } }],
      [
        { id: 59, type: 2, attr: 9, bvid: 'BV1TEST00006', title: '已失效视频' },
        { bvid: 'BV1TEST00002', title: '第二页' },
        { id: 64, type: 12, bvid: '', title: '声音作品', upper: { name: '丁' } },
        { id: 66, type: 21, title: '视频合集' },
      ],
    ]],
    ['820', [[{ bv_id: 'BV1TEST00003', title: '另一夹', upper: { name: '乙' } }]]],
    ['821', [null]],
  ]);
  const run = await biliFixture(t, (url, request, response) => {
    if (url.pathname === '/x/v3/fav/resource/list') {
      if (!request.headers.cookie?.includes('SESSDATA=fixture-valid')) return { code: -101 };
      const folderId = url.searchParams.get('media_id');
      const pages = favorites.get(folderId);
      const page = Number(url.searchParams.get('pn'));
      if (!pages || page < 1 || page > pages.length) return { code: -400 };
      return { code: 0, data: { info: { id: Number(folderId) }, medias: pages[page - 1], has_more: page < pages.length } };
    }
    return signedInBili(url, request, response);
  });
  await run('auth', 'login');

  assert.deepEqual(JSON.parse((await run('user', 'favorites', 'list', '--folder-id', '357')).stdout), {
    platform: 'bilibili',
    folder_id: '357',
    items: [
      { id: 'BV1TEST00001', url: 'https://www.bilibili.com/video/BV1TEST00001', title: '第一页', author: '甲' },
      { id: 'BV1TEST00002', url: 'https://www.bilibili.com/video/BV1TEST00002', title: '第二页' },
      { id: 'au64', url: 'https://www.bilibili.com/audio/au64', title: '声音作品', author: '丁' },
    ],
  });
  assert.deepEqual(JSON.parse((await run('user', 'favorites', 'list', '--folder-id', '820')).stdout), {
    platform: 'bilibili',
    folder_id: '820',
    items: [{ id: 'BV1TEST00003', url: 'https://www.bilibili.com/video/BV1TEST00003', title: '另一夹', author: '乙' }],
  });
  assert.deepEqual(JSON.parse((await run('user', 'favorites', 'list', '--folder-id', '821')).stdout), {
    platform: 'bilibili', folder_id: '821', items: [],
  });
});

test('收藏夹后续页面无法确认时，CLI 报错且不返回第一批作为完整结果', async (t) => {
  const videos = [{ bvid: 'BV1TEST00001' }, { bvid: 'BV1TEST00002' }];
  let secondPage;
  const run = await biliFixture(t, (url, request, response) => {
    if (url.pathname === '/x/v3/fav/resource/list') {
      const data = url.searchParams.get('pn') === '1'
        ? { info: { id: 357 }, medias: videos, has_more: true }
        : secondPage;
      return { code: 0, data };
    }
    return signedInBili(url, request, response);
  });
  await run('auth', 'login');

  for (const [data, message] of [
    [{ medias: [...videos].reverse(), has_more: false }, /收藏夹分页重复/],
    [{ medias: [], has_more: true }, /收藏夹分页缺少作品/],
    [{ medias: [] }, /收藏夹分页响应不完整/],
    [{ info: { id: 820 }, medias: [], has_more: false }, /收藏夹分页响应不完整/],
  ]) {
    secondPage = data;
    await assert.rejects(run('user', 'favorites', 'list', '--folder-id', '357'), (error) => {
      assert.match(error.stderr, message);
      assert.equal(error.stdout, '');
      return true;
    });
  }
  await assert.rejects(run('user', 'favorites', 'list'), /请用 --folder-id/);
  await assert.rejects(run('user', 'favorites', 'list', '--folder-id', 'bad-id'), /请用 --folder-id/);
});

test('B 站会话过期后，通过同一条登录命令恢复查询', async (t) => {
  let validCookie = 'fixture-first-login';
  let qrExpired = false;
  const run = await biliFixture(t, (url, request, response) => {
    if (url.pathname === '/x/passport-login/web/qrcode/poll' && qrExpired) {
      return { code: 0, data: { code: 86038 } };
    }
    if (url.pathname === '/x/v3/fav/folder/created/list-all') {
      if (!request.headers.cookie?.includes(`SESSDATA=${validCookie}`)) return { code: -101 };
      return { code: 0, data: { list: [{ id: 357, title: '我的收藏' }] } };
    }
    return signedInBili(url, request, response, validCookie);
  });

  await assert.rejects(run('auth', 'status'), /auth login/);
  await run('auth', 'login');
  validCookie = 'fixture-renewal';
  const expired = { platform: 'bilibili', status: 'expired', account };
  assert.deepEqual(JSON.parse((await run('auth', 'status')).stdout), expired);
  await assert.rejects(run('user', 'favorites', 'folders'), /会话已过期/);

  qrExpired = true;
  await assert.rejects(run('auth', 'login'), /二维码已过期/);
  assert.deepEqual(JSON.parse((await run('auth', 'status')).stdout), expired);

  qrExpired = false;
  assert.deepEqual(JSON.parse((await run('auth', 'login')).stdout), authenticated);
  assert.deepEqual(JSON.parse((await run('user', 'favorites', 'folders')).stdout), {
    platform: 'bilibili', folders: [{ id: '357', title: '我的收藏' }],
  });
});
