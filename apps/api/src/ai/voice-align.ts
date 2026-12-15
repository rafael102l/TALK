import { execFile } from "child_process";
import { chmodSync, existsSync } from "fs";
import { createRequire } from "module";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";
import { speechSpans } from "./speech-span";
import { usableSpeech, type SttService } from "./stt.service";

const exec = promisify(execFile);
const loadModule = createRequire(__filename);

export type VoiceSegment = { startMs: number; endMs: number; text: string };

export type VoiceAlign = {
  text: string;
  lang: string;
  totalMs: number;
  segments: VoiceSegment[];
};

function ffmpegBin() {
  const found: string[] = [];
  const fromEnv = process.env.FFMPEG_BIN;
  if (fromEnv) found.push(fromEnv);
  try {
    const installed = loadModule("@ffmpeg-installer/ffmpeg") as { path?: string };
    if (installed?.path) found.push(installed.path);
  } catch {
    /* installed from the npm package on the server; no separate download */
  }
  try {
    const bin = loadModule("ffmpeg-static") as string | null;
    if (bin) found.push(bin);
  } catch {
    /* older installs kept this package */
  }
  const vendor = join("vendor", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  found.push(join(process.cwd(), vendor));
  found.push(join(process.cwd(), "apps", "api", vendor));
  found.push(join(__dirname, "..", "..", vendor));
  for (const bin of found) {
    if (!bin || !existsSync(bin)) continue;
    try {
      chmodSync(bin, 0o755);
    } catch {
      /* Windows has no executable bit */
    }
    return bin;
  }
  return "ffmpeg";
}

async function withTemp<T>(ext: string, audio: Buffer, run: (dir: string, input: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "talk-voice-"));
  const input = join(dir, `in.${ext.replace(/[^a-z0-9]/gi, "") || "m4a"}`);
  try {
    await writeFile(input, audio);
    return await run(dir, input);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function decodePcm(audio: Buffer, ext: string) {
  return withTemp(ext, audio, async (dir, input) => {
    const pcmPath = join(dir, "pcm.s16le");
    await exec(
      ffmpegBin(),
      ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-ac", "1", "-ar", "16000", "-f", "s16le", pcmPath],
      { timeout: 20000 },
    );
    const pcm = await readFile(pcmPath);
    const aligned = Buffer.from(pcm);
    const samples = new Int16Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.length / 2));
    return { samples, totalMs: Math.round((samples.length / 16000) * 1000) };
  }).catch(() => null);
}

/** A clone sample must contain real speech, long enough to copy a voice. */
export async function voiceSampleCheck(audio: Buffer, ext: string) {
  const decoded = await decodePcm(audio, ext);
  if (!decoded) return { ok: false as const, reason: "לא הצלחנו לקרוא את ההקלטה" };
  if (decoded.totalMs < 15_000) return { ok: false as const, reason: "ההקלטה קצרה מדי. הקריאו את כל המלל." };
  if (decoded.totalMs > 90_000) return { ok: false as const, reason: "ההקלטה ארוכה מדי." };
  const spoken = speechSpans(decoded.samples, 16000).reduce((sum, span) => sum + (span.endMs - span.startMs), 0);
  if (spoken < 8_000) return { ok: false as const, reason: "לא נשמע מספיק דיבור. הקריאו את המלל במקום שקט." };
  return { ok: true as const, reason: "" };
}

async function cutWav(audio: Buffer, ext: string, startMs: number, endMs: number) {
  const start = Math.max(0, startMs) / 1000;
  const dur = Math.max(0.12, (endMs - startMs) / 1000);
  return withTemp(ext, audio, async (dir, input) => {
    const out = join(dir, "cut.wav");
    await exec(
      ffmpegBin(),
      ["-hide_banner", "-loglevel", "error", "-y", "-ss", start.toFixed(3), "-t", dur.toFixed(3), "-i", input, "-ac", "1", "-ar", "16000", out],
      { timeout: 15000 },
    );
    return readFile(out);
  }).catch(() => null);
}

