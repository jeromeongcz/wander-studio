import { run } from '../media.ts';

const hardwareEncoders = ['h264_videotoolbox', 'h264_nvenc', 'h264_qsv'] as const;
type HardwareEncoder = typeof hardwareEncoders[number];

export function requestedEncoder(value = process.env.WANDER_H264_ENCODER): HardwareEncoder | undefined {
  return hardwareEncoders.find(encoder => encoder === value);
}

/** Listing an encoder is insufficient: prove the runtime can encode with its device. */
export async function probeEncoder(ffmpeg: string, candidate: HardwareEncoder, signal?: AbortSignal): Promise<boolean> {
  try {
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=256x256:r=30', '-frames:v', '2', '-c:v', candidate, '-pix_fmt', 'yuv420p', '-f', 'null', '-'], { timeout: 8000, signal });
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
