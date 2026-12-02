'use client';

import { useRef, useState, useCallback, useEffect } from 'react';
import imageCompression from 'browser-image-compression';
import { getCachedSettings } from '@/lib/settings-client';
import styles from './camera-capture.module.css';

interface CameraCaptureProps {
  onCapture: (file: File, preview: string) => void;
  onCancel?: () => void;
  watermarkText?: string;
  roomName?: string;
  officerName?: string;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to encode compressed blob'));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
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

export default function CameraCapture({ onCapture, onCancel, watermarkText, roomName, officerName }: CameraCaptureProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const capturedRef = useRef<string | null>(null);
  const isCapturingRef = useRef(false);
  const facingModeRef = useRef<'environment' | 'user'>('environment');
  const preferredTorchRef = useRef<boolean>(readSavedTorchPreference());
  const torchRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isStartingRef = useRef(false);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState('');
  const [captured, setCaptured] = useState<string | null>(null);
  const [isCapturing, setIsCapturing] = useState(false);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [isStarting, setIsStarting] = useState(true);
  const [hasTorch, setHasTorch] = useState(false);
  const [torchOn, setTorchOn] = useState<boolean>(() => readSavedTorchPreference());

  useEffect(() => {
    capturedRef.current = captured;
  }, [captured]);

  useEffect(() => {
    isCapturingRef.current = isCapturing;
  }, [isCapturing]);

  useEffect(() => {
    facingModeRef.current = facingMode;
  }, [facingMode]);

  const stopCameraTracks = useCallback(() => {
    if (torchRetryTimerRef.current) {
      clearTimeout(torchRetryTimerRef.current);
      torchRetryTimerRef.current = null;
    }
    try {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(t => {
          try {
            t.onended = null;
            t.stop();
          } catch {}
        });
        streamRef.current = null;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    } catch {}
    setStream(null);
  }, []);

  const startCamera = useCallback(async (facing: 'environment' | 'user', isRetry = false) => {
    if (!mountedRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (isStartingRef.current && !isRetry) return;

    isStartingRef.current = true;
    setIsStarting(true);
    setError('');
    stopCameraTracks();

    // Sync latest sticky torch preference from localStorage
    preferredTorchRef.current = readSavedTorchPreference();

    try {
      const mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: facing,
          width: { ideal: 1280 },
          height: { ideal: 960 },
        },
        audio: false,
      });

      // If user switched app or unmounted while awaiting camera permission/hardware
      if (!mountedRef.current || (typeof document !== 'undefined' && document.visibilityState === 'hidden') || capturedRef.current) {
        mediaStream.getTracks().forEach(t => {
          try { t.stop(); } catch {}
        });
        return;
      }

      streamRef.current = mediaStream;
      setStream(mediaStream);

      const track = mediaStream.getVideoTracks()[0];
      if (track) {
        track.onended = () => {
          // If OS/other app briefly revoked camera while still visible, auto-recover cleanly
          if (mountedRef.current && typeof document !== 'undefined' && document.visibilityState === 'visible' && !capturedRef.current && !isCapturingRef.current) {
            if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
            resumeTimerRef.current = setTimeout(() => {
              if (mountedRef.current && document.visibilityState === 'visible' && !capturedRef.current) {
                startCamera(facingModeRef.current, true);
              }
            }, 350);
          }
        };
      }

      let supportsTorch = false;
      try {
        if (track && typeof (track as any).getCapabilities === 'function') {
          const caps = (track as any).getCapabilities();
          supportsTorch = Boolean(caps?.torch);
        }
      } catch {
        supportsTorch = false;
      }
      setHasTorch(supportsTorch);

      if (videoRef.current) {
        videoRef.current.srcObject = mediaStream;
        await videoRef.current.play().catch(() => {});
      }

      // Sticky Blitz: If officer previously turned torch ON, auto-enable it as soon as camera starts!
      if (supportsTorch && facing === 'environment' && preferredTorchRef.current && track) {
        setTorchOn(true);
        try {
          await (track as any).applyConstraints({
            advanced: [{ torch: true }],
          });
        } catch {}

        // Second pass ~220ms after video frames begin flowing (ensures Android ISP applies torch reliably across Samsung/Oppo/Vivo/Xiaomi)
        torchRetryTimerRef.current = setTimeout(() => {
          if (
            mountedRef.current &&
            streamRef.current === mediaStream &&
            preferredTorchRef.current &&
            track.readyState === 'live'
          ) {
            try {
              (track as any).applyConstraints({ advanced: [{ torch: true }] }).catch(() => {});
            } catch {}
          }
        }, 220);
      } else {
        setTorchOn(false);
      }
    } catch (err: any) {
      stopCameraTracks();

      // When returning from WhatsApp / Camera / Phone call on Android, hardware camera service
      // may need ~300-450ms to release lock from the previous app. Retry once automatically!
      const errName = err?.name || '';
      if (
        !isRetry &&
        mountedRef.current &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        !capturedRef.current &&
        errName !== 'NotAllowedError' &&
        errName !== 'NotFoundError'
      ) {
        await new Promise(r => setTimeout(r, 450));
        if (mountedRef.current && document.visibilityState === 'visible' && !capturedRef.current) {
          return startCamera(facing, true);
        }
        return;
      }

      console.error('Camera error:', err);
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        setError('Izin kamera ditolak. Buka pengaturan browser untuk mengizinkan akses kamera.');
      } else if (err instanceof DOMException && err.name === 'NotFoundError') {
        setError('Kamera tidak ditemukan pada perangkat ini.');
      } else {
        setError('Gagal mengakses kamera. Gunakan tombol di bawah untuk mengambil foto.');
      }
    } finally {
      isStartingRef.current = false;
      if (mountedRef.current) {
        setIsStarting(false);
      }
    }
  }, [stopCameraTracks]);

  useEffect(() => {
    mountedRef.current = true;
    startCamera('environment');

    const releaseOnBackground = () => {
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
      stopCameraTracks();
    };

    const resumeOnForeground = () => {
      if (!mountedRef.current || capturedRef.current || isCapturingRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

      if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || capturedRef.current || isCapturingRef.current) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

        const currentStream = streamRef.current;
        const tracks = currentStream ? currentStream.getVideoTracks() : [];
        const hasLiveTrack =
          Boolean(currentStream?.active) &&
          tracks.length > 0 &&
          tracks.some(t => t.readyState === 'live' && t.enabled);

        if (!hasLiveTrack) {
          startCamera(facingModeRef.current);
        } else if (videoRef.current && videoRef.current.paused) {
          videoRef.current.play().catch(() => {
            startCamera(facingModeRef.current);
          });
        }
      }, 240);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        releaseOnBackground();
      } else if (document.visibilityState === 'visible') {
        resumeOnForeground();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', releaseOnBackground);
    window.addEventListener('pageshow', resumeOnForeground);
    window.addEventListener('focus', resumeOnForeground);

    return () => {
      mountedRef.current = false;
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', releaseOnBackground);
      window.removeEventListener('pageshow', resumeOnForeground);
      window.removeEventListener('focus', resumeOnForeground);
      stopCameraTracks();
    };
  }, [startCamera, stopCameraTracks]);

  const handleCancel = useCallback(() => {
    stopCameraTracks();
    if (onCancel) onCancel();
  }, [stopCameraTracks, onCancel]);

  const switchCamera = () => {
    const newFacing = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(newFacing);
    startCamera(newFacing);
  };

  const toggleTorch = async () => {
    const activeStream = streamRef.current || stream;
    if (!activeStream) return;
    try {
      const track = activeStream.getVideoTracks()[0];
      if (track) {
        const nextState = !torchOn;
        preferredTorchRef.current = nextState;
        writeSavedTorchPreference(nextState);
        setTorchOn(nextState);
        await (track as any).applyConstraints({
          advanced: [{ torch: nextState }],
        });
      }
    } catch (err) {
      console.warn('Torch toggle warning:', err);
    }
  };

  const addWatermark = (ctx: CanvasRenderingContext2D, width: number, height: number) => {
    const settings = getCachedSettings();
    const hospitalName = settings.hospital_name || 'RS Mata JEC ORBITA';
    const showTimestamp = settings.watermark_timestamp !== 'false';

    const now = new Date();
    const timestamp = now.toLocaleString('id-ID', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      timeZone: 'Asia/Makassar',
    });

    const baseDimension = Math.min(width, height);
    const scale = Math.max(1, baseDimension / 720);

    const barHeight = Math.round(Math.max(64, height * 0.075));
    const paddingX = Math.round(Math.max(16, width * 0.025));
    const titleFontSize = Math.round(Math.max(16, 16 * scale));
    const subFontSize = Math.round(Math.max(12, 12.5 * scale));
    const badgeFontSize = Math.round(Math.max(11, 11 * scale));

    ctx.fillStyle = 'rgba(15, 23, 42, 0.75)';
    ctx.fillRect(0, height - barHeight, width, barHeight);

    ctx.fillStyle = '#0ea5e9';
    ctx.fillRect(0, height - barHeight, width, Math.max(2, Math.round(2 * scale)));

    const maxLeftWidth = width * 0.55;
    const truncateText = (text: string, maxW: number, font: string): string => {
      ctx.font = font;
      if (ctx.measureText(text).width <= maxW) return text;
      let trimmed = text;
      while (trimmed.length > 3 && ctx.measureText(trimmed + '...').width > maxW) {
        trimmed = trimmed.slice(0, -1);
      }
      return trimmed + '...';
    };

    const rawLeftText = roomName || watermarkText || 'Pemeriksaan Ruangan';
    const leftTitleFont = `bold ${titleFontSize}px Inter, -apple-system, sans-serif`;
    const safeLeftText = truncateText(rawLeftText, maxLeftWidth, leftTitleFont);

    const rawBottomText = officerName ? `📷 ${officerName}` : hospitalName;
    const leftSubFont = `${subFontSize}px Inter, -apple-system, sans-serif`;
    const safeBottomText = truncateText(rawBottomText, maxLeftWidth, leftSubFont);

    const rightTopText = showTimestamp ? timestamp : '';
    const rightBottomText = hospitalName;

    const row1Y = height - barHeight + Math.round(barHeight * 0.38);
    const row2Y = height - barHeight + Math.round(barHeight * 0.74);

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    ctx.fillStyle = '#FFFFFF';
    ctx.font = leftTitleFont;
    ctx.fillText(safeLeftText, paddingX, row1Y);

    ctx.fillStyle = '#94a3b8';
    ctx.font = leftSubFont;
    ctx.fillText(safeBottomText, paddingX, row2Y);

    ctx.textAlign = 'right';
    if (showTimestamp) {
      ctx.fillStyle = '#38bdf8';
      ctx.font = `bold ${Math.round(subFontSize * 1.08)}px Inter, -apple-system, monospace`;
      ctx.fillText(rightTopText, width - paddingX, row1Y);
    }

    ctx.fillStyle = '#e2e8f0';
    ctx.font = `bold ${subFontSize}px Inter, -apple-system, sans-serif`;
    ctx.fillText(rightBottomText, width - paddingX, row2Y);
    ctx.textAlign = 'left';

    ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
    const badgeText = '🛡️ PATROL VERIFIED';
    ctx.font = `bold ${badgeFontSize}px Inter, sans-serif`;
    const badgeWidth = ctx.measureText(badgeText).width + Math.round(16 * scale);
    const badgeHeight = Math.round(24 * scale);
    ctx.fillRect(Math.round(12 * scale), Math.round(12 * scale), badgeWidth, badgeHeight);

    ctx.fillStyle = '#f8fafc';
    ctx.fillText(badgeText, Math.round(20 * scale), Math.round(12 * scale + badgeHeight / 2));
  };

  const renderWatermarkedAndCompress = async (
    source: CanvasImageSource,
    srcWidth: number,
    srcHeight: number
  ): Promise<{ file: File; preview: string }> => {
    const settings = getCachedSettings();
    const qualityNum = parseInt(settings.compression_quality || '78', 10);
    const quality = Math.max(0.4, Math.min(0.88, isNaN(qualityNum) ? 0.78 : qualityNum / 100));

    // Scale to max 1280px BEFORE drawing so 12MP native camera images compress in < 100ms without RAM spikes!
    const MAX_DIM = 1280;
    let targetW = srcWidth || 1280;
    let targetH = srcHeight || 960;
    if (targetW > MAX_DIM || targetH > MAX_DIM) {
      const ratio = Math.min(MAX_DIM / targetW, MAX_DIM / targetH);
      targetW = Math.round(targetW * ratio);
      targetH = Math.round(targetH * ratio);
    }

    const canvas = canvasRef.current!;
    canvas.width = targetW;
    canvas.height = targetH;

    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(source, 0, 0, targetW, targetH);
    addWatermark(ctx, targetW, targetH);

    let finalBlob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob(b => resolve(b), 'image/jpeg', quality);
      } catch {
        resolve(null);
      }
    });

    if (finalBlob && finalBlob.size > 420 * 1024) {
      try {
        const tempFile = new File([finalBlob], 'photo.jpg', { type: 'image/jpeg' });
        finalBlob = await imageCompression(tempFile, {
          maxSizeMB: 0.35,
          maxWidthOrHeight: 1280,
          useWebWorker: true,
        });
      } catch (compErr) {
        console.warn('Image compression warning:', compErr);
      }
    }

    let compressedPreview: string;
    if (finalBlob) {
      compressedPreview = await blobToDataUrl(finalBlob);
    } else {
      compressedPreview = canvas.toDataURL('image/jpeg', 0.75);
      const bin = atob(compressedPreview.split(',')[1]);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      finalBlob = new Blob([arr], { type: 'image/jpeg' });
    }

    const file = new File([finalBlob], `patrol-${Date.now()}.jpg`, { type: 'image/jpeg' });
    return { file, preview: compressedPreview };
  };

  const takePhoto = async () => {
    if (!videoRef.current || !canvasRef.current || isCapturing) return;
    const video = videoRef.current;
    if (!video.videoWidth || !video.videoHeight) return;

    setIsCapturing(true);
    try {
      const srcW = video.videoWidth;
      const srcH = video.videoHeight;
      const { file, preview } = await renderWatermarkedAndCompress(video, srcW, srcH);

      // Immediately release hardware camera tracks so phone stays cool and QR scanner never conflicts!
      stopCameraTracks();

      setCaptured(preview);
      onCapture(file, preview);
    } finally {
      setIsCapturing(false);
    }
  };

  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileFallback = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFile = e.target.files?.[0];
    if (!selectedFile) return;

    setIsCapturing(true);
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        try {
          if (!canvasRef.current) return;
          const { file, preview } = await renderWatermarkedAndCompress(img, img.width, img.height);
          stopCameraTracks();
          setCaptured(preview);
          onCapture(file, preview);
        } finally {
          setIsCapturing(false);
        }
      };
      img.onerror = () => setIsCapturing(false);
      img.src = reader.result as string;
    };
    reader.onerror = () => setIsCapturing(false);
    reader.readAsDataURL(selectedFile);
  };

  const retake = () => {
    setCaptured(null);
    startCamera(facingMode);
  };

  if (error) {
    return (
      <div className={styles.container}>
        <div className={styles.errorState}>
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" /><circle cx="12" cy="13" r="4" /><line x1="1" y1="1" x2="23" y2="23" /></svg>
          <p className={styles.errorText}>{error}</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%', maxWidth: '280px', margin: '0 auto' }}>
            <label className="btn btn-primary" style={{ cursor: 'pointer', textAlign: 'center' }}>
              📷 Buka Kamera HP
              <input
                type="file"
                accept="image/*"
                capture="environment"
                onChange={handleFileFallback}
                style={{ display: 'none' }}
              />
            </label>
            <button className="btn btn-outline" onClick={() => startCamera(facingMode)}>Coba Buka Kamera Web</button>
            {onCancel && <button className="btn btn-ghost" onClick={handleCancel}>Batal</button>}
          </div>
        </div>
        <canvas ref={canvasRef} className={styles.hiddenCanvas} />
      </div>
    );
  }

  return (
    <div className={styles.container}>
      {captured ? (
        <div className={styles.previewArea}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={captured} alt="Foto diambil" className={styles.preview} />
          <div className={styles.previewActions}>
            <button className="btn btn-outline" onClick={retake}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="1 4 1 10 7 10" /><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" /></svg>
              Ulangi
            </button>
            <span className={styles.checkMark}>✓ Foto diambil</span>
          </div>
        </div>
      ) : (
        <div className={styles.cameraArea}>
          {(isStarting || isCapturing) && (
            <div className={styles.loadingOverlay}>
              <div className={styles.spinner} />
              <span>{isCapturing ? 'Menyimpan foto...' : 'Membuka kamera...'}</span>
            </div>
          )}
          <video ref={videoRef} className={styles.video} playsInline muted autoPlay />
          <div className={styles.viewfinder}>
            <div className={styles.cornerTL} /><div className={styles.cornerTR} />
            <div className={styles.cornerBL} /><div className={styles.cornerBR} />
          </div>
          <div className={styles.controls}>
            {onCancel && (
              <button className={styles.ctrlBtn} onClick={handleCancel} title="Kembali">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              </button>
            )}
            <button className={styles.captureBtn} onClick={takePhoto} disabled={isCapturing || isStarting} aria-label="Ambil foto">
              <div className={styles.captureBtnInner} />
            </button>
            <div style={{ display: 'flex', gap: '8px' }}>
              {hasTorch && (
                <button
                  type="button"
                  className={styles.ctrlBtn}
                  onClick={toggleTorch}
                  title={torchOn ? 'Matikan Senter' : 'Nyalakan Senter'}
                  style={{
                    background: torchOn ? '#f59e0b' : 'rgba(0, 0, 0, 0.45)',
                    borderColor: torchOn ? '#f59e0b' : 'rgba(255, 255, 255, 0.2)',
                  }}
                >
                  <span style={{ fontSize: '18px' }}>🔦</span>
                </button>
              )}
              <button className={styles.ctrlBtn} onClick={switchCamera} title="Ganti Kamera Depan/Belakang">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="23 4 23 10 17 10" /><polyline points="1 20 1 14 7 14" /><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" /></svg>
              </button>
              {getCachedSettings().block_gallery !== 'true' && (
                <label className={styles.ctrlBtn} style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }} title="Ambil via Kamera HP Bawaan">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleFileFallback}
                    style={{ display: 'none' }}
                  />
                </label>
              )}
            </div>
          </div>
        </div>
      )}
      <canvas ref={canvasRef} className={styles.hiddenCanvas} />
    </div>
  );
}
