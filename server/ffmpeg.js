// Native ffmpeg/ffprobe, with the same checks and arguments as the reference Python script.

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

function run(cmd, args, { onStdout } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; onStdout?.(String(d)); });
    p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited with ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`))));
  });
}

export async function ffprobe(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type,codec_name,width,height,sample_rate,channels:format=format_name,duration,size', '-of', 'json', file]);
  return JSON.parse(out);
}

export const kinds = (info) => new Set((info.streams ?? []).map((s) => s.codec_type));

/**
 * inputs: [videoPath, audioPath?] -> output (MP4). Mirrors:
 * ffmpeg -i v [-i a] -map 0:v:0 -map (1|0):a:0 -c copy -movflags +faststart -shortest out
 */
export async function muxToMp4(inputs, output, { duration, onProgress } = {}) {
  if (!inputs.length) throw new Error('no media tracks to mux');
  const primary = kinds(await ffprobe(inputs[0]));
  if (!primary.has('video')) {
    throw new Error("selected playlist contains no video stream (it may be audio-only). Use the master M3U8 URL from the same video's Network requests so the downloader can select video and its paired audio.");
  }
  const audio = inputs.length > 1 ? kinds(await ffprobe(inputs[1])) : primary;
  if (!audio.has('audio')) {
    throw new Error('selected playlist contains no audio stream. Use the master M3U8 URL so the downloader can select the paired audio rendition. Downloads require both video and audio.');
  }
  const tmp = path.join(path.dirname(output), `.${path.basename(output, path.extname(output))}.part.mp4`);
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'warning', '-y'];
  for (const i of inputs) args.push('-i', i);
  args.push('-map', '0:v:0', '-map', inputs.length > 1 ? '1:a:0' : '0:a:0',
    '-c', 'copy', '-movflags', '+faststart', '-shortest', '-progress', 'pipe:1', '-nostats', tmp);
  try {
    await run('ffmpeg', args, {
      onStdout: (s) => {
        const m = /out_time_us=(\d+)/.exec(s);
        if (m && duration) onProgress?.(Math.min(1, Number(m[1]) / 1e6 / duration));
      },
    });
    const outKinds = kinds(await ffprobe(tmp));
    if (!(outKinds.has('video') && outKinds.has('audio'))) throw new Error('output does not contain both video and audio');
    await fsp.rename(tmp, output);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}
