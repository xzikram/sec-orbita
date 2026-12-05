'use client';

/**
 * Persistent Patrol Flashlight / Blitz Controller (`patrolTorch`)
 * --------------------------------------------------------------
 * Keeps the rear camera LED torch continuously ON across:
 *  - Capturing multiple room photos (no flicker/cut-off on shutter!)
 *  - Filling out AC/Lampu/Music checklists inside dark rooms
 *  - Walking between rooms & floors during active patrol (`/security/patrol*`)
 *  - Auto-pausing cleanly when `QRScanner` (html5-qrcode) needs exclusive camera access
 *    or when switching to WhatsApp/other apps, then auto-resuming on return
 *  - Only turning OFF when the officer explicitly toggles Blitz OFF (or finishes patrol at `/summary`).
 */

export const TORCH_STORAGE_KEY = 'patrol-camera-torch';

export interface TorchSnapshot {
  torchWanted: boolean;
  torchActive: boolean;
  hasTorch: boolean;
  isExternalPaused: boolean;
  isPatrolRoute: boolean;
}

type TorchListener = (snapshot: TorchSnapshot) => void;

export function readSavedTorchPreference(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return localStorage.getItem(TORCH_STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

export function writeSavedTorchPreference(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(TORCH_STORAGE_KEY, enabled ? 'on' : 'off');
  } catch {}
}

export function isActivePatrolRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  if (!pathname.startsWith('/security/patrol')) return false;
  if (pathname.startsWith('/security/patrol/summary')) return false;
  return true;
}

/**
 * Safely probes `track.getCapabilities().torch` and applies torch constraints with
 * Android Camera2 warmup retries (some OEMs only report `torch: true` ~150-500ms after video starts).
 */
export async function probeAndApplyTrackTorch(
  track: MediaStreamTrack | null | undefined,
  enable: boolean,
  onCapabilityDetected?: (supported: boolean) => void
): Promise<boolean> {
  if (!track || track.readyState !== 'live') {
    onCapabilityDetected?.(false);
    return false;
  }

  let supportsTorch: boolean | null = null;
  try {
    const caps = typeof (track as any).getCapabilities === 'function' ? (track as any).getCapabilities() : null;
    if (caps && 'torch' in caps) {
      supportsTorch = Boolean(caps.torch);
    }
  } catch {}

  if (supportsTorch === false) {
    onCapabilityDetected?.(false);
    return false;
  }

  if (supportsTorch === true) {
    onCapabilityDetected?.(true);
  }

  try {
    await (track as any).applyConstraints({
      advanced: [{ torch: enable }],
    });
    // Re-check capabilities after applying constraint to confirm hardware support cleanly
    let confirmed = supportsTorch === true;
    try {
      const capsAfter = typeof (track as any).getCapabilities === 'function' ? (track as any).getCapabilities() : null;
      if (capsAfter && 'torch' in capsAfter) {
        confirmed = Boolean(capsAfter.torch);
      }
    } catch {}
    onCapabilityDetected?.(confirmed);
    return confirmed;
  } catch {
    onCapabilityDetected?.(supportsTorch === true);
    return false;
  }
}

class PatrolTorchController {
  private stream: MediaStream | null = null;
  private keeperVideoEl: HTMLVideoElement | null = null;
  private listeners = new Set<TorchListener>();
  private torchWanted = false;
  private torchActive = false;
  private hasTorch = false;
  private currentFacing: 'environment' | 'user' = 'environment';
  private externalPaused = false;
  private activeConsumerCount = 0;
  private currentPath = '';
  private acquirePromise: Promise<MediaStream | null> | null = null;
  private retryTimers: Array<ReturnType<typeof setTimeout>> = [];
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private initializedFromStorage = false;

  private ensureInit() {
    if (!this.initializedFromStorage && typeof window !== 'undefined') {
      this.torchWanted = readSavedTorchPreference();
      this.hasTorch = this.torchWanted; // optimistic until proven otherwise on hardware
      this.initializedFromStorage = true;
    }
  }

  private clearRetryTimers() {
    this.retryTimers.forEach(t => clearTimeout(t));
    this.retryTimers = [];
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
  }

