import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CommandError } from './command-error.js';

const run = promisify(execFile);
const claimName = /^(\d+)_(\d+|[a-f\d-]{36}\.\d+)_([\da-f-]{36})$/;

/** A dead owner may still have a PID while its parent waits to reap it.
 * The birth identifier distinguishes the original process from a reused PID.
 * @param {number} pid @returns {Promise<string | null>} */
async function processBirth(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const [statLine, boot] = await Promise.all([
        readFile(`/proc/${pid}/stat`, 'utf8'),
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ]);
      // comm (field 2) may itself contain spaces or closing parentheses.
      const fields = statLine.slice(statLine.lastIndexOf(')') + 2).split(' ');
      return fields[0] === 'Z' || fields[0] === 'X' ? null : `${boot.trim()}.${fields[19]}`;
    }
    const { stdout } = await run('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], {
      env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' }, timeout: 1000,
    });
    const [state, ...birth] = stdout.trim().split(/\s+/);
    if (state.startsWith('Z')) return null;
    return String(Date.parse(birth.join(' ') + ' UTC') || 0);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return null;
    // Hosts can restrict process metadata. Retain a live PID's claim in that case.
    return '0';
  }
}

/** @param {string} directory @param {string} name */
export async function liveClaim(directory, name) {
  const match = claimName.exec(name);
  if (!match) return false;
  try {
    await stat(join(directory, name));
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ESRCH' || error.code === 'ENOENT')) return false;
    throw error;
  }
  const birth = await processBirth(Number(match[1]));
  return birth !== null && (birth === '0' || match[2] === '0' || birth === match[2]);
}

/** @param {string} path */
async function removeClaim(path) {
  try {
    await rmdir(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

/** Each process publishes its own unique claim before checking for competitors.
 * Only the owner removes a live claim. Simultaneous attempts may both yield.
 * @param {string} directory @param {string} busyMessage */
export async function claimProcess(directory, busyMessage) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `${process.pid}_${await processBirth(process.pid)}_${randomUUID()}`;
  const path = join(directory, name);
  await mkdir(path, { mode: 0o700 });
  const release = () => removeClaim(path);
  try {
    for (const entry of await readdir(directory)) {
      if (entry === name || !claimName.test(entry)) continue;
      if (await liveClaim(directory, entry)) {
        throw new CommandError('CONFIG_ERROR', busyMessage);
      }
      await removeClaim(join(directory, entry));
    }
    return { name, release };
  } catch (error) {
    await release();
    throw error;
  }
}
