import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { importLocalSession } from '../src/session-transfer.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

for (const platform of ['bilibili', 'douyin']) {
  test(platform + ' validates portable credentials before switching and supports files and pipes', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'opensocial-transfer-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const source = join(home, 'source');
    const target = join(home, 'target');
    const isBili = platform === 'bilibili';
    const account = { id: '23', name: 'Fixture', ...(isBili ? {} : { unique_id: 'visible_handle' }) };
    let rejectFolders = false;
    let expired = false;
    const server = createServer((req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname;
      assert.match(req.headers.cookie ?? '', /local-test-token/);
      let data;
      if (path.endsWith('/nav')) data = expired ? { code: -101 } : { code: 0, data: { isLogin: true, mid: account.id, uname: account.name } };
      if (path.endsWith('/self/')) data = { status_code: 0, user: expired ? null : { uid_str: account.id, nickname: account.name, unique_id: account.unique_id } };
      if (path.endsWith('/list/')) data = { status_code: 0, has_more: 0, collects_list: [], total: 0 };
      if (path.endsWith('/list-all')) data = { code: 0, data: { count: 0, list: null } };
      if ((path.endsWith('/list/') || path.endsWith('/list-all')) && rejectFolders) res.statusCode = 503;
      res.end(JSON.stringify(data));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const session = isBili
      ? { cookie: 'SESSDATA=local-test-token', account }
      : { version: 1, account, userAgent: 'fixture', cookies: [{ name: 'sessionid', value: 'local-test-token',
        domain: '127.0.0.1', path: '/', secure: false, httpOnly: true, expires: -1, sameSite: 'Lax' }] };
    const relative = join('accounts', platform + '-fixture', 'profiles', account.id + '.json');
    const sibling = join(dirname(relative), '42.json');
    for (const dir of [source, target]) await mkdir(dirname(join(dir, relative)), { recursive: true });
    await writeFile(join(source, relative), JSON.stringify(session));
    const stored = join(target, relative);
    const other = JSON.stringify({ ...session, account: { id: '42', name: 'Original' } });
    for (const dir of [source, target]) await writeFile(join(dir, sibling), other);

    const environment = (dir) => ({ ...process.env, OPENSOCIAL_HOME: dir,
      [`OPENSOCIAL_${platform.toUpperCase()}_TEST_ORIGIN`]: origin,
      OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE: '/cannot-start-a-browser' });
    function run(dir, args, input = '') {
      return new Promise((resolve, reject) => {
        const child = execFile(process.execPath, [cli, ...args], {
          env: environment(dir),
        }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }));
        child.stdin.end(input);
      });
    }

    for (const dir of [source, target]) await run(dir, ['config', 'set', 'account', 'Original']);
    const exportArgs = ['auth', 'export', '--account', account.name, '--output'];
    const closed = spawn(process.execPath, [cli, '--json-errors', ...exportArgs, '-'], {
      env: environment(source), stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(closed, 'close');
    let stderr = '';
    closed.stderr.setEncoding('utf8').on('data', (part) => { stderr += part; });
    closed.stdout.destroy();
    assert.equal((await exited)[0], 1);
    assert.equal(JSON.parse(stderr).code, 'INVALID_ARGUMENT');
    assert.doesNotMatch(stderr, /local-test-token|EPIPE/);

    const pipe = await run(source, [...exportArgs, '-']);
    assert.equal(pipe.stderr, '');
    const transfer = JSON.parse(pipe.stdout);
    assert.deepEqual(transfer.session.account, account);
    const file = join(home, 'transfer.json');
    await writeFile(file, '', { mode: 0o644 });
    await run(source, [...exportArgs, file]);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), transfer);
    const alias = join(home, 'alias');
    await symlink(join(source, dirname(relative)), alias, 'dir');
    for (const protectedPath of [join(source, relative), join(source, sibling), join(alias, '42.json'),
      join(alias, 'new', '99.json'), join(source, 'client', 'config.json'), join(source, 'watch', 'scan.json')]) {
      await assert.rejects(run(source, [...exportArgs, protectedPath]), /导出文件/);
    }
    assert.equal(await readFile(join(source, sibling), 'utf8'), other);
    assert.deepEqual(JSON.parse(await readFile(join(source, relative), 'utf8')), session);

    async function fails(input) {
      await assert.rejects(run(target, ['auth', 'import', '--input', '-'], input), (error) => {
        assert.doesNotMatch(error.stderr, /local-test-token/);
        assert.equal(error.stdout, '');
        return true;
      });
      await assert.rejects(stat(stored), { code: 'ENOENT' });
      assert.equal(await readFile(join(target, sibling), 'utf8'), other);
    }
    await fails('{"cookie":"local-test-token"');
    await fails(JSON.stringify({ ...transfer, platform: 'wrong' }));
    await fails(JSON.stringify({ ...transfer, session: {} }));
    await fails(JSON.stringify({ ...transfer, fixture: false }));
    await fails(JSON.stringify({ ...transfer, session: { ...session, account: { ...account, id: '99' } } }));
    expired = true;
    await fails(pipe.stdout);
    expired = false;
    rejectFolders = true;
    await fails(pipe.stdout);
    rejectFolders = false;

    // Importing this identity for the first time adds it without replacing the other account.
    const imported = await run(target, ['auth', 'import', '--input', '-'], pipe.stdout);
    assert.deepEqual(JSON.parse(imported.stdout), { platform, status: 'authenticated', account });
    assert.equal((await stat(stored)).mode & 0o777, 0o600);
    assert.equal(await readFile(join(target, sibling), 'utf8'), other);
    assert.deepEqual(JSON.parse((await run(target, ['config', 'show'])).stdout).account,
      { platform, name: 'Original', id: isBili ? '42' : null });
    const before = await readFile(stored, 'utf8');
    const renewed = isBili ? { ...session, cookie: 'SESSDATA=local-test-token-renewed' }
      : { ...session, cookies: [{ ...session.cookies[0], value: 'local-test-token-renewed' }] };
    await writeFile(file, JSON.stringify({ ...transfer, session: renewed }));
    rejectFolders = true;
    await assert.rejects(run(target, ['auth', 'import', '--input', file]));
    rejectFolders = false;
    assert.equal(await readFile(stored, 'utf8'), before);
    // Inject interruption at the last filesystem operation during renewal of the same account.
    const rename = fsPromises.rename;
    const interrupted = t.mock.method(fsPromises, 'rename', async (from, to) => {
      if (to === stored) throw Object.assign(new Error('write interrupted'), { code: 'EIO' });
      return rename(from, to);
    });
    try {
      syncBuiltinESMExports();
      await assert.rejects(importLocalSession(target, { [platform]: origin }, file), { code: 'EIO' });
      assert.equal(await readFile(stored, 'utf8'), before);
      assert.equal(await readFile(join(target, sibling), 'utf8'), other);
    } finally {
      interrupted.mock.restore();
      syncBuiltinESMExports();
    }
    const again = await run(target, ['auth', 'import', '--input', file]);
    assert.equal(again.stdout, imported.stdout);
    assert.deepEqual(JSON.parse(await readFile(stored, 'utf8')), renewed);
    assert.equal(await readFile(join(target, sibling), 'utf8'), other);
    assert.deepEqual(JSON.parse((await run(target, ['auth', 'status', '--account', account.name])).stdout), JSON.parse(imported.stdout));
  });
}

