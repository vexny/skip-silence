import { browser } from "#imports";

/**
 * Real-time silence detection for a single media element.
 *
 * Two detection backends:
 * 1. AudioWorklet (off-main-thread, v6 primary) — low latency, no timer throttling
 * 2. AnalyserNode polling (main-thread, v5 fallback) — works when AudioWorklet unavailable
 *
 * Audio graph (AudioWorklet mode):
 * MediaElementSource → VolumeProcessor (AudioWorklet, passthrough + RMS) →
 * DelayNode (lookahead) → GainNode (mute) → destination
 *
 * Audio graph (AnalyserNode mode):
 * MediaElementSource → AnalyserNode (time-domain) → destination
 * (mute via polling via setInterval)
 */

export interface VolumeSample {
  volumeDb: number;
  thresholdDb: number;
  silent: boolean;
}

export interface ThresholdConfig {
  dynamicThreshold: boolean;
  manualThresholdDb: number;
}

export interface DetectorCallbacks {
  onSample: (sample: VolumeSample) => void;
  onModeChange?: (mode: "audioworklet" | "analysernode") => void;
  onBlocked?: (reason: "cors" | "drm") => void;
}

/**
 * Audio output delay while lookahead is active. Audio lagging video becomes
 * detectable at ~125ms (ITU-R BT.1359 lip-sync threshold) — stay well under,
 * while leaving room for detection latency (~21ms) + the scheduled unmute.
 */
export const LOOKAHEAD_S = 0.06;

const WINDOW_SAMPLES = 1024; // must match volume-processor.ts (~21ms at 48kHz)
const RING_SIZE = 470; // ~10s of volume history
const RECALC_EVERY_SAMPLES = 23; // recompute dynamic threshold every ~500ms
const WARMUP_SAMPLES = 47; // ~1s before dynamic threshold kicks in
const NOISE_FLOOR_PERCENTILE = 0.15;
const THRESHOLD_MARGIN_DB = 3;
const HYSTERESIS_DB = 3; // Schmitt trigger: exit silence only this far above threshold
const MIN_THRESHOLD_DB = -60;
const MAX_THRESHOLD_DB = -20;
const MIN_VOLUME_DB = -100; // reported floor for digital silence

interface AudioWorkletGraph {
  worklet: AudioWorkletNode;
  delay: DelayNode;
  gain: GainNode;
}

interface AnalyserGraph {
  analyser: AnalyserNode;
  source: MediaElementAudioSourceNode;
  buffer: Float32Array;
}

let sharedCtx: AudioContext | undefined;
let workletModule: Promise<void> | undefined;
const workletGraphs = new WeakMap<HTMLMediaElement, Promise<AudioWorkletGraph>>();
const analyserGraphs = new WeakMap<HTMLMediaElement, AnalyserGraph>();

function getContext(): AudioContext {
  sharedCtx ??= new AudioContext();
  return sharedCtx;
}

// ponytail: the context is never suspended — suspending would kill audio for
// elements that keep playing while we're detached. Idle graph cost is tiny.
function resumeContext(ctx: AudioContext) {
  if (ctx.state !== "suspended") return;
  ctx.resume();
  // Autoplay policy may keep the context suspended, which would leave the
  // rerouted media silent — retry on the next user gesture.
  const retry = () => ctx.resume();
  document.addEventListener("pointerdown", retry, { once: true, capture: true });
  document.addEventListener("keydown", retry, { once: true, capture: true });
}

function getWorkletGraph(el: HTMLMediaElement): Promise<AudioWorkletGraph> {
  let graph = workletGraphs.get(el);
  if (!graph) {
    graph = (async () => {
      const ctx = getContext();
      workletModule ??= ctx.audioWorklet.addModule(
        browser.runtime.getURL("/volume-processor.js"),
      );
      await workletModule;
      const source = ctx.createMediaElementSource(el);
      const worklet = new AudioWorkletNode(ctx, "volume-processor");
      const delay = ctx.createDelay(1);
      const gain = ctx.createGain();
      source.connect(worklet);
      worklet.connect(delay);
      delay.connect(gain);
      gain.connect(ctx.destination);
      return { worklet, delay, gain };
    })();
    workletGraphs.set(el, graph);
  }
  return graph;
}

function getAnalyserGraph(el: HTMLMediaElement): AnalyserGraph {
  let graph = analyserGraphs.get(el);
  if (!graph) {
    const ctx = getContext();
    const source = ctx.createMediaElementSource(el);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    const buffer = new Float32Array(analyser.frequencyBinCount);
    source.connect(analyser);
    analyser.connect(ctx.destination);
    graph = { analyser, source, buffer };
    analyserGraphs.set(el, graph);
  }
  return graph;
}

function releaseAnalyserGraph(el: HTMLMediaElement) {
  const graph = analyserGraphs.get(el);
  if (graph) {
    graph.source.disconnect();
    graph.analyser.disconnect();
    analyserGraphs.delete(el);
  }
}

export class SilenceDetector {
  onSample: (sample: VolumeSample) => void = () => {};
  onModeChange?: (mode: "audioworklet" | "analysernode") => void;
  onBlocked?: (reason: "cors" | "drm") => void;

  #el: HTMLMediaElement;
  #getConfig: () => ThresholdConfig;
  #workletGraph: AudioWorkletGraph | undefined;
  #running = false;
  #lookahead = false;
  #mode: "audioworklet" | "analysernode" = "audioworklet";

  // AnalyserNode polling
  #pollInterval: ReturnType<typeof setInterval> | undefined;
  #pollIntervalMs = 25; // matches v5 ~40Hz

