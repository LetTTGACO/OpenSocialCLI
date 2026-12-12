import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FolderWatch } from '../src/folder-watch.js';
import { readWatchConfig } from '../src/watch-config.js';

for (const { seconds, earliest, latest } of [
  { seconds: 60.5, earliest: 40_500, latest: 80_500 },
  { seconds: 0.5, earliest: 1, latest: 20_500 },
  { seconds: 2_147_483.647, earliest: 2_147_463_647, latest: 2_147_483_647 },
]) {
  test(`扫描后按 ${seconds} 秒的基准重新抽取间隔`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'opensocial-watch-interval-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const config = join(directory, 'subscriptions.json');
    await writeFile(config, JSON.stringify({ subscriptions: [{
      id: 'watch', platform: 'bilibili', type: 'account-folder', account_id: '42', folder_id: '351',
      interval_seconds: seconds, webhook: { url: 'http://127.0.0.1/receive' },
    }] }));
    const watch = await FolderWatch.load(await readWatchConfig(config), directory);
    const [subscription] = watch.subscriptions;
    let delay;
    let now = 0;
    let scanCount = 0;
    const samples = [0, 0.75];
    const random = t.mock.method(Math, 'random', () => samples.shift());
    t.mock.method(performance, 'now', () => now);
    t.mock.method(subscription, 'schedule', (milliseconds) => { delay = milliseconds; });

    watch.useSession({
      accountId: '42',
      isCurrent: async () => true,
      confirm: async () => true,
      favoriteFolder: async () => {
        scanCount++;
        return { folderName: 'fixture', items: [] };
      },
    });
    assert.equal(delay, 0);
    await subscription.runCycle();
    assert.equal(scanCount, 1);
    assert.equal(delay, earliest);

    now += delay / 2;
    await subscription.runCycle();
    assert.equal(scanCount, 1);
    assert.equal(random.mock.callCount(), 1);
    assert.equal(delay, earliest / 2);

    now += delay;
    await subscription.runCycle();
    assert.equal(scanCount, 2);
    assert.equal(delay, earliest + 0.75 * (latest - earliest));
    assert.equal(random.mock.callCount(), 2);
  });
}

test('手动扫描提前完成时保留定时点，跨过定时点时合并为同一轮', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'opensocial-watch-deadline-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const watch = await FolderWatch.load([{
    id: 'watch', platform: 'bilibili', account_id: '42', folder_id: '351',
    interval_seconds: 60, enabled: true, webhook: { url: 'http://127.0.0.1/receive', headers: {} },
  }], directory);
  const [subscription] = watch.subscriptions;
  let now = 0;
  let delay;
  let scans = 0;
  let scanDuration = 0;
  const random = t.mock.method(Math, 'random', () => 0.5);
  t.mock.method(performance, 'now', () => now);
  t.mock.method(subscription, 'schedule', (milliseconds) => { delay = milliseconds; });
  watch.useSession({
    accountId: '42',
    isCurrent: async () => true,
    confirm: async () => true,
    favoriteFolder: async () => {
      scans++;
      now += scanDuration;
      return { folderName: 'fixture', items: [] };
    },
  });
  await subscription.runCycle();
  assert.equal(delay, 60_000);

  now = 10_000;
  assert.equal(subscription.requestScan(), 'scheduled');
  assert.equal(delay, 0);
  await subscription.runCycle();
  assert.equal(delay, 50_000);
  assert.equal(random.mock.callCount(), 1);

  now = 59_000;
  scanDuration = 2_000;
  assert.equal(subscription.requestScan(), 'scheduled');
  await subscription.runCycle();
  assert.equal(delay, 60_000);
  assert.equal(scans, 3);
  assert.equal(random.mock.callCount(), 2);
});
