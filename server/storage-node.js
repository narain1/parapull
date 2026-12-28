// Filesystem storage for the server: same interface as the browser storages in js/storage.js.
// Parts go to "<dir>/<file>.parts/part-NNNNNN" and are committed by rename, so a part that
// exists is always complete (the same guarantee createWritable() gives in the browser).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export class NodeStorage {
  static async create(dir, fileName) {
    const s = new NodeStorage();
    s.dir = dir;
    s.partsDir = path.join(dir, `${fileName}.parts`);
    await fsp.mkdir(s.partsDir, { recursive: true });
    s.label = s.partsDir;
    return s;
  }

  async hasPart(name, expected) {
    try {
      const { size } = await fsp.stat(path.join(this.partsDir, name));
      return expected == null ? (size > 0 ? size : null) : size === expected ? size : null;
    } catch { return null; }
  }

  async writePart(name) {
    const final = path.join(this.partsDir, name), tmp = `${final}.tmp`;
    const fh = await fsp.open(tmp, 'w');
    return {
      write: async (chunk) => { await fh.write(chunk); },
      close: async () => { await fh.close(); await fsp.rename(tmp, final); },
      abort: async () => { await fh.close().catch(() => {}); await fsp.rm(tmp, { force: true }); },
    };
  }

  async #concat(names, out, onProgress) {
    const tmp = `${out}.tmp`;
    const ws = fs.createWriteStream(tmp);
    try {
      let done = 0;
      for (const n of names) {
        await pipeline(fs.createReadStream(path.join(this.partsDir, n)), ws, { end: false });
        onProgress?.(++done, names.length);
      }
      await new Promise((res, rej) => ws.end((e) => (e ? rej(e) : res())));
      await fsp.rename(tmp, out);
    } catch (e) {
      ws.destroy(); await fsp.rm(tmp, { force: true }); throw e;
    }
  }

  async finish(finalName, names, { keepParts, cleanup = true, onProgress }) {
    const out = path.join(this.dir, finalName);
    await this.#concat(names, out, onProgress);
    if (!keepParts && cleanup) await this.cleanup();
    return { where: out };
  }

  /** Server variant of the browser's disk-backed Blob: the joined parts as a file path. */
  async partsBlob(names) {
    const out = path.join(this.partsDir, `joined-${names[0]}`);
    await this.#concat(names, out);
    return out;
  }

  async cleanup() { await fsp.rm(this.partsDir, { recursive: true, force: true }); }
}
