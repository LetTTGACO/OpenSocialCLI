import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { startWatch } from '../test-support/watch-process.js';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const favorites = ['user', 'favorites', 'list'];
const exactTitle = '  精确收藏夹  ';
const owners = {
  bilibili: { id: '42', name: 'B 站测试账号' },
  douyin: { id: '900719925474099411', name: '抖音测试账号', unique_id: '42' },
};
const ids = {
  bilibili: ['351', '352', '353', '354'],
  douyin: ['900719925474099412', '900719925474099413', '900719925474099414', '900719925474099415'],
};
const works = {
  bilibili: { id: 'BV1TEST00001', url: 'https://www.bilibili.com/video/BV1TEST00001' },
  douyin: { id: '900719925474099521', url: 'https://www.douyin.com/note/900719925474099521' },
};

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
  const home = await mkdtemp(join(tmpdir(), 'opensocial-folder-name-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, OPENSOCIAL_HOME: home };
  for (const key of [
    'OPENSOCIAL_PLATFORM', 'OPENSOCIAL_SERVER_URL', 'OPENSOCIAL_SERVER_KEY',
    'OPENSOCIAL_BILIBILI_TEST_ORIGIN', 'OPENSOCIAL_DOUYIN_TEST_ORIGIN',
  ]) delete env[key];
  env.OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE = join(home, 'no-browser');
  const run = (args) => exec(process.execPath, [cli, ...args], { env, timeout: 8_000 });
  return { home, env, run };
}

async function fixture(t) {
  const lab = await workspace(t);
  const calls = [];
  const state = {
    waitForFolders: undefined,
    bilibiliItems: [{ bvid: works.bilibili.id }],
    douyinItems: [{ aweme_id: works.douyin.id, aweme_type: 68 }],
  };
  const otherOwner = { id: '99', name: '另一 B 站测试账号' };
  const origin = await listen(t, async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const { cookie } = request.headers;
    const platform = url.pathname.startsWith('/aweme/') ? 'douyin' : 'bilibili';
    const owner = cookie === 'SESSDATA=fixture-bili-other' ? otherOwner : owners[platform];
    if (!(platform === 'bilibili' ? /^SESSDATA=fixture-bili(?:-other)?$/.test(cookie) : cookie === 'sessionid=fixture-douyin')) {
      return reply(response, 401, {});
    }
    const [exact, near, duplicateA, duplicateB] = ids[platform];
    if (url.pathname === '/x/web-interface/nav') {
      return reply(response, 200, { code: 0, data: { isLogin: true, mid: owner.id, uname: owner.name } });
    }
    if (url.pathname === '/aweme/v1/web/user/profile/self/') {
      return reply(response, 200, { status_code: 0, user: { uid_str: owner.id, nickname: owner.name, unique_id: owner.unique_id } });
    }
    if (url.pathname === '/x/v3/fav/folder/created/list-all') {
      const accountId = url.searchParams.get('up_mid');
      calls.push({ platform, kind: 'folders', cookie, accountId });
      if (state.waitForFolders) await state.waitForFolders();
      if (accountId !== owner.id) return reply(response, 403, {});
      const list = [
        { id: exact, title: exactTitle }, { id: exact, title: exactTitle }, { id: near, title: '精确收藏夹' },
        { id: duplicateA, title: '重名' }, { id: duplicateB, title: '重名' },
      ];
      return reply(response, 200, { code: 0, data: { list } });
    }
    if (url.pathname === '/aweme/v1/web/collects/list/') {
      const cursor = url.searchParams.get('cursor');
      calls.push({ platform, kind: 'folders', cursor });
      const entry = (id, title) => ({ collects_id_str: id, collects_name: title, status: 0 });
      const first = cursor === '0';
      const collects_list = first ? [entry(near, '精确收藏夹'), entry(duplicateA, '重名')]
        : [entry(exact, exactTitle), entry(exact, exactTitle), entry(duplicateB, '重名')];
      return reply(response, 200, { status_code: 0, collects_list, has_more: first, cursor: '20' });
    }
    if (url.pathname === '/x/v3/fav/resource/list') {
      const folderId = url.searchParams.get('media_id');
      calls.push({ platform, kind: 'items', cookie, folderId });
      if (owner !== owners.bilibili) return reply(response, 403, {});
      return reply(response, 200, { code: 0, data: { info: { id: folderId }, has_more: false, medias: state.bilibiliItems } });
    }
    if (url.pathname === '/aweme/v1/web/collects/video/list/') {
      const folderId = url.searchParams.get('collects_id');
      calls.push({ platform, kind: 'items', folderId });
      return reply(response, 200, { status_code: 0, has_more: 0, aweme_list: state.douyinItems });
    }
    return reply(response, 404, {});
  });
  lab.env.OPENSOCIAL_BILIBILI_TEST_ORIGIN = origin;
  lab.env.OPENSOCIAL_DOUYIN_TEST_ORIGIN = origin;

  const bilibili = join(lab.home, 'accounts', 'bilibili-fixture', 'profiles');
  const bilibiliFile = join(bilibili, owners.bilibili.id + '.json');
  const biliSession = { cookie: 'SESSDATA=fixture-bili', account: owners.bilibili };
  const douyinSession = {
    version: 1, account: owners.douyin, userAgent: 'OpenSocialCLI loopback fixture',
    cookies: [{ name: 'sessionid', value: 'fixture-douyin', domain: '127.0.0.1', path: '/', expires: -1,
      secure: false, httpOnly: true, sameSite: 'Lax' }],
  };
  const douyin = join(lab.home, 'accounts', 'douyin-fixture', 'profiles');
  await mkdir(bilibili, { recursive: true, mode: 0o700 });
  await mkdir(douyin, { recursive: true, mode: 0o700 });
  await writeFile(bilibiliFile, JSON.stringify(biliSession), { mode: 0o600 });
  await writeFile(join(douyin, owners.douyin.id + '.json'), JSON.stringify(douyinSession), { mode: 0o600 });
  return { ...lab, calls, state, bilibili, otherOwner };
}

