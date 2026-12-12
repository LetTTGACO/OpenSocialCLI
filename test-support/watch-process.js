import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

// Keep the 1-second subscription fixtures close to their configured cadence.
export const watchTimingArgs = ['--import', 'data:text/javascript,' + encodeURIComponent('Math.random = () => 0.05;')];

export async function startWatch(env, config, activeStops, onStderr) {
  const child = spawn(process.execPath, [...watchTimingArgs, cli, 'server', '--config', config], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = once(child, 'exit');
  const stop = async () => {
    child.kill();
    await done;
    activeStops.delete(stop);
  };
  activeStops.add(stop);
  const reader = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (message) => { stderr += message; onStderr?.(message); });
  try {
    const [line] = await Promise.race([
      once(reader, 'line', { signal: AbortSignal.timeout(5_000) }),
      done.then(() => { throw new Error(stderr || '监听进程提前退出'); }),
    ]);
    assert.equal(JSON.parse(line).status, 'running');
    return stop;
  } finally {
    reader.close();
  }
}