/** Where the voice is, without a network call. Empty means the words were not located. */
export async function speechWindows(audio: Buffer, ext: string) {
  const decoded = await decodePcm(audio, ext);
  if (!decoded) return [];
  return speechSpans(decoded.samples, 16000);
}

/** Lay one transcript on the seconds the voice was actually there. One stretch keeps the whole line. */
export function phraseSegments(
  text: string,
  windows: { startMs: number; endMs: number }[],
  pictureMs: number,
): VoiceSegment[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length || pictureMs < 400) return [];
  const spans: { startMs: number; endMs: number }[] = windows
    .map((window) => ({
      startMs: Math.max(0, Math.min(pictureMs, Math.round(window.startMs))),
      endMs: Math.max(0, Math.min(pictureMs, Math.round(window.endMs))),
    }))
    .filter((window) => window.endMs - window.startMs >= 200)
    .sort((a, b) => a.startMs - b.startMs);
  while (spans.length > Math.min(6, words.length) && spans.length > 1) {
    let joinAt = 0;
    let gap = Number.POSITIVE_INFINITY;
    for (let i = 0; i < spans.length - 1; i++) {
      const next = spans[i + 1].startMs - spans[i].endMs;
      if (next < gap) {
        gap = next;
        joinAt = i;
      }
    }
    spans[joinAt] = { startMs: spans[joinAt].startMs, endMs: spans[joinAt + 1].endMs };
    spans.splice(joinAt + 1, 1);
  }
  if (spans.length <= 1) {
    const startMs = spans[0]?.startMs ?? 0;
    const endMs = Math.max(spans[0]?.endMs ?? pictureMs, startMs + 400);
    return [{ startMs, endMs: Math.min(pictureMs, endMs), text: words.join(" ") }];
  }
  const weights = spans.map((span) => Math.max(200, span.endMs - span.startMs));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const counts = weights.map((weight) => Math.max(1, Math.round((weight / total) * words.length)));
  let allocated = counts.reduce((sum, count) => sum + count, 0);
  while (allocated > words.length) {
    let idx = 0;
    for (let i = 1; i < counts.length; i++) if (counts[i] > counts[idx]) idx = i;
    if (counts[idx] <= 1) break;
    counts[idx] -= 1;
    allocated -= 1;
  }
  while (allocated < words.length) {
    let idx = 0;
    for (let i = 1; i < counts.length; i++) {
      if (weights[i] / counts[i] > weights[idx] / counts[idx]) idx = i;
    }
    counts[idx] += 1;
    allocated += 1;
  }
  const segments: VoiceSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < spans.length; i++) {
    const slice = words.slice(cursor, cursor + counts[i]);
    cursor += counts[i];
    if (!slice.length) continue;
    segments.push({ startMs: spans[i].startMs, endMs: spans[i].endMs, text: slice.join(" ") });
  }
  return segments;
}

/** Cross-language voice only. null means the decoder failed and the caller keeps the old hear path. */
export async function hearAlignedVoice(
  stt: Pick<SttService, "transcribeBytes">,
  audio: Buffer,
  ext: string,
  mime: string,
  lang: string,
): Promise<VoiceAlign | null> {
  void mime;
  const decoded = await decodePcm(audio, ext);
  if (!decoded) return null;
  const spans = speechSpans(decoded.samples, 16000);
  const segments: VoiceSegment[] = [];
  let cutFailed = false;
  for (const span of spans) {
    const clip = await cutWav(audio, ext, Math.max(0, span.startMs - 80), span.endMs + 120);
    if (!clip) {
      cutFailed = true;
      continue;
    }
    const heard = await stt.transcribeBytes(clip, lang, "audio/wav", "wav", [], { allowWhisper: false }).catch(() => ({
      text: "",
      lang: "",
    }));
    const text = usableSpeech(heard.text);
    if (!text) continue;
    segments.push({ startMs: span.startMs, endMs: span.endMs, text });
  }
  if (spans.length && !segments.length && cutFailed) return null;
  return {
    text: segments.map((segment) => segment.text).join(" "),
    lang,
    totalMs: decoded.totalMs,
    segments,
  };
}

