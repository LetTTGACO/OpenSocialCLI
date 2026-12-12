import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listLocalAccounts, localBilibili, localDouyin, removeLocalAccount } from '../src/local-accounts.js';

const origin = 'http://127.0.0.1:9001';
const accountA = { id: '243', name: '个人' };
const accountB = { id: '244', name: '工作' };
const origins = { bilibili: origin, douyin: origin };
const douyinSession = account => ({ version: 1, account, userAgent: 'fixture', cookies: [] });

async function workspace(t) {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-accounts-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('同平台并发保存、同名跨平台和同账号改名使用独立凭证', async (t) => {
  const home = await workspace(t);
  const bilibili = localBilibili(home, origin);
  const douyin = await localDouyin(home, origin);
  await Promise.all([
    bilibili.save({ account: accountA, cookie: 'SESSDATA=a' }),
    bilibili.save({ account: accountB, cookie: 'SESSDATA=b' }),
    douyin.save(douyinSession(accountA)),
  ]);
  const selected = localBilibili(home, origin, accountA.id);
  const other = localBilibili(home, origin, accountB.id);
  const renamed = { ...accountA, name: '改名' };
  await bilibili.save({ account: renamed, cookie: 'SESSDATA=renewed' });
  const listed = await listLocalAccounts(home, origins);
  assert.equal(listed.length, 3);
  assert.ok(listed.some(row => row.platform === 'bilibili' && row.id === accountA.id && row.name === renamed.name));
  assert.ok(listed.some(row => row.platform === 'douyin' && row.id === accountA.id && row.name === accountA.name));
  assert.equal((await stat(selected.sessionFile)).mode & 0o777, 0o600);
  assert.equal((await selected.loadSession()).cookie, 'SESSDATA=renewed');
  assert.deepEqual(await listLocalAccounts(home), []);
  await assert.rejects(selected.save({ account: accountB, cookie: 'SESSDATA=other' }), /与所选账号不一致/);
  await removeLocalAccount(home, 'bilibili', origin, accountA.id);
  assert.equal(await selected.loadSession(), null);
  assert.equal((await other.loadSession()).cookie, 'SESSDATA=b');
  assert.equal((await listLocalAccounts(home, origins)).length, 2);
});

test('发现本机账号时忽略旧版文件、临时文件与登录浏览器目录', async (t) => {
  const home = await workspace(t);
  const oldDirectory = join(home, 'accounts', 'douyin');
  await mkdir(join(oldDirectory, 'profiles'), { recursive: true });
  const original = JSON.stringify(douyinSession(accountA));
  await writeFile(join(oldDirectory, 'read-session.json'), original);
  await writeFile(join(oldDirectory, 'profiles', '243.json.tmp'), original);
  await mkdir(join(oldDirectory, 'browser'));
  const fixture = await localDouyin(home, origin);
  await fixture.save(douyinSession(accountB));
  assert.deepEqual(await listLocalAccounts(home), []);
  assert.deepEqual(await listLocalAccounts(home, origins), [{ platform: 'douyin', ...accountB }]);
  await removeLocalAccount(home, 'douyin', origin, accountB.id);
  assert.equal(await readFile(join(oldDirectory, 'read-session.json'), 'utf8'), original);
  assert.deepEqual(await listLocalAccounts(home, origins), []);
});

test('扫码仅在成功时发布对应账号的凭证，取消扫码和竞争登录均保留原账号', async (t) => {
  const home = await workspace(t);
  const user = await localDouyin(home, origin);
  await user.save(douyinSession(accountA));
  t.mock.method(user, 'scanLoginQr', async () => {
    const concurrent = await localDouyin(home, origin);
    await assert.rejects(concurrent.login(), /已有抖音登录/);
    throw new Error('cancelled');
  });
  await assert.rejects(user.login(), /cancelled/);
  assert.deepEqual(await listLocalAccounts(home, origins), [{ platform: 'douyin', ...accountA }]);
  t.mock.method(user, 'scanLoginQr', async () => douyinSession({ ...accountB, unique_id: 'work' }));
  await user.login();
  const names = await readdir(join(home, 'accounts', 'douyin-fixture', 'profiles'));
  assert.deepEqual(names.sort(), ['243.json', '244.json']);
});

test('选中账号和磁盘凭证的内部身份必须一致', async (t) => {
  const home = await workspace(t);
  const bilibili = localBilibili(home, origin, accountA.id);
  await bilibili.save({ account: accountA, cookie: 'SESSDATA=a' });
  await writeFile(bilibili.sessionFile, JSON.stringify({ account: accountB, cookie: 'SESSDATA=b' }));
  await assert.rejects(bilibili.loadSession(), /凭证与所选账号不一致/);
  await assert.rejects(listLocalAccounts(home, origins), /凭证与所选账号不一致/);
  await assert.rejects(removeLocalAccount(home, 'bilibili', origin, '../read-session'), /请选择有效的本机账号/);
});

test('抖音号缺失时按 UID 核对本人资料，改号后更新同一条凭证', async (t) => {
  const home = await workspace(t);
  const user = await localDouyin(home, origin);
  const abort = new AbortController();
  t.mock.method(user, 'scanLoginQr', async () => douyinSession({ ...accountA }));
  let profile = { uid_str: accountA.id, nickname: accountA.name, unique_id: '001abc' };
  let stop = false;
  let offline = false;
  t.mock.method(user, 'openDouyinReadSession', async () => ({
    async request() {
      if (stop) abort.abort(new Error('cancelled'));
      if (offline) throw new Error('unavailable');
      return { status_code: 0, user: profile };
    },
  }));
  assert.equal((await user.login()).unique_id, '001abc');
  profile.unique_id = 'new.name';
  assert.equal((await user.login()).unique_id, 'new.name');
  const bound = await localDouyin(home, origin, undefined, accountA.id);
  assert.deepEqual((await bound.loadReadSession()).account, { ...accountA, unique_id: 'new.name' });

  profile = { uid_str: accountB.id, nickname: accountB.name, unique_id: 'other_account' };
  await assert.rejects(user.login(), /账号不一致/);
  stop = true;
  await assert.rejects(user.login(undefined, { signal: abort.signal }), /cancelled/);
  assert.equal((await bound.loadReadSession()).account.unique_id, 'new.name');
  stop = false;

  offline = true;
  assert.deepEqual(await user.login(), accountA);
  assert.deepEqual(await listLocalAccounts(home, origins), [{ platform: 'douyin', ...accountA }]);
});