async function assertFailure(lab, args, code, folderIds) {
  await assert.rejects(lab.run([...args, '--json-errors']), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    const failure = JSON.parse(error.stderr);
    assert.equal(failure.code, code);
    assert.deepEqual(failure.folder_ids, folderIds);
    for (const id of folderIds ?? []) assert.ok(failure.message.includes(id));
    assert.doesNotMatch(error.stderr, /FIXTURE-SECRET|fixture-bili|fixture-douyin/);
    return true;
  });
}

test('本机 CLI 按完整名称选择两平台收藏夹，重名和缺失不读取作品', async (t) => {
  const lab = await fixture(t);
  await assertFailure(lab, ['--account', '42', ...favorites, '--folder-name', exactTitle], 'INVALID_ARGUMENT');
  assert.deepEqual(lab.calls, []);
  for (const platform of ['bilibili', 'douyin']) {
    lab.calls.length = 0;
    const publicId = platform === 'douyin' ? owners.douyin.unique_id : owners.bilibili.id;
    const command = ['--account', platform + ':' + publicId, ...favorites];
    const result = await lab.run([...command, '--folder-name', exactTitle]);
    assert.deepEqual(JSON.parse(result.stdout), { platform, folder_id: ids[platform][0], items: [works[platform]] });
    assert.deepEqual(lab.calls.splice(0).map(({ kind }) => kind),
      platform === 'bilibili' ? ['folders', 'items'] : ['folders', 'folders', 'items']);
    const near = await lab.run([...command, '--folder-name', '精确收藏夹']);
    assert.equal(JSON.parse(near.stdout).folder_id, ids[platform][1]);
    lab.calls.length = 0;
    await assertFailure(lab, [...command, '--folder-name', '重名'], 'FOLDER_NAME_AMBIGUOUS', ids[platform].slice(2));
    await assertFailure(lab, [...command, '--folder-name', '不存在'], 'FOLDER_NOT_FOUND');
    assert.ok(lab.calls.splice(0).every(({ kind }) => kind === 'folders'));
    const byId = await lab.run([...command, '--folder-id', ids[platform][0]]);
    assert.deepEqual(JSON.parse(byId.stdout), { platform, folder_id: ids[platform][0], items: [works[platform]] });
  }
});

