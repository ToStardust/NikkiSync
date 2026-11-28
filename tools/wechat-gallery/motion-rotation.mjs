import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { matchCoverFrameIndex } from './live-export.mjs';

const run = promisify(execFile);
export const MAX_MOTION = 96 * 1024 * 1024;
const filters = new Map([[90, 'transpose=clock'], [180, 'hflip,vflip'], [270, 'transpose=cclock']]);

export async function rotateMotionVideo(bytes, rotation, ffmpeg) {
  return (await rotateMotionVideoForApp(bytes, rotation, ffmpeg)).video;
}

export async function rotateMotionVideoForApp(bytes, rotation, ffmpeg, cover) {
  const filter = filters.get(rotation);
  if (!filter || !ffmpeg || !(bytes instanceof Uint8Array) || bytes.length > MAX_MOTION) {
    throw new Error('Invalid motion rotation input');
  }
  const dir = await mkdtemp(join(tmpdir(), 'nikkisync-motion-'));
  const source = join(dir, 'source.mp4');
  const output = join(dir, 'rotated.mp4');
  const coverPath = join(dir, 'cover.jpg');
  try {
    await writeFile(source, bytes, { flag: 'wx' });
    // FFmpeg applies the source display transform first, then the user's relative rotation.
    await run(ffmpeg, [
      '-v', 'error', '-nostdin', '-xerror', '-n', '-max_pixels', '40000000', '-i', source,
      '-map', '0:V:0', '-map', '0:a?', '-vf', filter,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-fps_mode', 'passthrough', '-c:a', 'copy', '-movflags', '+faststart',
      '-fs', String(MAX_MOTION + 4 * 1024 * 1024), output,
    ], { windowsHide: true, timeout: 120000, maxBuffer: 64 * 1024 });
    const { size } = await stat(output);
    if (size < 16 || size > MAX_MOTION) throw new Error('Rotated video exceeds transfer bounds');
    let coverFrameIndex;
    if (cover) {
      await writeFile(coverPath, cover, { flag: 'wx' });
      try {
        // Match on the source. Rotation preserves the order of presentation frames.
        coverFrameIndex = await matchCoverFrameIndex(coverPath, source, ffmpeg);
      } catch {
        // The app can still use its existing cover matcher if this cover cannot be matched.
      }
    }
    return { video: await readFile(output), coverFrameIndex };
  } finally {
    await Promise.allSettled([unlink(source), unlink(output), unlink(coverPath)]);
    await rmdir(dir);
  }
}