test('抖音游客凭证只写入独立文件，拒绝账号、失效标识和错误环境，保留已有凭证', async t => {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-guest-transfer-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = {
    ...process.env, OPENSOCIAL_HOME: home, OPENSOCIAL_DOUYIN_TEST_ORIGIN: 'http://127.0.0.1:12345',
    OPENSOCIAL_DOUYIN_BROWSER_EXECUTABLE: '/no-browser',
  };
  function run(args, input = '') {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [cli, '--json-errors', ...args], { env }, (error, stdout, stderr) =>
        error ? reject(Object.assign(error, { stdout, stderr })) : resolve(JSON.parse(stdout)));
      child.stdin.end(input);
    });
  }
  const cookie = {
    name: 'UIFID_TEMP', value: 'guest-secret', domain: '127.0.0.1', path: '/', expires: -1,
    secure: false, httpOnly: true, sameSite: 'Lax',
  };
  const session = { version: 1, cookies: [cookie], userAgent: 'guest-test' };
  const transfer = { version: 1, platform: 'douyin', access: 'guest', fixture: true, session };
  const args = ['auth', 'import', '--input', '-'];
  const directory = join(home, 'accounts', 'douyin-fixture');
  const file = join(directory, 'guest.json');
  const profile = join(directory, 'profiles', '123.json');
  const account = { id: '123', name: '本机账号' };
  const login = { ...cookie, name: 'sessionid', value: 'account-secret' };
  const original = JSON.stringify({ ...session, account, cookies: [login] });
  await mkdir(dirname(profile), { recursive: true });
  await writeFile(profile, original);
  await run(['config', 'set', 'account', account.name]);
  const before = await run(['auth', 'list']);
  assert.deepEqual(await run(args, JSON.stringify(transfer)), { platform: 'douyin', status: 'imported', access: 'guest' });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = await readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(saved), session);
  for (const change of [
    { session: { ...session, account } }, { session: { ...session, cookies: [cookie, login] } },
    { session: { ...session, cookies: [{ ...cookie, expires: 1 }] } },
    { session: { ...session, cookies: [{ ...cookie, domain: '.douyin.com' }] } },
    { session: { ...session, cookies: [] } }, { session: { ...session, userAgent: 'invalid\nheader' } },
    { session: { ...session, userAgent: 'invalid\0header' } }, { session: { ...session, userAgent: '无效标识' } },
    { session: { ...session, userAgent: '  ' } },
    { platform: 'bilibili' }, { fixture: false }, { access: 'other' }, { access: undefined },
  ]) {
    await assert.rejects(run(args, JSON.stringify({ ...transfer, ...change })), error => {
      assert.equal(error.stdout, '');
      assert.equal(JSON.parse(error.stderr).code, 'INVALID_ARGUMENT');
      assert.doesNotMatch(error.stderr, /guest-secret|account-secret/);
      return true;
    });
    assert.equal(await readFile(file, 'utf8'), saved);
  }
  for (const bad of [
    ['auth', 'export', '--guest', '--platform', 'douyin', '--account', account.name, '--output', '-'],
    ['auth', 'export', '--guest', '--platform', 'bilibili', '--output', '-'],
    ['auth', 'import', '--guest', '--input', '-'],
  ]) await assert.rejects(run(bad), /INVALID_ARGUMENT/);
  assert.equal(await readFile(profile, 'utf8'), original);
  assert.deepEqual(await run(['auth', 'list']), before);
});
