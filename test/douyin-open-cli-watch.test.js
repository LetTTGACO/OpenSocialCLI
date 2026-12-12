import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
const older = '9007199254740995001';
const oldest = '9007199254740995002';
const video = '9007199254740995003';
const note = '9007199254740995004';
const noteUrl = `https://www.douyin.com/note/${note}?from=official`;

async function eventually(check) {
  const deadline = performance.now() + 7_000;
  while (performance.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(60);
  }
  assert.fail('Timed out waiting for the official favorites subscription.');
}

test('官方 CLI 订阅按 OpenID 跟踪全部收藏，完整保留 ID，优先投递官方链接', { timeout: 18_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'opensocial-official-test-'));
  const config = join(home, 'subscriptions.json');
  const binary = join(home, 'douyin-open-cli');
  const modeFile = join(home, 'fixture-mode');
  const stops = new Set();
  const events = [];
  const receiver = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    events.push(JSON.parse(Buffer.concat(chunks)));
    response.writeHead(204).end();
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await Promise.all([...stops].map(stop => stop()));
    receiver.close();
    receiver.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });

  await writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8');
const respond = data => console.log(JSON.stringify({ok:true,data}));
if (args[0] === 'auth' && args[1] === 'status') {
  respond({open_id:mode === 'wrong' ? 'another-account' : 'official-account',logged_in:true,missing_scopes:[]});
} else if (args[0] === 'user' && args[1] === 'favorites') {
  const min = Number(args[args.indexOf('--min-time') + 1]);
  const max = Number(args[args.indexOf('--max-time') + 1]);
  const id = value => JSON.rawJSON(value);
  let page;
  if (mode === 'new') {
    if (min <= 0) process.exit(2);
    page = {ItemIds:[id('${video}'), id('${note}'), id('${older}')],Items:[{ItemInfo:{BaseInfo:{Id:id('${note}')},ShareInfo:{Url:${JSON.stringify(noteUrl)}}}}],HasMore:false,Cursor:0};
  } else if (max === 1000000) {
    page = {ItemIds:[id('${oldest}')],Items:null,HasMore:false,Cursor:0};
  } else {
    page = {ItemIds:[id('${older}')],Items:[],HasMore:true,Cursor:1000000};
  }
  respond({err_no:0,data:page});
} else process.exit(2);
`, { mode: 0o700 });
  const env = { ...process.env, OPENSOCIAL_HOME: home, OPENSOCIAL_DOUYIN_OPEN_CLI_EXECUTABLE: binary };
  const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args], { env, timeout: 5000 })).stdout);
  const status = async () => (await run('watch', 'status', '--all-platforms')).platforms[1].subscriptions[0];
  const subscription = {
    id: 'official', platform: 'douyin', type: 'douyin-open-cli', open_id: 'official-account',
    interval_seconds: 60, webhook: { url: `http://127.0.0.1:${receiver.address().port}/receive` },
  };
  await writeFile(config, JSON.stringify({ subscriptions: [subscription] }));
  await writeFile(modeFile, 'wrong');
  let stop = await startWatch(env, config, stops);
  assert.equal((await status()).status, 'waiting_for_account');
  await assert.rejects(run('watch', 'run-now', '--subscription-id', 'official'), /核对 open_id/);
  await stop();

  await writeFile(modeFile, 'baseline');
  stop = await startWatch(env, config, stops);
  const baseline = await eventually(async () => (await status()).baseline_ready && status());
  assert.equal(baseline.source, 'douyin-open-cli');
  assert.equal(baseline.scope, 'all_favorites');
  assert.equal(baseline.open_id, 'official-account');
  assert.equal(events.length, 0);
  await stop();

  await writeFile(modeFile, 'new');
  await startWatch(env, config, stops);
  await eventually(() => events.length === 2);
  assert.deepEqual(events.map(({ item_id, url, folder_id, source, scope }) => ({ item_id, url, folder_id, source, scope })), [
    { item_id: video, url: `https://www.douyin.com/video/${video}`, folder_id: 'all-favorites', source: 'douyin-open-cli', scope: 'all_favorites' },
    { item_id: note, url: noteUrl, folder_id: 'all-favorites', source: 'douyin-open-cli', scope: 'all_favorites' },
  ]);
  const before = (await status()).last_scan.at;
  await run('watch', 'run-now', '--subscription-id', 'official');
  await eventually(async () => (await status()).last_scan.at !== before);
  assert.equal(events.length, 2);
});
