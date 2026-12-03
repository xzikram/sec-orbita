'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import styles from './qr-scanner.module.css';

interface QRScannerProps {
  onScan: (data: string) => void;
  onError?: (error: string) => void;
  onCancel?: () => void;
  floorName?: string;
  hideHeader?: boolean;
}

// Synthesize instant audio beep on success (works 100% offline without assets)
function playSuccessBeep() {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.12);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
  } catch {}
}

const TORCH_STORAGE_KEY = 'patrol-camera-torch';

function readSavedTorchPreference(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return localStorage.getItem(TORCH_STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

function writeSavedTorchPreference(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(TORCH_STORAGE_KEY, enabled ? 'on' : 'off');
  } catch {}
}

export default function QRScanner({ onScan, onError, onCancel, floorName, hideHeader = false }: QRScannerProps) {
  const scannerRef = useRef<HTMLDivElement>(null);
  const html5QrRef = useRef<any>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<'loading' | 'scanning' | 'success' | 'error'>('loading');
  const camerasRef = useRef<any[]>([]);
  const activeCamIndexRef = useRef(0);
  const preferredTorchRef = useRef<boolean>(readSavedTorchPreference());
  const torchRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [status, setStatus] = useState<'loading' | 'scanning' | 'success' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState('');
  const [cameras, setCameras] = useState<any[]>([]);
  const [activeCamIndex, setActiveCamIndex] = useState(0);
  const [hasTorch, setHasTorch] = useState(false);
  const [torchOn, setTorchOn] = useState<boolean>(() => readSavedTorchPreference());

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    camerasRef.current = cameras;
  }, [cameras]);

  useEffect(() => {
    activeCamIndexRef.current = activeCamIndex;
  }, [activeCamIndex]);

  const stopScannerCleanly = useCallback(async () => {
    if (torchRetryTimerRef.current) {
      clearTimeout(torchRetryTimerRef.current);
      torchRetryTimerRef.current = null;
    }

    // 1. Detach html5-qrcode's internal video.onabort listener FIRST so stopping/unmounting never throws
    //    "RenderedCameraImpl video surface onabort() called"!
    let lingeringVideo: HTMLVideoElement | null = null;
    try {
      if (scannerRef.current) {
        lingeringVideo = scannerRef.current.querySelector('video');
        if (lingeringVideo) {
          lingeringVideo.onabort = null;
          lingeringVideo.onerror = null;
        }
      }
    } catch {}

    // 2. Stop html5-qrcode instance cleanly before releasing any leftover media tracks
    if (html5QrRef.current) {
      const inst = html5QrRef.current;
      html5QrRef.current = null;
      try {
        if (inst.isScanning) {
          await inst.stop();
        }
      } catch {}
      try {
        inst.clear();
      } catch {}
    }

    // 3. Ensure any remaining hardware camera tracks are released
    try {
      const vEl = lingeringVideo || scannerRef.current?.querySelector('video') || null;
      if (vEl && vEl.srcObject) {
        vEl.onabort = null;
        const media = vEl.srcObject as MediaStream;
        media.getTracks().forEach(t => {
          try { t.stop(); } catch {}
        });
        vEl.srcObject = null;
      }
    } catch {}
  }, []);

  const startScanner = useCallback(async (selectedCameraId?: string, isRetry = false) => {
    if (!mountedRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (statusRef.current === 'success') return;
    if (isBusyRef.current && !isRetry) return;

    isBusyRef.current = true;
    setStatus('loading');
    setErrorMsg('');

    try {
      if (!scannerRef.current) return;

      await stopScannerCleanly();

      if (!mountedRef.current || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) {
        return;
      }

      // Generate unique element ID
      const elementId = 'qr-box-' + Date.now();
      scannerRef.current.id = elementId;

      const qrInstance = new Html5Qrcode(elementId, { 
        verbose: false,
        experimentalFeatures: {
          useBarCodeDetectorIfSupported: true
        }
      });
      html5QrRef.current = qrInstance;

      // Determine camera configuration
      let cameraConfig: any = selectedCameraId;
      if (!cameraConfig) {
        try {
          const devices = await Html5Qrcode.getCameras();
          if (devices && devices.length > 0) {
            setCameras(devices);
            // Search for primary rear camera label
            const rearCam = devices.find(d => 
              /back|rear|belakang/i.test(d.label) && !/wide|tele|macro|depth/i.test(d.label)
            ) || devices.find(d => /back|rear|belakang/i.test(d.label));

            if (rearCam) {
              cameraConfig = rearCam.id;
            } else {
              cameraConfig = { facingMode: 'environment' };
            }
          } else {
            cameraConfig = { facingMode: 'environment' };
          }
        } catch {
          cameraConfig = { facingMode: 'environment' };
        }
      }

      // Start scanner with standard rear camera configuration
      await qrInstance.start(
        cameraConfig,
        {
          fps: 15,
          qrbox: (viewfinderWidth, viewfinderHeight) => {
            const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
            const edgeSize = Math.max(160, Math.floor(minEdge * 0.8));
            return { width: edgeSize, height: edgeSize };
          },
          aspectRatio: 1.0,
        },
        (decodedText) => {
          statusRef.current = 'success';
          setStatus('success');
          playSuccessBeep();
          if (navigator.vibrate) navigator.vibrate([100, 50, 100]);
          try {
            const vEl = scannerRef.current?.querySelector('video');
            if (vEl) {
              vEl.onabort = null;
              vEl.onerror = null;
            }
            qrInstance.stop().catch(() => {});
          } catch (e) {}
          setTimeout(() => onScan(decodedText), 500);
        },
        () => {
          // Normal frame scan tick
        }
      );

      if (!mountedRef.current || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) {
        await stopScannerCleanly();
        return;
      }

      // Ensure video element plays and is not paused/black, and auto-enable sticky blitz if supported!
      preferredTorchRef.current = readSavedTorchPreference();
      if (scannerRef.current) {
        const videoEl = scannerRef.current.querySelector('video');
        if (videoEl) {
          // Neutralize html5-qrcode's noisy video.onabort rejection handler during normal scanner teardown
          videoEl.onabort = null;
          videoEl.setAttribute('playsinline', 'true');
          videoEl.setAttribute('webkit-playsinline', 'true');
          videoEl.setAttribute('autoplay', 'true');
          videoEl.setAttribute('muted', 'true');
          await videoEl.play().catch(() => {});

          const media = (videoEl.srcObject as MediaStream | null) || null;
          const track = media?.getVideoTracks?.()?.[0];
          let supportsTorch = false;
          try {
            const caps = (track as any)?.getCapabilities?.();
            supportsTorch = Boolean(caps?.torch);
          } catch {}
          setHasTorch(supportsTorch);

          if (supportsTorch && preferredTorchRef.current && track) {
            setTorchOn(true);
            try {
              await (track as any).applyConstraints({ advanced: [{ torch: true }] });
            } catch {}
            torchRetryTimerRef.current = setTimeout(() => {
              if (mountedRef.current && preferredTorchRef.current && track.readyState === 'live') {
                try {
                  (track as any).applyConstraints({ advanced: [{ torch: true }] }).catch(() => {});
                } catch {}
              }
            }, 240);
          } else {
            setTorchOn(false);
          }
        }
      }

      setStatus('scanning');
    } catch (err: any) {
      await stopScannerCleanly();
      const msg = err instanceof Error ? err.message : String(err || 'Kamera tidak dapat dibuka');
      const isPermDenied = msg.includes('NotAllowed') || msg.includes('Permission');
      const isNotFound = msg.includes('NotFound') || msg.includes('DevicesNotFoundError');

      // Auto-retry once if returning from WhatsApp/another app while Android CameraService releases hardware
      if (
        !isRetry &&
        !isPermDenied &&
        !isNotFound &&
        mountedRef.current &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        (statusRef.current as string) !== 'success'
      ) {
        await new Promise(r => setTimeout(r, 480));
        if (mountedRef.current && document.visibilityState === 'visible' && (statusRef.current as string) !== 'success') {
          return startScanner(selectedCameraId, true);
        }
        return;
      }

      console.error('QR Scanner start error:', err);
      if (!mountedRef.current) return;
      setStatus('error');
      if (isPermDenied) {
        setErrorMsg('Izin kamera ditolak browser. Buka Pengaturan Situs browser dan berikan izin Kamera.');
      } else if (isNotFound) {
        setErrorMsg('Kamera tidak ditemukan pada perangkat ini.');
      } else {
        setErrorMsg('Kamera video tidak terbuka. Silakan gunakan tombol "Foto Stiker QR" di bawah.');
      }
      onError?.(msg);
    } finally {
      isBusyRef.current = false;
    }
  }, [onScan, onError, stopScannerCleanly]);

  useEffect(() => {
    mountedRef.current = true;
    startScanner();

    const pauseOnBackground = () => {
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
      stopScannerCleanly();
    };

    const resumeOnForeground = () => {
      if (!mountedRef.current || statusRef.current === 'success') return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

      if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || statusRef.current === 'success' || isBusyRef.current) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

        const videoEl = scannerRef.current?.querySelector('video') || null;
        const media = (videoEl?.srcObject as MediaStream | null) || null;
        const tracks = media ? media.getVideoTracks() : [];
        const hasLiveTrack =
          Boolean(html5QrRef.current?.isScanning) &&
          Boolean(media?.active) &&
          tracks.length > 0 &&
          tracks.some(t => t.readyState === 'live' && t.enabled);

        if (!hasLiveTrack) {
          const camList = camerasRef.current;
          const idx = activeCamIndexRef.current;
          const camId = camList.length > 0 && camList[idx]?.id ? camList[idx].id : undefined;
          startScanner(camId);
        } else if (videoEl && videoEl.paused) {
          videoEl.play().catch(() => {
            startScanner();
          });
        }
      }, 260);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        pauseOnBackground();
      } else if (document.visibilityState === 'visible') {
        resumeOnForeground();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', pauseOnBackground);
    window.addEventListener('pageshow', resumeOnForeground);
    window.addEventListener('focus', resumeOnForeground);

    return () => {
      mountedRef.current = false;
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', pauseOnBackground);
      window.removeEventListener('pageshow', resumeOnForeground);
      window.removeEventListener('focus', resumeOnForeground);
      stopScannerCleanly();
    };
  }, [startScanner, stopScannerCleanly]);

  const handleSwitchCamera = () => {
    if (cameras.length > 1) {
      const nextIndex = (activeCamIndex + 1) % cameras.length;
      setActiveCamIndex(nextIndex);
      startScanner(cameras[nextIndex].id);
    } else {
      startScanner();
    }
  };

  const handleToggleTorch = async () => {
    const videoEl = scannerRef.current?.querySelector('video') || null;
    const media = (videoEl?.srcObject as MediaStream | null) || null;
    const track = media?.getVideoTracks?.()?.[0];
    if (!track) return;
    try {
      const nextState = !torchOn;
      preferredTorchRef.current = nextState;
      writeSavedTorchPreference(nextState);
      setTorchOn(nextState);
      await (track as any).applyConstraints({
        advanced: [{ torch: nextState }],
      });
    } catch (err) {
      console.warn('QR torch toggle warning:', err);
    }
  };

  const handleFileScan = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setStatus('loading');
    try {
      const tempId = 'temp-scan-file-' + Date.now();
      const div = document.createElement('div');
      div.id = tempId;
      div.style.display = 'none';
      document.body.appendChild(div);

      const fileScanner = new Html5Qrcode(tempId, { verbose: false });
      const decodedText = await fileScanner.scanFile(file, true);
      fileScanner.clear();
      document.body.removeChild(div);

      setStatus('success');
      if (navigator.vibrate) navigator.vibrate(200);
      setTimeout(() => onScan(decodedText), 500);
    } catch (err) {
      setStatus('error');
      setErrorMsg('Stiker QR tidak terdeteksi pada foto. Pastikan stiker berada di pencahayaan yang cukup.');
    }
  };

  return (
    <div className={styles.container}>
      {/* Optional Header (Hidden if caller provides its own header) */}
      {!hideHeader && (
        <div className={styles.header}>
          {onCancel && (
            <button type="button" className={styles.backBtn} onClick={onCancel}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="15 18 9 12 15 6" /></svg>
            </button>
          )}
          <div>
            <h3 className={styles.title}>Scan QR Lantai</h3>
            {floorName && <p className={styles.sub}>{floorName}</p>}
          </div>
        </div>
      )}

      {/* Scanner Viewport Box */}
      <div className={styles.scannerWrap}>
        {status === 'loading' && (
          <div className={styles.loadingState}>
            <div className={styles.spinner} />
            <span style={{ fontSize: '12px' }}>Membuka sensor kamera...</span>
          </div>
        )}

        {status === 'success' && (
          <div className={styles.successState}>
            <div className={styles.successCircle}>
              <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12" /></svg>
            </div>
            <h3 className={styles.successTitle}>QR Terverifikasi!</h3>
            <p className={styles.successSub}>{floorName || 'Lantai Selesai'}</p>
          </div>
        )}

        {status === 'error' && (
          <div className={styles.errorState}>
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="2"><circle cx="12" cy="12" r="10" /><line x1="15" y1="9" x2="9" y2="15" /><line x1="9" y1="9" x2="15" y2="15" /></svg>
            <p>{errorMsg}</p>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => startScanner()}>
              🔄 Coba Buka Ulang Kamera
            </button>
          </div>
        )}

        <div 
          ref={scannerRef} 
          className={styles.scannerEl} 
          style={{ opacity: status === 'scanning' ? 1 : 0.01 }} 
        />

        {status === 'scanning' && (
          <div className={styles.scanOverlay}>
            <div className={styles.viewfinderCorners} />
            <div className={styles.scanLine} />
          </div>
        )}
      </div>

      {/* Camera Controls & Photo Fallback */}
      <div className={styles.scannerControls}>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          style={{ display: 'none' }}
          onChange={handleFileScan}
        />
        <button
          type="button"
          className={styles.controlBtn}
          onClick={() => fileInputRef.current?.click()}
        >
          📷 Foto Stiker QR
        </button>
        {hasTorch && (
          <button
            type="button"
            className={styles.controlBtn}
            onClick={handleToggleTorch}
            style={
              torchOn
                ? { background: '#f59e0b', color: '#ffffff', borderColor: '#d97706', fontWeight: 700 }
                : undefined
            }
          >
            🔦 {torchOn ? 'Blitz ON' : 'Blitz OFF'}
          </button>
        )}
        {cameras.length > 1 && (
          <button
            type="button"
            className={styles.controlBtn}
            onClick={handleSwitchCamera}
          >
            🔄 Ganti Lensa
          </button>
        )}
      </div>

      {/* Instructions */}
      <div className={styles.instructions}>
        <p>Arahkan kamera ke stiker QR fisik lantai atau ketuk Foto Stiker QR.</p>
      </div>
    </div>
  );
}
