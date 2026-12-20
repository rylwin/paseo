import type {
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
  AudioPlaybackSource,
} from "./audio-engine-types";

import { microphonePermissionDenied } from "./audio-engine-types";
import { createNativeEngineLease, type NativeEngineLease } from "./native-engine-lease";
import { createPlaybackQueue } from "./playback";
import { playPcm16 } from "./pcm";

interface NativeSubscription {
  remove(): void;
}

interface MicrophonePermission {
  granted: boolean;
}

/** The surface of `@getpaseo/expo-two-way-audio` the engine drives. */
export interface TwoWayAudioModule {
  initialize(): Promise<boolean>;
  tearDown(): void;
  /** May return a promise: `true` settles once the device is open, `false` once it has closed. */
  toggleRecording(value: boolean): boolean | Promise<boolean>;
  /** Rejects when the device cannot be opened; a rejection that is an `AudioCaptureStartError` keeps its reason. */
  startDictation(): boolean | Promise<boolean>;
  releaseAudioSession(): void;
  playPCMData(data: Uint8Array): void;
  getMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  requestMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  addExpoTwoWayAudioEventListener(
    event: "onMicrophoneData",
    listener: (event: { data: Uint8Array }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onInputVolumeLevelData",
    listener: (event: { data: number }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onAudioInterruption",
    listener: (event: { data: string }) => void,
  ): NativeSubscription;
}

export interface NativeAudioEngineDeps {
  native: TwoWayAudioModule & Parameters<typeof playPcm16>[3];
  microphoneOwner?: { acquire(): () => void };
  /** Plays encoded audio (wav, mp3, ...) through the platform player. */
  playEncodedAudio(
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal,
    context: { isCaptureActive(): boolean },
  ): Promise<number>;
}

// Voice mode and dictation each create an engine, but the native module holds a single engine
// per app. Every JS engine on the same module shares one lease, so one engine's teardown
// cannot free the native engine another still uses (#4147).
const leases = new WeakMap<TwoWayAudioModule, NativeEngineLease>();

function leaseFor(native: TwoWayAudioModule): NativeEngineLease {
  let lease = leases.get(native);
  if (!lease) {
    lease = createNativeEngineLease(native);
    leases.set(native, lease);
  }
  return lease;
}

export function createNativeAudioEngine(
  deps: NativeAudioEngineDeps,
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
): AudioEngine {
  const { microphoneOwner, native } = deps;
  const lease = leaseFor(native);

  // Initialization, capture, and teardown on this engine can overlap. Keep the one
  // exclusive reservation until the last of them is done.
  let microphoneHolders = 0;
  let releaseMicrophone: (() => void) | undefined;
  function holdMicrophone(): () => void {
    if (microphoneHolders === 0) {
      releaseMicrophone = microphoneOwner?.acquire();
    }
    microphoneHolders++;
    return () => {
      if (--microphoneHolders === 0) {
        releaseMicrophone?.();
        releaseMicrophone = undefined;
      }
    };
  }

  interface Capture {
    opening: Promise<boolean>;
    release: () => void;
    cancellation?: Error;
    closing?: Promise<void>;
  }
  let capture: Capture | null = null;
  let stopGeneration = 0;

  const refs: {
    initialized: boolean;
    captureActive: boolean;
    muted: boolean;
    destroyed: boolean;
  } = {
    initialized: false,
    captureActive: false,
    muted: false,
    destroyed: false,
  };

  const microphoneSubscription = native.addExpoTwoWayAudioEventListener(
    "onMicrophoneData",
    (event: { data: Uint8Array }) => {
      if (!refs.captureActive || refs.muted) {
        return;
      }
      const pcm = event.data;
      callbacks.onCaptureData(pcm);
    },
  );
  const volumeSubscription = native.addExpoTwoWayAudioEventListener(
    "onInputVolumeLevelData",
    (event: { data: number }) => {
      if (!refs.captureActive) {
        return;
      }
      const level = refs.muted ? 0 : event.data;
      callbacks.onVolumeLevel(level);
    },
  );
  const interruptionSubscription = native.addExpoTwoWayAudioEventListener(
    "onAudioInterruption",
    (event: { data: string }) => {
      if (event.data === "capture_paused" || event.data === "capture_resumed") {
        if (refs.captureActive) {
          callbacks.onCaptureAvailabilityChange?.(event.data === "capture_resumed");
        }
        return;
      }
      if (event.data !== "blocked") {
        return;
      }
      const wasCaptureActive = refs.captureActive;
      refs.captureActive = false;
      // A terminal interruption has already stopped active capture. During a
      // transition, only the pending native operation can hand ownership back.
      if (wasCaptureActive && capture && !capture.closing) {
        finishCapture(capture);
      }
      refs.muted = false;
      callbacks.onVolumeLevel(0);
      if (wasCaptureActive) {
        callbacks.onInterruption?.();
      }
    },
  );

  let initializing: Promise<void> | null = null;
  async function ensureInitialized(): Promise<void> {
    if (refs.destroyed) {
      throw new Error("Audio engine destroyed");
    }
    if (refs.initialized) {
      return;
    }
    initializing ??= (async () => {
      try {
        await lease.acquire();
        if (refs.destroyed) {
          releaseNativeEngine();
          throw new Error("Audio engine destroyed");
        }
        refs.initialized = true;
      } finally {
        initializing = null;
      }
    })();
    await initializing;
  }

  /**
   * Release the OS audio session as soon as we are neither capturing nor playing.
   * Holding it keeps the user's background music paused — on iOS the non-mixing
   * `.playAndRecord` category survives backgrounding and is re-asserted on every
   * foreground, so an unreleased session means their music never comes back.
   */
  function releaseSessionIfIdle(): void {
    if (!refs.initialized || refs.destroyed) {
      return;
    }
    if (capture || playback.isPlaying()) {
      return;
    }
    // The wrapper no-ops on binaries whose native module predates this function.
    native.releaseAudioSession();
  }

  async function ensureMicrophonePermission(): Promise<void> {
    const permission = await native.getMicrophonePermissionsAsync().catch(() => null);
    if (permission?.granted) return;

    let cause: unknown;
    try {
      if ((await native.requestMicrophonePermissionsAsync()).granted) return;
    } catch (error) {
      cause = error;
    }
    throw microphonePermissionDenied(cause);
  }

  function checkCaptureCanOpen(): void {
    if (refs.destroyed) throw new Error("Audio engine destroyed");
    if (capture?.cancellation) throw capture.cancellation;
  }

  async function openCapture(): Promise<boolean> {
    checkCaptureCanOpen();
    await ensureMicrophonePermission();
    checkCaptureCanOpen();
    await ensureInitialized();
    checkCaptureCanOpen();
    return options?.captureMode === "dictation"
      ? native.startDictation()
      : native.toggleRecording(true);
  }

  function finishCapture(attempt: Capture, releaseSession = false): void {
    if (capture !== attempt) return;
    capture = null;
    try {
      if (releaseSession) releaseSessionIfIdle();
    } finally {
      attempt.release();
    }
  }

  function closeCapture(attempt: Capture, reason: string): Promise<void> {
    refs.captureActive = false;
    attempt.cancellation ??= new Error(reason);
    // A stop requested during open must still close the device if that open succeeds.
    attempt.closing ??= (async () => {
      try {
        if (await attempt.opening.catch(() => false)) {
          await native.toggleRecording(false);
        }
      } finally {
        finishCapture(attempt, true);
      }
    })();
    return attempt.closing;
  }

  function releaseNativeEngine(): void {
    try {
      // Native keeps the session active while any wrapper is capturing or playing.
      native.releaseAudioSession();
    } finally {
      lease.release();
    }
  }

  async function playAudio(audio: AudioPlaybackSource, signal: AbortSignal): Promise<number> {
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (signal.aborted) throw new Error("Playback stopped");
    if (audio.type.startsWith("audio/pcm")) {
      await ensureInitialized();
      if (signal.aborted) throw new Error("Playback stopped");
      return playPcm16(bytes, audio.type, signal, native);
    }
    return deps.playEncodedAudio(bytes, audio.type, signal, {
      isCaptureActive: () => refs.captureActive,
    });
  }
  const playback = createPlaybackQueue(playAudio, releaseSessionIfIdle);

  return {
    async initialize() {
      // Initializing can configure the OS audio session before recording starts.
      const release = holdMicrophone();
      try {
        await ensureInitialized();
      } finally {
        release();
      }
    },

    async destroy() {
      if (refs.destroyed) return;
      refs.destroyed = true;
      const attempt = capture;
      const release = attempt ? holdMicrophone() : undefined;
      // GPUI has per-engine device tokens. Its destroy can return during an open;
      // keep that attempt's native engine alive until its late close finishes.
      const detachClose = !microphoneOwner && !refs.captureActive && !attempt?.closing;
      const closing = attempt && closeCapture(attempt, "Audio engine destroyed");
      const releaseEngine = () => {
        try {
          if (refs.initialized) {
            refs.initialized = false;
            releaseNativeEngine();
          }
        } finally {
          release?.();
        }
      };
      try {
        playback.destroy();
        if (closing && !detachClose) await closing;
        refs.muted = false;
        callbacks.onVolumeLevel(0);
      } finally {
        try {
          microphoneSubscription.remove();
          volumeSubscription.remove();
          interruptionSubscription.remove();
        } finally {
          if (closing && detachClose) {
            void closing.finally(releaseEngine).catch(() => undefined);
          } else {
            releaseEngine();
          }
        }
      }
    },

    async startCapture() {
      const generation = stopGeneration;
      let closing = capture?.closing;
      while (closing) {
        if (refs.destroyed || generation !== stopGeneration) break;
        await closing;
        closing = capture?.closing;
      }
      if (refs.destroyed) throw new Error("Audio engine destroyed");
      if (generation !== stopGeneration) throw new Error("Capture cancelled");
      if (refs.captureActive) return;

      if (!capture) {
        const release = holdMicrophone();
        capture = { opening: Promise.resolve().then(openCapture), release };
      }
      const attempt = capture;
      try {
        const isRecording = await attempt.opening;
        if (attempt.cancellation) {
          await attempt.closing;
          throw attempt.cancellation;
        }
        if (!isRecording) throw new Error("Microphone capture could not start.");
        refs.captureActive = true;
      } catch (error) {
        if (!attempt.closing) finishCapture(attempt);
        throw error;
      }
    },

    async stopCapture() {
      stopGeneration++;
      const closing = capture && closeCapture(capture, "Capture cancelled");
      refs.muted = false;
      callbacks.onVolumeLevel(0);
      callbacks.onCaptureAvailabilityChange?.(true);
      if (closing) {
        await closing;
      } else {
        releaseSessionIfIdle();
      }
    },

    toggleMute() {
      refs.muted = !refs.muted;
      if (refs.muted) {
        callbacks.onVolumeLevel(0);
      }
      return refs.muted;
    },

    isMuted() {
      return refs.muted;
    },

    play: playback.play,
    stop: playback.stop,
    clearQueue: playback.clearQueue,
    isPlaying: playback.isPlaying,
  };
}
