import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

/** @typedef {'scheduled' | 'coalesced' | 'paused' | 'waiting_for_account' | 'waiting_for_guest' | 'not_found' | 'stopping'} RunNowStatus */

const requestTimeoutMs = 3_000;
const abandonedAfterMs = 30_000;

/** @param {string} id */
export function watchControlKey(id) {
  return createHash('sha256').update(id, 'utf16le').digest('hex');
}

/** @template T @param {Promise<T>} work */
async function ifPresent(work) {
  return work.catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

/** @param {string} path @param {string} value */
async function writeControlFile(path, value) {
  const temporary = path + '.tmp';
  await writeFile(temporary, value, { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

/** The caller holds the exclusive watcher claim.
 * @param {string} directory @param {string} owner @param {(key: string) => RunNowStatus} runNow */
export async function startWatchControl(directory, owner, runNow) {
  const root = join(directory, 'run-now');
  const inbox = join(root, owner);
  await rm(root, { recursive: true, force: true });
  await mkdir(inbox, { recursive: true, mode: 0o700 });
  return {
    async poll() {
      const entries = await readdir(inbox, { withFileTypes: true });
      const now = Date.now();
      const requests = await Promise.allSettled(entries.map(async (entry) => {
        const stamp = /^request-(\d+)-[A-Za-z0-9]{6}$/.exec(entry.name)?.[1];
        if (!entry.isDirectory() || !stamp) return;
        const path = join(inbox, entry.name);
        if (now - Number(stamp) > abandonedAfterMs) {
          await rm(path, { recursive: true, force: true });
          return;
        }
        const request = join(path, 'request');
        const key = await ifPresent(readFile(request, 'utf8'));
        if (key === undefined) return;
        if (await ifPresent(unlink(request).then(() => true))) return { path, key };
      }));
      // Accept the whole batch before handing control back to scan timers.
      await Promise.allSettled(requests.map((request) => {
        if (request.status !== 'fulfilled' || !request.value) return;
        const { path, key } = request.value;
        return writeControlFile(join(path, 'reply'), runNow(key));
      }));
    },
    async close() {
      await rm(inbox, { recursive: true, force: true });
    },
  };
}

/** @param {string} directory @param {string} owner @param {string} id */
export async function requestWatchControl(directory, owner, id) {
  const path = await mkdtemp(join(directory, 'run-now', owner, `request-${Date.now()}-`));
  try {
    await writeControlFile(join(path, 'request'), watchControlKey(id));
    const deadline = performance.now() + requestTimeoutMs;
    const reply = join(path, 'reply');
    do {
      const status = await ifPresent(readFile(reply, 'utf8'));
      if (status !== undefined) return status;
      await wait(50);
    } while (performance.now() < deadline);
    throw new Error('Watch control request timed out');
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}