type RnnModule = {
  HEAPF32: Float32Array;
  _malloc: (bytes: number) => number;
  _free: (ptr: number) => void;
  _rnnoise_create: (model: number) => number;
  _rnnoise_destroy: (state: number) => void;
  _rnnoise_process_frame: (state: number, outPtr: number, inPtr: number) => number;
};

let rnnModule: Promise<RnnModule> | null = null;
let rnnChain: Promise<unknown> = Promise.resolve();

function withRnnoise<T>(job: () => Promise<T>) {
  const run = rnnChain.then(job, job);
  rnnChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function loadRnnoise() {
  if (!rnnModule) {
    const importer = new Function(
      "return import('@jitsi/rnnoise-wasm/dist/rnnoise-sync.js')",
    ) as () => Promise<{ default: () => Promise<RnnModule> }>;
    rnnModule = importer().then((loaded) => loaded.default());
  }
  return rnnModule;
}

/** Pull the voice out of the mic mix so street, music, and room stay in the bed. */
async function backgroundBed(samples: Float32Array, depth = 0.94) {
  return withRnnoise(() => pullSpeech(samples, depth));
}

/** Video dub only. The spoken voice is taken out; street, music, and room stay. */
async function dubBackground(samples: Float32Array) {
  return withRnnoise(async () => cancelVoice(samples, await readSpeech(samples)));
}

async function pullSpeech(samples: Float32Array, depth = 0.94) {
  return subtractSpeech(samples, await readSpeech(samples), depth);
}

async function readSpeech(samples: Float32Array) {
  const mod = await loadRnnoise();
  const frame = 480;
  const state = mod._rnnoise_create(0);
  const ptr = mod._malloc(frame * 4);
  const speech = new Float32Array(samples.length);
  try {
    const heapIndex = ptr >> 2;
    for (let i = 0; i + frame <= samples.length; i += frame) {
      const inputHeap = mod.HEAPF32;
      for (let n = 0; n < frame; n++) inputHeap[heapIndex + n] = samples[i + n] * 32768;
      mod._rnnoise_process_frame(state, ptr, ptr);
      const outputHeap = mod.HEAPF32;
      for (let n = 0; n < frame; n++) speech[i + n] = outputHeap[heapIndex + n] / 32768;
    }
  } finally {
    mod._free(ptr);
    mod._rnnoise_destroy(state);
  }
  return speech;
}

/** Remove the voice that matches the speech estimate. Background that does not match stays. */
function cancelVoice(original: Float32Array, speech: Float32Array) {
  const out = new Float32Array(original.length);
  const frame = 480;
  for (let i = 0; i < original.length; i += frame) {
    const end = Math.min(original.length, i + frame);
    let speechEnergy = 0;
    let dot = 0;
    for (let n = i; n < end; n++) {
      speechEnergy += speech[n] * speech[n];
      dot += original[n] * speech[n];
    }
    const scale = speechEnergy > 1e-6 ? Math.max(0, Math.min(8, dot / speechEnergy)) : 0;
    for (let n = i; n < end; n++) out[n] = original[n] - speech[n] * scale;
  }
  return out;
}

function subtractSpeech(original: Float32Array, speech: Float32Array, depth = 0.94) {
  const n = original.length;
  const fftSize = 1024;
  const hop = 256;
  const window = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
  const out = new Float32Array(n);
  const weight = new Float32Array(n);
  const reX = new Float32Array(fftSize);
  const imX = new Float32Array(fftSize);
  const reS = new Float32Array(fftSize);
  const imS = new Float32Array(fftSize);
  for (let pos = 0; pos + fftSize <= n; pos += hop) {
    for (let i = 0; i < fftSize; i++) {
      reX[i] = original[pos + i] * window[i];
      imX[i] = 0;
      reS[i] = speech[pos + i] * window[i];
      imS[i] = 0;
    }
    fft(reX, imX, false);
    fft(reS, imS, false);
    for (let i = 0; i < fftSize; i++) {
      const magX = Math.hypot(reX[i], imX[i]);
      const magS = Math.hypot(reS[i], imS[i]);
      const voiced = magX <= 1e-8 ? 0 : Math.min(1, magS / magX);
      const gain = 1 - voiced * depth;
      reX[i] *= gain;
      imX[i] *= gain;
    }
    fft(reX, imX, true);
    for (let i = 0; i < fftSize; i++) {
      out[pos + i] += reX[i] * window[i];
      weight[pos + i] += window[i] * window[i];
    }
  }
  for (let i = 0; i < n; i++) {
    if (weight[i] > 1e-6) out[i] /= weight[i];
    else out[i] = original[i];
  }
  return out;
}

function fft(re: Float32Array, im: Float32Array, inverse: boolean) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((2 * Math.PI) / len) * (inverse ? 1 : -1);
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextRe;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function rms(samples: Float32Array) {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/**
 * The background keeps running. The translation is laid on top at the moment
 * the words were said, and only the original voice is pulled down there.
 * A longer translation extends the file past the end.
 */
export async function mixVoiceTimeline(
  original: Buffer,
  ext: string,
  totalMs: number,
  pieces: VoicePiece[],
  opts?: { contain?: boolean },
): Promise<{ audio: Buffer; durationMs: number } | null> {
  if (!pieces.length || totalMs < 1) return null;
  try {
    const overlaid = await overlayVoiceTimeline(original, ext, pieces, Boolean(opts?.contain));
    if (overlaid) return overlaid;
  } catch {
    /* the cut-and-place mix still delivers a translation */
  }
  if (opts?.contain) return null;
  return concatVoiceTimeline(original, ext, totalMs, pieces);
}

type VoicePiece = { startMs: number; endMs: number; tts: Buffer; placeMs?: number; playMs?: number };

/**
 * Keep each translated line on the seconds it was spoken. The picture length stays.
 * A line that is longer than the gap before the next one speeds up, at most 2x.
 */
export async function containVoicePieces(pieces: VoicePiece[], totalMs: number): Promise<VoicePiece[] | null> {
  if (!pieces.length || totalMs < 400) return null;
  const ordered = pieces
    .map((piece, index) => ({ piece, index }))
    .sort((a, b) => a.piece.startMs - b.piece.startMs || a.index - b.index);
  const durations = await Promise.all(ordered.map((row) => probeBufferMs(row.piece.tts, "mp3")));
  if (durations.some((ms) => !ms)) return null;
  const placed: Array<VoicePiece | undefined> = new Array(ordered.length);
  await Promise.all(
    ordered.map(async (row, i) => {
      const piece = row.piece;
      const nextStart = i + 1 < ordered.length ? ordered[i + 1].piece.startMs : totalMs;
      const slot = Math.max(400, nextStart - piece.startMs);
      let tts = piece.tts;
      let ms = durations[i];
      if (ms > slot) {
        const sped = await speedToFit(tts, ms, slot);
        if (!sped) return;
        tts = sped.audio;
        ms = sped.ms;
      }
      placed[i] = {
        startMs: piece.startMs,
        endMs: piece.endMs,
        placeMs: piece.startMs,
        playMs: Math.max(200, Math.min(ms, slot)),
        tts,
      };
    }),
  );
  if (placed.some((row) => !row)) return null;
  return placed.filter((row): row is VoicePiece => Boolean(row));
}

async function probeBufferMs(audio: Buffer, ext: string) {
  const dir = await mkdtemp(join(tmpdir(), "talk-probe-"));
  try {
    const file = join(dir, `in.${ext}`);
    await writeFile(file, audio);
    return await probeDurationMs(file);
  } catch {
    return 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function speedToFit(audio: Buffer, fromMs: number, intoMs: number) {
  let factor = fromMs / Math.max(400, intoMs);
  if (factor <= 1.02) return { audio, ms: fromMs };
  if (factor > 2) factor = 2;
  const filters: string[] = [];
  let left = factor;
  while (left > 1.01) {
    const step = Math.min(2, left);
    filters.push(`atempo=${step.toFixed(3)}`);
    left /= step;
  }
  const dir = await mkdtemp(join(tmpdir(), "talk-speed-"));
  try {
    const input = join(dir, "in.mp3");
    const out = join(dir, "out.m4a");
    await writeFile(input, audio);
    await exec(
      ffmpegBin(),
      ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-filter:a", filters.join(","), "-c:a", "aac", "-b:a", "96k", out],
      { timeout: 20000 },
    );
    const sped = await readFile(out);
    const ms = await probeDurationMs(out);
    if (!sped.length || !ms) return null;
    return { audio: sped, ms };
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function pullVideoTrack(videoPath: string, durationMs: number, outName: string, args: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "talk-vid-"));
  try {
    const out = join(dir, outName);
    await exec(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath, ...args, out], {
      timeout: 90000,
    });
    const audio = await readFile(out);
    if (!audio.length) return null;
    const ext = outName.split(".").pop() || "m4a";
    return { audio, durationMs: durationMs || (await probeDurationMs(out)), ext };
  } catch (error) {
    const err = error as { message?: string; stderr?: string };
    const detail = String(err.stderr || err.message || "ffmpeg failed")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-2)
      .join(" ")
      .slice(0, 280);
    console.warn(`[video] ffmpeg ${outName} bin=${ffmpegBin()}: ${detail}`);
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Audio track only. The picture bytes are not decoded. A header with no samples is a failed pull. */
export async function extractVideoAudio(videoPath: string) {
  const durationMs = await probeDurationMs(videoPath);
  const wav = await pullVideoTrack(videoPath, durationMs, "a.wav", ["-vn", "-map", "0:a:0?", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"]);
  if (wav && wav.audio.length > 1000) return wav;
  const aac = await pullVideoTrack(videoPath, durationMs, "a.m4a", ["-vn", "-ac", "1", "-c:a", "aac", "-b:a", "96k"]);
  if (aac && aac.audio.length > 500) return aac;
  return null;
}

function soundtrackName(audio: Buffer) {
  if (audio.length >= 12 && audio.toString("ascii", 0, 4) === "RIFF") return "a.wav";
  if (audio.length >= 8 && audio.toString("ascii", 4, 8) === "ftyp") return "a.m4a";
  if (audio.length >= 3 && (audio.toString("ascii", 0, 3) === "ID3" || (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0))) return "a.mp3";
  return "a.m4a";
}

/** Put a new soundtrack on the video. The picture stream is copied. */
export async function muxVideoKeepPicture(videoPath: string, audio: Buffer, durationMs: number) {
  const dir = await mkdtemp(join(tmpdir(), "talk-mux-"));
  try {
    const audioName = soundtrackName(audio);
    const audioPath = join(dir, audioName);
    const out = join(dir, "out.mp4");
    await writeFile(audioPath, audio);
    const seconds = Math.max(0.3, durationMs / 1000);
    await exec(
      ffmpegBin(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        videoPath,
        "-i",
        audioPath,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-t",
        seconds.toFixed(3),
        "-movflags",
        "+faststart",
        out,
      ],
      { timeout: 90000 },
    );
    const video = await readFile(out);
    return video.length ? video : null;
  } catch (error) {
    const err = error as { message?: string; stderr?: string };
    const detail = String(err.stderr || err.message || "mux failed")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-2)
      .join(" ")
      .slice(0, 280);
    console.warn(`[video] mux bin=${ffmpegBin()}: ${detail}`);
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function overlayVoiceTimeline(
  original: Buffer,
  ext: string,
  pieces: VoicePiece[],
  contain = false,
) {
  const dir = await mkdtemp(join(tmpdir(), "talk-over-"));
  try {
    const safeExt = ext.replace(/[^a-z0-9]/gi, "") || "m4a";
    const input = join(dir, `in.${safeExt}`);
    const rawPath = join(dir, "in.f32");
    await writeFile(input, original);
    const raw = await decodeF32(input, rawPath);
    if (raw.length < 4800) return null;
    const cleaned = contain ? await dubBackground(raw) : await backgroundBed(raw, 0.94);
    let bed = new Float32Array(raw);
    const rate = 48000;
    for (const piece of pieces) {
      const a = Math.max(0, Math.min(bed.length, Math.round((piece.startMs * rate) / 1000)));
      const b = Math.max(a, Math.min(bed.length, Math.round((piece.endMs * rate) / 1000)));
      for (let i = a; i < b; i++) bed[i] = cleaned[i];
    }
    for (let p = 0; p < pieces.length; p++) {
      const piece = pieces[p];
      const ttsExt = piece.tts.length > 8 && piece.tts.subarray(4, 8).toString("ascii") === "ftyp" ? "m4a" : "mp3";
      const ttsPath = join(dir, `tts${p}.${ttsExt}`);
      const ttsPcm = join(dir, `tts${p}.f32`);
      await writeFile(ttsPath, piece.tts);
      const voice = await decodeF32(ttsPath, ttsPcm);
      if (voice.length < 480) continue;
      const a = Math.max(0, Math.min(raw.length, Math.round((piece.startMs * rate) / 1000)));
      const b = Math.max(a, Math.min(raw.length, Math.round((piece.endMs * rate) / 1000)));
      const spoken = raw.subarray(a, Math.max(b, a + 1));
      const spokenRms = rms(spoken);
      const placeAt = piece.placeMs ?? piece.startMs;
      let start = Math.max(0, Math.round((placeAt * rate) / 1000));
      let voiceUse = voice;
      if (contain) {
        const capMs = piece.playMs && piece.playMs > 0 ? piece.playMs : 0;
        if (capMs) {
          const cap = Math.max(1, Math.round((capMs * rate) / 1000));
          if (voiceUse.length > cap) voiceUse = voiceUse.subarray(0, cap);
        }
        if (start >= bed.length) continue;
        if (start + voiceUse.length > bed.length) voiceUse = voiceUse.subarray(0, bed.length - start);
        const cover = Math.min(bed.length, start + voiceUse.length);
        for (let i = start; i < cover; i++) bed[i] = cleaned[i];
      } else if (start + voiceUse.length > bed.length) {
        const grown = new Float32Array(start + voiceUse.length);
        grown.set(bed);
        bed = grown;
      }
      const voiceRms = rms(voiceUse);
      let scale = 1;
      if (voiceRms > 1e-5) {
        if (contain) {
          const under = rms(bed.subarray(start, Math.min(bed.length, start + voiceUse.length)));
          const lead = Math.max((spokenRms || 0.12) * 1.8, under * 2.6, 0.09);
          scale = Math.min(4, Math.max(0.6, lead / voiceRms));
        } else {
          scale = Math.min(2.2, Math.max(0.35, (spokenRms || 0.12) / voiceRms));
        }
      }
      for (let i = 0; i < voiceUse.length; i++) bed[start + i] += voiceUse[i] * scale;
    }
    let peak = 0;
    for (let i = 0; i < bed.length; i++) peak = Math.max(peak, Math.abs(bed[i]));
    const gain = peak > 0.98 ? 0.98 / peak : 1;
    const pcm = Buffer.alloc(bed.length * 2);
    for (let i = 0; i < bed.length; i++) {
      const sample = Math.max(-1, Math.min(1, bed[i] * gain));
      pcm.writeInt16LE((sample * 32767) | 0, i * 2);
    }
    const pcmPath = join(dir, "mix.s16");
    const out = join(dir, "out.m4a");
    await writeFile(pcmPath, pcm);
    await exec(
      ffmpegBin(),
      ["-hide_banner", "-loglevel", "error", "-y", "-f", "s16le", "-ar", "48000", "-ac", "1", "-i", pcmPath, "-c:a", "aac", "-b:a", "64k", out],
      { timeout: 25000 },
    );
    const audio = await readFile(out);
    const durationMs = await probeDurationMs(out);
    return { audio, durationMs: durationMs || Math.round((bed.length / rate) * 1000) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function decodeF32(input: string, outPcm: string) {
  await exec(
    ffmpegBin(),
    ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-f", "f32le", "-ac", "1", "-ar", "48000", outPcm],
    { timeout: 20000 },
  );
  const buf = await readFile(outPcm);
  const samples = new Float32Array(Math.floor(buf.length / 4));
  for (let i = 0; i < samples.length; i++) samples[i] = buf.readFloatLE(i * 4);
  return samples;
}

async function concatVoiceTimeline(
  original: Buffer,
  ext: string,
  totalMs: number,
  pieces: { startMs: number; endMs: number; tts: Buffer }[],
): Promise<{ audio: Buffer; durationMs: number } | null> {
  if (!pieces.length || totalMs < 1) return null;
  const dir = await mkdtemp(join(tmpdir(), "talk-mix-"));
  try {
    const safeExt = ext.replace(/[^a-z0-9]/gi, "") || "m4a";
    const input = join(dir, `in.${safeExt}`);
    await writeFile(input, original);
    const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", input];
    const filters: string[] = [];
    const labels: string[] = [];
    let cursor = 0;
    let part = 0;
    const pushOrig = (startMs: number, endMs: number) => {
      if (endMs - startMs < 30) return;
      const label = `o${part}`;
      part += 1;
      filters.push(
        `[0:a]atrim=start=${(startMs / 1000).toFixed(3)}:end=${(endMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS,aformat=sample_rates=16000:channel_layouts=mono[${label}]`,
      );
      labels.push(`[${label}]`);
    };
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      if (piece.startMs > cursor) pushOrig(cursor, piece.startMs);
      const ttsPath = join(dir, `tts${i}.mp3`);
      await writeFile(ttsPath, piece.tts);
      args.push("-i", ttsPath);
      const label = `t${part}`;
      part += 1;
      filters.push(`[${i + 1}:a]asetpts=PTS-STARTPTS,aformat=sample_rates=16000:channel_layouts=mono[${label}]`);
      labels.push(`[${label}]`);
      cursor = Math.max(cursor, piece.endMs);
    }
    if (totalMs > cursor) pushOrig(cursor, totalMs);
    if (!labels.length) return null;
    const out = join(dir, "out.m4a");
    if (labels.length === 1) {
      filters[filters.length - 1] = filters[filters.length - 1].replace(/\[[^\]]+\]$/, "[out]");
    } else {
      filters.push(`${labels.join("")}concat=n=${labels.length}:v=0:a=1[out]`);
    }
    args.push("-filter_complex", filters.join(";"), "-map", "[out]", "-c:a", "aac", "-b:a", "64k", out);
    await exec(ffmpegBin(), args, { timeout: 25000 });
    const audio = await readFile(out);
    const durationMs = await probeDurationMs(out);
    return { audio, durationMs: durationMs || totalMs };
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function probeDurationMs(file: string) {
  try {
    const { stderr } = await exec(ffmpegBin(), ["-hide_banner", "-i", file], { timeout: 8000 }).catch((error: { stderr?: string }) => ({
      stderr: error.stderr || "",
    }));
    const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr || ""));
    if (!match) return 0;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
  } catch {
    return 0;
  }
}