test('--folder-name 必须非空且只能单独用于收藏夹作品查询', async (t) => {
  const lab = await fixture(t);
  for (const args of [
    [...favorites, '--folder-name', ''],
    [...favorites, '--folder-name', ' \t '],
    [...favorites, '--folder-id', '351', '--folder-name', exactTitle],
    ['user', 'favorites', 'folders', '--folder-name', exactTitle],
    ['auth', 'status', '--folder-name', exactTitle],
  ]) await assertFailure(lab, ['--account', owners.bilibili.name, ...args], 'INVALID_ARGUMENT');
  assert.deepEqual(lab.calls, []);
});

test('查询期间改变默认 B 站账号时，名称和作品查询继续归属原账号', { timeout: 15_000 }, async (t) => {
  const lab = await fixture(t);
  await lab.run(['config', 'set', 'account', owners.bilibili.name]);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  lab.state.waitForFolders = () => {
    started.resolve();
    return release.promise;
  };
  t.after(release.resolve);
  const reading = lab.run([...favorites, '--folder-name', exactTitle]);
  await Promise.race([started.promise, reading.then(() => assert.fail('Lookup returned before reading folders.'))]);

  const otherFile = join(lab.bilibili, lab.otherOwner.id + '.json');
  await writeFile(otherFile, JSON.stringify({ account: lab.otherOwner, cookie: 'SESSDATA=fixture-bili-other' }), { mode: 0o600 });
  await lab.run(['config', 'set', 'account', lab.otherOwner.name]);
  const current = await lab.run(['auth', 'status']);
  assert.equal(JSON.parse(current.stdout).account.id, lab.otherOwner.id);
  release.resolve();

  const original = await reading;
  assert.deepEqual(JSON.parse(original.stdout), { platform: 'bilibili', folder_id: ids.bilibili[0], items: [works.bilibili] });
  assert.deepEqual(lab.calls, [
    { platform: 'bilibili', kind: 'folders', cookie: 'SESSDATA=fixture-bili', accountId: owners.bilibili.id },
    { platform: 'bilibili', kind: 'items', cookie: 'SESSDATA=fixture-bili', folderId: ids.bilibili[0] },
  ]);
});

test('同一个监听进程为两个平台建基线并分别投递新增作品', async (t) => {
  const lab = await fixture(t);
  const events = [];
  const receiver = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    events.push(JSON.parse(Buffer.concat(chunks)));
    response.writeHead(204).end();
  });
  const newItems = { bilibili: 'BV1TEST00002', douyin: '900719925474099522' };
  const platforms = ['bilibili', 'douyin'];
  const subscriptions = platforms.map((platform) => ({
    id: platform + '-watch', platform, type: 'account-folder', account_id: owners[platform].id,
    folder_id: ids[platform][0], interval_seconds: 1, webhook: { url: receiver },
  }));
  const config = join(lab.home, 'subscriptions.json');
  await writeFile(config, JSON.stringify({ subscriptions }));
  const stop = await startWatch(lab.env, config, new Set());
  try {
    async function waitForBoth(predicate) {
      const deadline = performance.now() + 10_000;
      while (performance.now() < deadline) {
        const { stdout } = await lab.run(['watch', 'status', '--all-platforms']);
        const status = JSON.parse(stdout);
        assert.equal(status.process_status, 'running');
        assert.deepEqual(status.platforms.map((entry) => entry.platform), platforms);
        if (status.platforms.every(({ platform, subscriptions: entries }) =>
          entries.length === 1 && entries[0].id === platform + '-watch' && predicate(entries[0]))) return;
        await wait(75);
      }
      assert.fail('两平台的订阅未在时限内同时达到预期状态');
    }
    await waitForBoth((entry) => entry.baseline_ready && entry.last_scan?.status === 'succeeded');
    assert.deepEqual(events, []);
    lab.state.bilibiliItems.push({ bvid: newItems.bilibili });
    lab.state.douyinItems.push({ aweme_id: newItems.douyin, aweme_type: 68 });
    await waitForBoth((entry) => entry.pending_count === 0 && entry.last_delivery?.http_status === 204);
    assert.deepEqual(events.map((event) => [event.platform, event.subscription_id, event.folder_id, event.item_id]).sort(),
      subscriptions.map((sub) => [sub.platform, sub.id, sub.folder_id, newItems[sub.platform]]));
  } finally {
    await stop();
  }
});
