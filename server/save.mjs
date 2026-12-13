import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const queues = new Map();

export async function atomicSave(target, content, original) {
  const previous = queues.get(target);
  const task = (async () => {
    if (previous) await previous.catch(() => {});
    await fs.access(target, fs.constants.W_OK);
    const tmp = path.join(path.dirname(target), '.yantai-' + randomUUID() + '.tmp');
    const file = await fs.open(tmp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(content);
        await file.chmod(original.mode & 0o777);
        await file.sync();
      } finally {
        await file.close();
      }
      const now = await fs.stat(target);
      if (now.ino !== original.ino || now.mtimeMs !== original.mtimeMs || now.size !== original.size) {
        throw Object.assign(new Error('保存期间文件已变化，请重新载入'), { status: 409 });
      }
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
  })();
  queues.set(target, task);
  try { await task; }
  finally { if (queues.get(target) === task) queues.delete(target); }
}
