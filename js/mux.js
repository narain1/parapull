// In-browser `ffmpeg -c copy` remux to MP4 using ffmpeg.wasm (single-threaded core, so no
// cross-origin isolation is needed). Inputs are disk-backed Blobs mounted with WORKERFS, so
// they are not copied into memory; the MP4 output is built in memory.

import { FFmpeg } from './vendor/ffmpeg/index.js';
import { probeMedia, kinds } from './probe.js';

const CORE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js';
export const MUX_LIMIT = 1.5 * 2 ** 30; // above this the in-memory output risks running out of wasm memory

let ffmpeg = null;

export async function loadFfmpeg(onLog) {
  if (!ffmpeg) {
    const f = new FFmpeg();
    onLog?.('Loading ffmpeg.wasm (about 31 MB, cached after the first time)…');
    await f.load({ coreURL: CORE, wasmURL: CORE.replace(/\.js$/, '.wasm') });
    ffmpeg = f;
  }
  return ffmpeg;
}

/**
 * inputs: [{ name: 'video.ts', blob }, { name: 'audio.m4a', blob }?]  ->  Uint8Array (MP4)
 * Mirrors: ffmpeg -i v [-i a] -map 0:v:0 -map (1|0):a:0 -c copy -movflags +faststart -shortest out.mp4
 */
export async function muxToMp4(inputs, { onProgress, onLog } = {}) {
  const f = await loadFfmpeg(onLog);
  const logs = [];
  const onMsg = ({ message }) => { logs.push(message); if (logs.length > 30) logs.shift(); };
  const onProg = ({ progress }) => onProgress?.(Math.max(0, Math.min(1, progress)));
  f.on('log', onMsg); f.on('progress', onProg);
  const dir = `/in${Date.now()}`;
  try {
    await f.createDir(dir);
    await f.mount('WORKERFS', { blobs: inputs.map((i) => ({ name: i.name, data: i.blob })) }, dir);
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'warning', '-y'];
    for (const i of inputs) args.push('-i', `${dir}/${i.name}`);
    args.push('-map', '0:v:0', '-map', inputs.length > 1 ? '1:a:0' : '0:a:0',
      '-c', 'copy', '-movflags', '+faststart', '-shortest', '/out.mp4');
    const code = await f.exec(args);
    if (code !== 0) throw new Error(`ffmpeg exited with ${code}: ${logs.slice(-3).join(' | ')}`);
    const out = await f.readFile('/out.mp4');
    await f.deleteFile('/out.mp4');
    const k = kinds(probeMedia(out));
    if (!(k.has('video') && k.has('audio'))) throw new Error('output does not contain both video and audio');
    return out;
  } finally {
    f.off('log', onMsg); f.off('progress', onProg);
    await f.unmount(dir).catch(() => {});
    await f.deleteDir(dir).catch(() => {});
  }
}