  public getSnapshot(): TorchSnapshot {
    this.ensureInit();
    return {
      torchWanted: this.torchWanted,
      torchActive: this.torchActive,
      hasTorch: this.hasTorch,
      isExternalPaused: this.externalPaused,
      isPatrolRoute: isActivePatrolRoute(this.currentPath),
    };
  }

  public subscribe(listener: TorchListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    const snap = this.getSnapshot();
    this.listeners.forEach(fn => {
      try {
        fn(snap);
      } catch {}
    });
  }

  public isTorchWanted(): boolean {
    this.ensureInit();
    return this.torchWanted;
  }

  public attachKeeperVideo(el: HTMLVideoElement | null) {
    this.keeperVideoEl = el;
    if (el && this.stream && this.stream.active && this.currentFacing === 'environment') {
      try {
        if (el.srcObject !== this.stream) {
          el.srcObject = this.stream;
        }
        el.play().catch(() => {});
      } catch {}
    }
  }

  private bindKeeperElement(mediaStream: MediaStream | null) {
    if (!this.keeperVideoEl) return;
    try {
      if (mediaStream && this.currentFacing === 'environment') {
        if (this.keeperVideoEl.srcObject !== mediaStream) {
          this.keeperVideoEl.srcObject = mediaStream;
        }
        this.keeperVideoEl.play().catch(() => {});
      } else {
        this.keeperVideoEl.srcObject = null;
      }
    } catch {}
  }

  public hasLiveEnvironmentStream(): boolean {
    if (!this.stream || !this.stream.active || this.currentFacing !== 'environment') return false;
    const tracks = this.stream.getVideoTracks();
    return tracks.length > 0 && tracks[0].readyState === 'live' && tracks[0].enabled;
  }

  public getActiveTrack(): MediaStreamTrack | null {
    if (!this.stream || !this.stream.active) return null;
    return this.stream.getVideoTracks()[0] || null;
  }

  private scheduleTorchRetries(stream: MediaStream, track: MediaStreamTrack) {
    this.clearRetryTimers();
    const delays = [180, 480];
    delays.forEach(delay => {
      const t = setTimeout(async () => {
        if (
          this.stream !== stream ||
          this.currentFacing !== 'environment' ||
          track.readyState !== 'live'
        ) {
          return;
        }
        if (this.torchWanted) {
          const ok = await probeAndApplyTrackTorch(track, true, (supported) => {
            this.hasTorch = supported;
          });
          if (ok) {
            this.torchActive = true;
            this.hasTorch = true;
          }
        } else {
          try {
            const c = (track as any).getCapabilities?.();
            if (c && 'torch' in c) {
              this.hasTorch = Boolean(c.torch);
            }
          } catch {}
        }
        this.notify();
      }, delay);
      this.retryTimers.push(t);
    });
  }

