// Storage backends. Both expose the same interface:
//   label, hasPart(name) -> size|null, writePart(name) -> {write(chunk), close(), abort()},
//   finish(finalName, partNames, {keepParts, onProgress}), cleanup()
//
// DiskStorage: File System Access API (Chromium). Parts live in "<file>.parts/" inside the
//   folder the user picks (the picker opens in Downloads). The merged file is written next to it.
// OpfsStorage: fallback for Firefox/Safari. Parts live in the origin-private file system and the
//   merged file is handed to the browser as a normal download.

const partName = (i) => `part-${String(i).padStart(6, '0')}`;
export { partName };

export const supportsDisk = () => typeof window.showDirectoryPicker === 'function';
export const supportsOpfs = () => !!navigator.storage?.getDirectory;

class Base {
  async hasPart(name, expected) {
    try {
      const fh = await this.parts.getFileHandle(name);
      const f = await fh.getFile();
      // Writes only commit on close(), so any existing part is complete; HLS parts have no known size.
      return expected == null ? (f.size > 0 ? f.size : null) : f.size === expected ? f.size : null;
    } catch { return null; }
  }
  /** All parts as one disk-backed Blob (nothing is read into memory). */
  async partsBlob(names) {
    return new Blob(await Promise.all(names.map(async (n) => (await this.parts.getFileHandle(n)).getFile())));
  }

  async writePart(name) {
    const fh = await this.parts.getFileHandle(name, { create: true });
    const w = await fh.createWritable({ keepExistingData: false });
    return {
      write: (chunk) => w.write(chunk),
      close: () => w.close(),
      abort: () => w.abort().catch(() => {}),
    };
  }
}

export class DiskStorage extends Base {
  static async create(fileName) {
    const root = await window.showDirectoryPicker({ id: 'parapull', mode: 'readwrite', startIn: 'downloads' });
    const s = new DiskStorage();
    s.root = root;
    s.partsDirName = `${fileName}.parts`;
    s.parts = await root.getDirectoryHandle(s.partsDirName, { create: true });
    s.label = `${root.name}/${s.partsDirName}`;
    return s;
  }

  async finish(finalName, names, { keepParts, cleanup = true, onProgress }) {
    const fh = await this.root.getFileHandle(finalName, { create: true });
    const out = await fh.createWritable({ keepExistingData: false });
    try {
      let done = 0;
      for (const n of names) {
        const f = await (await this.parts.getFileHandle(n)).getFile();
        await f.stream().pipeTo(new WritableStream({ write: (c) => out.write(c) }), { preventClose: true });
        onProgress?.(++done, names.length);
      }
      await out.close();
    } catch (e) { await out.abort().catch(() => {}); throw e; }
    if (!keepParts && cleanup) await this.cleanup();
    return { where: `${this.root.name}/${finalName}` };
  }

  async writeFinal(name, data) {
    const w = await (await this.root.getFileHandle(name, { create: true })).createWritable({ keepExistingData: false });
    await w.write(data); await w.close();
    return { where: `${this.root.name}/${name}` };
  }

  async cleanup() {
    await this.root.removeEntry(this.partsDirName, { recursive: true }).catch(() => {});
  }
}

export class OpfsStorage extends Base {
  static async create(fileName) {
    const root = await navigator.storage.getDirectory();
    const s = new OpfsStorage();
    s.root = root;
    s.partsDirName = `${fileName}.parts`;
    s.parts = await root.getDirectoryHandle(s.partsDirName, { create: true });
    s.label = `browser storage/${s.partsDirName}`;
    return s;
  }

  async finish(finalName, names, { cleanup = true, onProgress }) {
    const files = [];
    for (const n of names) {
      files.push(await (await this.parts.getFileHandle(n)).getFile());
      onProgress?.(files.length, names.length);
    }
    const url = URL.createObjectURL(new Blob(files)); // OPFS files are disk-backed, not copied into RAM
    const a = Object.assign(document.createElement('a'), { href: url, download: finalName });
    document.body.append(a); a.click(); a.remove();
    setTimeout(async () => { URL.revokeObjectURL(url); if (cleanup) await this.cleanup(); }, 5 * 60_000);
    return { where: 'your browser downloads' };
  }

  async writeFinal(name, data) {
    const url = URL.createObjectURL(new Blob([data]));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5 * 60_000);
    return { where: 'your browser downloads' };
  }

  async cleanup() {
    await this.root.removeEntry(this.partsDirName, { recursive: true }).catch(() => {});
  }
}

export const supportsSaveAs = () => typeof window.showSaveFilePicker === 'function';

// "Save as…": the OS save dialog picks the final file; parts live in browser storage meanwhile.
export class SaveAsStorage extends Base {
  static async create(fileName) {
    const ext = (fileName.match(/\.([a-z0-9]{1,5})$/i) || [])[1];
    const handle = await window.showSaveFilePicker({
      id: 'parapull-save', startIn: 'downloads', suggestedName: fileName,
      ...(ext ? { types: [{ description: ext.toUpperCase() + ' file', accept: { 'application/octet-stream': ['.' + ext] } }] } : {}),
    });
    const s = new SaveAsStorage();
    s.handle = handle;
    s.root = await navigator.storage.getDirectory();
    s.partsDirName = `${handle.name}.parts`;
    s.parts = await s.root.getDirectoryHandle(s.partsDirName, { create: true });
    s.label = `browser storage/${s.partsDirName} → ${handle.name}`;
    s.finalName = handle.name;
    return s;
  }

  async finish(_name, names, { keepParts, cleanup = true, onProgress }) {
    const out = await this.handle.createWritable({ keepExistingData: false });
    try {
      let done = 0;
      for (const n of names) {
        const f = await (await this.parts.getFileHandle(n)).getFile();
        await f.stream().pipeTo(new WritableStream({ write: (c) => out.write(c) }), { preventClose: true });
        onProgress?.(++done, names.length);
      }
      await out.close();
    } catch (e) { await out.abort().catch(() => {}); throw e; }
    if (!keepParts && cleanup) await this.cleanup();
    return { where: this.handle.name };
  }

  async writeFinal(_name, data) {
    const w = await this.handle.createWritable({ keepExistingData: false });
    await w.write(data); await w.close();
    return { where: this.handle.name };
  }

  async cleanup() {
    await this.root.removeEntry(this.partsDirName, { recursive: true }).catch(() => {});
  }
}

export async function createStorage(fileName) {
  if (supportsDisk()) return DiskStorage.create(fileName);
  if (supportsOpfs()) return OpfsStorage.create(fileName);
  throw new Error('This browser has no file storage API. Use a current Chrome, Edge, Firefox or Safari.');
}
