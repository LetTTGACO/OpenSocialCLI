import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';

/** @param {string} path @param {Buffer} image */
export async function savePrivateQr(path, image) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, image, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
