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

/** Pure selection allows platform policy tests without claiming a real device was exercised. */
export function encoderCandidate(preference=process.env.WANDER_H264_ENCODER??'auto',platform=process.platform,architecture=process.arch):HardwareEncoder|undefined{
  if(preference==='cpu'||preference==='libx264')return undefined;
  if(preference==='auto')return platform==='darwin'&&architecture==='arm64'?'h264_videotoolbox':undefined;
  return requestedEncoder(preference);
}
export async function encodeWithFallback(options:{candidate?:HardwareEncoder;probe:()=>Promise<boolean>;hardware:()=>Promise<void>;cpu:()=>Promise<void>;discard:()=>Promise<void>;signal?:AbortSignal;onChoice?:(encoder:string,fallback:boolean)=>void}){
  options.signal?.throwIfAborted();
  if(options.candidate&&await options.probe()){
    options.signal?.throwIfAborted();
    try{await options.hardware();options.signal?.throwIfAborted();options.onChoice?.(options.candidate,false);return options.candidate;}
    catch{options.signal?.throwIfAborted();await options.discard();}
  }
  options.signal?.throwIfAborted();await options.cpu();options.signal?.throwIfAborted();options.onChoice?.('libx264',!!options.candidate);return 'libx264';
}