  /**
   * Acquires (or reuses instantaneously at 0ms!) the rear MediaStream for CameraCapture.
   */
  public async acquireStream(facing: 'environment' | 'user' = 'environment'): Promise<MediaStream> {
    this.ensureInit();
    this.activeConsumerCount = Math.max(0, this.activeConsumerCount) + 1;

    try {
      // Fast path: reuse warm keeper rear stream without interrupting the LED!
      if (facing === 'environment' && this.hasLiveEnvironmentStream() && this.stream) {
        const track = this.stream.getVideoTracks()[0];
        if (track) {
          if (this.torchWanted) {
            const ok = await probeAndApplyTrackTorch(track, true, (supported) => {
              this.hasTorch = supported;
            });
            this.torchActive = ok;
          }
          this.scheduleTorchRetries(this.stream, track);
          this.notify();
          return this.stream;
        }
      }

      // Switching facing mode or starting fresh stream -> stop previous stream cleanly
      if (this.stream) {
        this.stopAllTracksInternal(false);
      }

      this.currentFacing = facing;

      const mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: facing,
          width: { ideal: 1280 },
          height: { ideal: 960 },
        },
        audio: false,
      });

      this.stream = mediaStream;
      this.currentFacing = facing;

      if (facing === 'environment') {
        this.bindKeeperElement(mediaStream);
        const track = mediaStream.getVideoTracks()[0];
        if (track) {
          track.onended = () => {
            if (this.stream === mediaStream) {
              this.stream = null;
              this.torchActive = false;
              this.notify();
              if (
                this.torchWanted &&
                !this.externalPaused &&
                isActivePatrolRoute(this.currentPath) &&
                typeof document !== 'undefined' &&
                document.visibilityState === 'visible'
              ) {
                this.scheduleKeeperRestore(350);
              }
            }
          };

          const caps = typeof (track as any).getCapabilities === 'function' ? (track as any).getCapabilities() : null;
          this.hasTorch = Boolean(caps?.torch);

          if (this.torchWanted) {
            const ok = await probeAndApplyTrackTorch(track, true, (supported) => {
              this.hasTorch = supported;
            });
            this.torchActive = ok;
          } else {
            this.torchActive = false;
          }
          this.scheduleTorchRetries(mediaStream, track);
        }
      } else {
        this.torchActive = false;
        this.hasTorch = false;
        this.bindKeeperElement(null);
      }

      this.notify();
      return mediaStream;
    } catch (err) {
      this.activeConsumerCount = Math.max(0, this.activeConsumerCount - 1);
      throw err;
    }
  }

  /**
   * Rebinds/keeps the rear stream running as background flashlight keeper when CameraCapture unmounts
   * or finishes taking a photo, as long as torchWanted === true and officer is patrolling!
   */
  public releaseFromConsumer() {
    this.activeConsumerCount = Math.max(0, this.activeConsumerCount - 1);
    const onPatrol = isActivePatrolRoute(this.currentPath);
    const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';

    if (
      this.torchWanted &&
      onPatrol &&
      isVisible &&
      !this.externalPaused &&
      this.currentFacing === 'environment' &&
      this.hasLiveEnvironmentStream() &&
      this.stream
    ) {
      // Keep the MediaStream alive on SecurityLayout's hidden <video> so LED never blinks OFF!
      this.bindKeeperElement(this.stream);
      const track = this.getActiveTrack();
      if (track) {
        probeAndApplyTrackTorch(track, true).then(ok => {
          if (ok) this.torchActive = true;
          this.notify();
        }).catch(() => {});
        this.scheduleTorchRetries(this.stream, track);
      }
      this.notify();
      return;
    }

    // Only stop hardware tracks if torch is OFF, switching away from patrol, or external camera needs it
    if (!this.torchWanted || !onPatrol || !isVisible || this.currentFacing !== 'environment') {
      if (this.activeConsumerCount === 0) {
        this.stopAllTracksInternal(false);
      }
    }
  }

  /**
   * Explicitly toggles flashlight preference ON or OFF from CameraCapture, QRScanner, or Floating Pill.
   */
  public async setTorchWanted(enabled: boolean, activeExternalTrack?: MediaStreamTrack | null): Promise<void> {
    this.ensureInit();
    this.torchWanted = enabled;
    writeSavedTorchPreference(enabled);

    if (activeExternalTrack && activeExternalTrack.readyState === 'live') {
      const ok = await probeAndApplyTrackTorch(activeExternalTrack, enabled, (supported) => {
        if (supported) this.hasTorch = true;
      });
      this.torchActive = enabled && ok;
      this.notify();
      return;
    }

    const track = this.getActiveTrack();
    if (enabled) {
      if (track && this.currentFacing === 'environment') {
        const ok = await probeAndApplyTrackTorch(track, true, (supported) => {
          if (supported) this.hasTorch = true;
        });
        this.torchActive = ok;
        if (this.stream) this.scheduleTorchRetries(this.stream, track);
      } else if (
        isActivePatrolRoute(this.currentPath) &&
        !this.externalPaused &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        await this.ensureKeeperRunning();
      }
    } else {
      // Explicitly turning OFF -> turn off torch constraint and stop keeper if no camera preview open
      this.clearRetryTimers();
      this.torchActive = false;
      if (track) {
        try {
          await (track as any).applyConstraints({ advanced: [{ torch: false }] });
        } catch {}
      }
      if (this.activeConsumerCount === 0) {
        this.stopAllTracksInternal(false);
      }
    }

    this.notify();
  }

  /**
   * Ensures hidden keeper rear stream + LED are running when torchWanted is ON during patrol.
   */
  public async ensureKeeperRunning(): Promise<void> {
    this.ensureInit();
    if (typeof window === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
    if (!this.torchWanted || this.externalPaused) return;
    if (!isActivePatrolRoute(this.currentPath)) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

    if (this.hasLiveEnvironmentStream()) {
      this.bindKeeperElement(this.stream);
      const track = this.getActiveTrack();
      if (track) {
        const ok = await probeAndApplyTrackTorch(track, true, (supported) => {
          if (supported) this.hasTorch = true;
        });
        this.torchActive = ok;
        if (this.stream) this.scheduleTorchRetries(this.stream, track);
        this.notify();
      }
      return;
    }

    if (this.acquirePromise) {
      await this.acquirePromise;
      return;
    }

    this.acquirePromise = (async () => {
      try {
        const mediaStream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: 'environment',
            width: { ideal: 1280 },
            height: { ideal: 960 },
          },
          audio: false,
        });

        if (
          !this.torchWanted ||
          this.externalPaused ||
          !isActivePatrolRoute(this.currentPath) ||
          (typeof document !== 'undefined' && document.visibilityState !== 'visible')
        ) {
          mediaStream.getTracks().forEach(t => {
            try { t.stop(); } catch {}
          });
          return null;
        }

        this.stream = mediaStream;
        this.currentFacing = 'environment';
        this.bindKeeperElement(mediaStream);

        const track = mediaStream.getVideoTracks()[0];
        if (track) {
          track.onended = () => {
            if (this.stream === mediaStream) {
              this.stream = null;
              this.torchActive = false;
              this.notify();
            }
          };
          const ok = await probeAndApplyTrackTorch(track, true, (supported) => {
            this.hasTorch = supported;
          });
          this.torchActive = ok;
          this.scheduleTorchRetries(mediaStream, track);
        }

        this.notify();
        return mediaStream;
      } catch {
        // Permission not granted yet or camera temporarily held -> wait silently until officer opens camera
        this.torchActive = false;
        this.notify();
        return null;
      } finally {
        this.acquirePromise = null;
      }
    })();

    await this.acquirePromise;
  }

  private scheduleKeeperRestore(delayMs: number) {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      this.ensureKeeperRunning().catch(() => {});
    }, delayMs);
  }

  /**
   * Called before QRScanner (html5-qrcode) opens so Android Camera2 never throws NotReadableError.
   */
  public pauseForExternalCamera() {
    this.externalPaused = true;
    this.clearRetryTimers();
    this.stopAllTracksInternal(false);
    this.notify();
  }

  /**
   * Called after QRScanner closes cleanly so the keeper flashlight turns right back ON if still wanted.
   */
  public resumeAfterExternalCamera() {
    this.externalPaused = false;
    this.ensureInit();
    if (this.torchWanted && isActivePatrolRoute(this.currentPath)) {
      this.scheduleKeeperRestore(300);
    }
    this.notify();
  }

  public pauseForBackground() {
    this.clearRetryTimers();
    this.stopAllTracksInternal(false);
    this.notify();
  }

  public syncRouteAndVisibility(pathname: string) {
    this.ensureInit();
    this.currentPath = pathname || '';
    const onPatrol = isActivePatrolRoute(this.currentPath);
    const isSummary = Boolean(pathname && pathname.startsWith('/security/patrol/summary'));
    const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';

    if (isSummary) {
      // Patrol finished -> turn off blitz cleanly so LED doesn't stay burning after patrol!
      if (this.torchWanted || this.stream) {
        this.torchWanted = false;
        writeSavedTorchPreference(false);
        this.clearRetryTimers();
        this.stopAllTracksInternal(false);
      }
      this.notify();
      return;
    }

    if (!onPatrol || !isVisible) {
      if (this.activeConsumerCount === 0) {
        this.clearRetryTimers();
        this.stopAllTracksInternal(false);
      }
      this.notify();
      return;
    }

    // Active patrol route & visible & torchWanted === true -> keep LED ON continuously!
    if (this.torchWanted && !this.externalPaused) {
      this.ensureKeeperRunning().catch(() => {});
    } else {
      this.notify();
    }
  }

  private stopAllTracksInternal(clearPref: boolean) {
    if (clearPref) {
      this.torchWanted = false;
      writeSavedTorchPreference(false);
    }
    this.torchActive = false;
    this.bindKeeperElement(null);
    if (this.stream) {
      const s = this.stream;
      this.stream = null;
      s.getTracks().forEach(t => {
        try {
          t.onended = null;
          t.stop();
        } catch {}
      });
    }
  }
}

export const patrolTorch = new PatrolTorchController();
