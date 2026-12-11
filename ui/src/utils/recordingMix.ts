/**
 * The microphone and, when it is recorded too, the computer's own sound, mixed into one recording. A compressor keeps
 * two people talking at once from clipping. Each source gets its own meter, so the page can show that both arrive.
 */
export interface Meters {
  /** The loudest sound of each source since it was last read, 0 to 1. */
  microphone: () => number;
  system: (() => number) | null;
  /**
   * How loud the last moment was (RMS, 0 to 1), of each source (the microphone, then the computer's sound): sustained
   * sound such as speech, where a key press is a sharp peak but little energy. The other side of a call counts too.
   */
  loudness: () => number[];
}

interface Meter { peak: () => number; rms: () => number }

function meter(context: AudioContext, source: AudioNode): Meter {
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    peak: () => {
      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const v of samples) peak = Math.max(peak, Math.abs(v));
      return peak;
    },
    rms: () => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      return Math.sqrt(sum / samples.length);
    },
  };
}

export function mixSources(context: AudioContext, into: AudioNode, microphone: MediaStream, system: MediaStream | null): Meters {
  const mic = context.createMediaStreamSource(microphone);
  if (!system) {
    mic.connect(into);
    const m = meter(context, mic);
    return { microphone: m.peak, system: null, loudness: () => [m.rms()] };
  }
  const mix = context.createDynamicsCompressor();
  mix.threshold.value = -12;
  mix.ratio.value = 4;
  mix.connect(into);
  const other = context.createMediaStreamSource(system);
  mic.connect(mix);
  other.connect(mix);
  const m = meter(context, mic);
  const o = meter(context, other);
  return { microphone: m.peak, system: o.peak, loudness: () => [m.rms(), o.rms()] };
}