  // Shared threshold state
  #history: number[] = [];
  #dynamicThresholdDb: number | undefined;
  #samplesSinceRecalc = 0;
  #silent = false;

  constructor(
    el: HTMLMediaElement,
    getConfig: () => ThresholdConfig,
    callbacks: { onSample: (sample: VolumeSample) => void; onModeChange?: (mode: "audioworklet" | "analysernode") => void; onBlocked?: (reason: "cors" | "drm") => void } = { onSample: () => {} },
  ) {
    this.#el = el;
    this.#getConfig = getConfig;
    this.onSample = callbacks.onSample ?? (() => {});
    this.onModeChange = callbacks.onModeChange;
    this.onBlocked = callbacks.onBlocked;
  }

  /** Undefined until the async graph setup completes. */
  get gain(): GainNode | undefined {
    return this.#workletGraph?.gain;
  }

  /** Duration of one volume sample in ms. */
  get windowMs(): number {
    return (WINDOW_SAMPLES / getContext().sampleRate) * 1000;
  }

  get mode(): "audioworklet" | "analysernode" {
    return this.#mode;
  }

  setLookahead(active: boolean) {
    this.#lookahead = active;
    if (this.#workletGraph && this.#running) {
      this.#workletGraph.delay.delayTime.value = active ? LOOKAHEAD_S : 0;
    }
  }

  /** Switch detection backend. */
  async setMode(mode: "audioworklet" | "analysernode"): Promise<void> {
    if (mode === this.#mode) return;
    const wasRunning = this.#running;
    if (wasRunning) this.stop();
    this.#mode = mode;
    this.onModeChange?.(mode);
    if (wasRunning) await this.start();
  }

  async start(): Promise<"audioworklet" | "analysernode"> {
    if (this.#running) return this.#mode;
    this.#running = true;
    resumeContext(getContext());

    if (this.#mode === "audioworklet") {
      try {
        const graph = await getWorkletGraph(this.#el);
        this.#workletGraph = graph;
        graph.delay.delayTime.value = this.#lookahead ? LOOKAHEAD_S : 0;
        graph.worklet.port.postMessage(true);
        graph.worklet.port.onmessage = (event: MessageEvent<number>) => {
          if (this.#running) this.#onRms(event.data);
        };
        return "audioworklet";
      } catch (error) {
        console.warn("[skip-silence] AudioWorklet failed, falling back to AnalyserNode", error);
        this.#mode = "analysernode";
        this.onModeChange?.("analysernode");
        return this.start(); // retry with fallback
      }
    } else {
      // AnalyserNode polling mode (v5 style)
      const graph = getAnalyserGraph(this.#el);
      this.#pollInterval = setInterval(() => {
        if (!this.#running) return;
        // getFloatTimeDomainData types mismatch: expects Float32Array<ArrayBuffer> but
        // standard lib declares Float32Array<ArrayBufferLike>. Cast through unknown.
        // @ts-expect-error - lib types mismatch, runtime is fine
        graph.analyser.getFloatTimeDomainData(graph.buffer);
        let peak = 0;
        for (let i = 0; i < graph.buffer.length; i++) {
          peak = Math.max(peak, Math.abs(graph.buffer[i]));
        }
        const rms = peak * 0.707; // rough peak→RMS for sine-like content
        this.#onRms(rms);
      }, this.#pollIntervalMs);
      return "analysernode";
    }
  }

  stop() {
    if (!this.#running) return;
    this.#running = false;
    this.#silent = false;

    if (this.#mode === "audioworklet" && this.#workletGraph) {
      this.#workletGraph.worklet.port.postMessage(false);
      this.#workletGraph.delay.delayTime.value = 0;
    } else if (this.#pollInterval) {
      clearInterval(this.#pollInterval);
      this.#pollInterval = undefined;
      releaseAnalyserGraph(this.#el);
    }
  }

  #onRms(rms: number) {
    const rawDb = 20 * Math.log10(rms); // -Infinity on digital silence
    const volumeDb = Math.max(rawDb, MIN_VOLUME_DB);
    const thresholdDb = this.#updateThreshold(rawDb);

    // Schmitt trigger: enter below threshold, exit only above threshold + gap
    if (this.#silent) {
      if (volumeDb > thresholdDb + HYSTERESIS_DB) this.#silent = false;
    } else if (volumeDb < thresholdDb) {
      this.#silent = true;
    }

    this.onSample({ volumeDb, thresholdDb, silent: this.#silent });
  }

  #updateThreshold(rawDb: number): number {
    const config = this.#getConfig();
    if (!config.dynamicThreshold) return config.manualThresholdDb;

    if (Number.isFinite(rawDb)) {
      this.#history.push(rawDb);
      if (this.#history.length > RING_SIZE) this.#history.shift();
    }

    if (
      this.#dynamicThresholdDb === undefined ||
      ++this.#samplesSinceRecalc >= RECALC_EVERY_SAMPLES
    ) {
      this.#samplesSinceRecalc = 0;
      if (this.#history.length >= WARMUP_SAMPLES) {
        const sorted = [...this.#history].sort((a, b) => a - b);
        const noiseFloor = sorted[Math.floor(sorted.length * NOISE_FLOOR_PERCENTILE)];
        this.#dynamicThresholdDb = Math.min(
          Math.max(noiseFloor + THRESHOLD_MARGIN_DB, MIN_THRESHOLD_DB),
          MAX_THRESHOLD_DB,
        );
      }
    }

    return this.#dynamicThresholdDb ?? config.manualThresholdDb;
  }
}