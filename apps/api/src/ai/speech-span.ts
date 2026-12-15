export type SpeechSpan = { startMs: number; endMs: number };

const RATE = 16000;

/**
 * Human-speech windows on 16 kHz mono PCM.
 * Steady tones, noise, and silence stay unmarked. A groan can still mark, and the
 * hearer drops it later when the transcript is only a filler.
 */
export function speechSpans(samples: Int16Array, sampleRate = RATE): SpeechSpan[] {
  const frame = Math.floor(sampleRate * 0.02);
  const hop = Math.floor(sampleRate * 0.01);
  if (samples.length < frame * 6) return [];
  const hopMs = (hop / sampleRate) * 1000;
  const frames: { rms: number; voiced: boolean }[] = [];
  const offsets: number[] = [];
  for (let i = 0; i + frame <= samples.length; i += hop) {
    let sum = 0;
    let zc = 0;
    let prev = samples[i];
    for (let n = 0; n < frame; n++) {
      const v = samples[i + n];
      sum += v * v;
      if ((v >= 0 && prev < 0) || (v < 0 && prev >= 0)) zc += 1;
      prev = v;
    }
    const rms = Math.sqrt(sum / frame) / 32768;
    frames.push({ rms, voiced: false });
    offsets.push(i);
    frames[frames.length - 1].voiced = zc / frame > 0.008 && zc / frame < 0.2;
  }
  const levels = frames.map((row) => row.rms).sort((a, b) => a - b);
  const floor = levels[Math.floor(levels.length * 0.2)] || 0;
  const gate = Math.max(0.02, floor * 4);
  for (let i = 0; i < frames.length; i++) {
    if (!frames[i].voiced || frames[i].rms < gate) {
      frames[i].voiced = false;
      continue;
    }
    const pitch = voicePitch(samples, offsets[i], frame, sampleRate);
    frames[i].voiced = pitch.conf >= 0.4 && pitch.hz >= 85 && pitch.hz <= 320;
  }

  const spans: SpeechSpan[] = [];
  let run = -1;
  let quiet = 0;
  let armed = 0;
  const finish = (endIndex: number) => {
    if (run < 0) return;
    const startMs = Math.max(0, run * hopMs);
    const endMs = Math.min(samples.length / sampleRate * 1000, endIndex * hopMs);
    const slice = frames.slice(run, Math.max(run + 1, endIndex));
    const voiced = slice.filter((row) => row.voiced).length;
    if (endMs - startMs >= 200 && voiced / slice.length >= 0.28 && syllableLike(slice.map((row) => row.rms))) {
      spans.push({ startMs: Math.round(startMs), endMs: Math.round(endMs) });
    }
    run = -1;
    quiet = 0;
    armed = 0;
  };
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].voiced) {
      armed += 1;
      quiet = 0;
      if (run < 0 && armed >= 4) run = i - 3;
    } else if (run >= 0) {
      quiet += 1;
      if (quiet >= 14) finish(i - quiet);
    } else {
      armed = 0;
    }
  }
  if (run >= 0) finish(frames.length);

  const merged: SpeechSpan[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span.startMs - prev.endMs <= 280) prev.endMs = span.endMs;
    else merged.push({ ...span });
  }
  return merged.slice(0, 12);
}

function syllableLike(rms: number[]) {
  if (rms.length < 8) return true;
  const mean = rms.reduce((sum, value) => sum + value, 0) / rms.length;
  if (mean <= 0) return false;
  let variance = 0;
  for (const value of rms) variance += (value - mean) ** 2;
  return Math.sqrt(variance / rms.length) / mean >= 0.15;
}

function voicePitch(samples: Int16Array, offset: number, length: number, rate: number) {
  const minLag = Math.floor(rate / 320);
  const maxLag = Math.floor(rate / 85);
  let energy = 0;
  for (let n = 0; n < length; n++) {
    const v = samples[offset + n];
    energy += v * v;
  }
  if (energy < 1e6) return { hz: 0, conf: 0 };
  let best = 0;
  let bestLag = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let corr = 0;
    const stop = length - lag;
    for (let n = 0; n < stop; n += 2) corr += samples[offset + n] * samples[offset + n + lag];
    corr *= 2;
    if (corr > best) {
      best = corr;
      bestLag = lag;
    }
  }
  return { hz: bestLag ? rate / bestLag : 0, conf: best / energy };
}
