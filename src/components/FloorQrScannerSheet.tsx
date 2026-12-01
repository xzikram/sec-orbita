'use client';

import { useState, useEffect } from 'react';
import QRScanner from '@/components/QRScanner';
import { validateAnyOfficialFloorQr, isOfficialQrValidForFloor, getFloorByQrToken } from '@/lib/qr-constants';
import { saveOfflineQrScan } from '@/lib/db';
import { syncOfflineData } from '@/lib/sync';
import { getRoomsByFloor } from '@/lib/dummy-data';
import WhatsAppFloorShareModal from '@/components/WhatsAppFloorShareModal';
import styles from '@/app/security/patrol/floor/[id]/qr-scan/qrscan.module.css';

interface FloorQrScannerSheetProps {
  floor: any;
  session: any;
  sessionFloor?: any;
  settings?: any;
  isAllRoomsChecked: boolean;
  isEntirePatrolCompletedAfterScan?: boolean;
  nextFloor?: any;
  rooms?: any[];
  checks?: any[];
  onClose: () => void;
  onScanSuccess: (verifiedFloorInfo: { name: string; code: string; sessionCompleted?: boolean }) => void;
}

export default function FloorQrScannerSheet({
  floor,
  session,
  sessionFloor,
  settings = {},
  isAllRoomsChecked,
  isEntirePatrolCompletedAfterScan = false,
  nextFloor,
  rooms = [],
  checks = [],
  onClose,
  onScanSuccess,
}: FloorQrScannerSheetProps) {
  const [scanState, setScanState] = useState<'scanning' | 'success' | 'error'>('scanning');
  const [errorMsg, setErrorMsg] = useState('Stiker barcode tidak sesuai.');
  const [isOfflineScan, setIsOfflineScan] = useState(false);
  const [serverConfirmedComplete, setServerConfirmedComplete] = useState(false);
  const [verifiedFloorInfo, setVerifiedFloorInfo] = useState<{ name: string; code: string } | null>(null);
  const [showManualInput, setShowManualInput] = useState(false);
  const [manualToken, setManualToken] = useState('');
  const [submittingManual, setSubmittingManual] = useState(false);
  const [showWaModal, setShowWaModal] = useState(false);

  useEffect(() => {
    window.history.pushState({ modal: 'qr-scanner' }, '');
    const handlePopState = () => {
      onClose();
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [onClose]);

  const handleScanSuccessInternal = async (scannedText: string) => {
    const rawTrimmed = scannedText.trim();
    let tokenValue = rawTrimmed;
    try {
      const parsed = JSON.parse(rawTrimmed);
      if (parsed.token) tokenValue = String(parsed.token).trim();
    } catch {}

    const targetFloorCode = floor ? floor.code : '';
    const anyOfficial = validateAnyOfficialFloorQr(tokenValue);
    const isFloorMatch = isOfficialQrValidForFloor(targetFloorCode, tokenValue);
    const matchedOfficial = anyOfficial || (isFloorMatch ? getFloorByQrToken(tokenValue) : undefined);

    if (!matchedOfficial && !isFloorMatch) {
      setScanState('error');
      setErrorMsg('QR Code tidak valid sebagai stiker fisik resmi RS Mata JEC ORBITA.');
      return;
    }

    const qrScanMode = settings.qr_scan_mode || 'per_floor';
    if (qrScanMode === 'per_floor' && !isFloorMatch) {
      setScanState('error');
      setErrorMsg(`Mode verifikasi tiap lantai aktif. Silakan scan stiker barcode ${floor?.name || targetFloorCode} (QR yang di-scan milik ${matchedOfficial?.floorName || 'lantai lain'}).`);
      return;
    }

    const verifiedCode = matchedOfficial ? matchedOfficial.floorCode : targetFloorCode;
    const verifiedName = matchedOfficial ? matchedOfficial.floorName : (floor?.name || `Lantai ${targetFloorCode}`);
    setVerifiedFloorInfo({ name: verifiedName, code: verifiedCode });

    const sfId = sessionFloor?.id || (floor ? `sf-${String(floor.code).toLowerCase()}` : 'sf-active');
    let syncedDirectOnline = false;
    let sessionDoneServer = false;

    // 1. Fast direct online validation if online (supports QR at START, MIDDLE, or END!)
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        const res = await fetch('/api/patrol/qr-validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionFloorId: sfId,
            floorCode: verifiedCode,
            qrToken: tokenValue,
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.ok) {
          const data = await res.json().catch(() => null);
          syncedDirectOnline = true;
          if (data?.sessionCompleted) {
            sessionDoneServer = true;
            setServerConfirmedComplete(true);
          }
        }
      } catch {
        syncedDirectOnline = false;
      }
    }

    // 2. If offline or direct request timed out, save to IndexedDB for background sync
    if (!syncedDirectOnline) {
      try {
        await saveOfflineQrScan({
          id: `qr-scan-${Date.now()}-${verifiedCode}`,
          sessionFloorId: sfId,
          floorCode: verifiedCode,
          qrToken: tokenValue,
          scannedAt: new Date().toISOString(),
        });
      } catch (dbErr) {
        console.warn('Save offline QR scan notice:', dbErr);
      }
    }

    // 3. Update cached active session in localStorage accurately (QR anytime: start, middle, or end)
    try {
      const cached = localStorage.getItem('cached-active-session');
      if (cached) {
        const sess = JSON.parse(cached);
        if (Array.isArray(sess.sessionFloors)) {
          const nowIso = new Date().toISOString();
          const curSf = sess.sessionFloors.find((f: any) =>
            f.floorCodeSnapshot === targetFloorCode || f.id === sfId || f.floorId === floor?.id || f.floor?.code === targetFloorCode
          );
          if (curSf) {
            curSf.qrValidated = true;
            curSf.qrScannedAt = nowIso;
            curSf.qrTokenUsed = tokenValue;
            if (isAllRoomsChecked) {
              curSf.status = 'completed';
              curSf.completedAt = curSf.completedAt || nowIso;
            } else if (curSf.status !== 'completed') {
              curSf.status = 'in_progress';
            }
          }

          const verifiedSf = sess.sessionFloors.find((f: any) =>
            f.floorCodeSnapshot === verifiedCode || f.floor?.code === verifiedCode
          );
          if (verifiedSf && verifiedSf !== curSf) {
            verifiedSf.qrValidated = true;
            verifiedSf.qrScannedAt = nowIso;
            verifiedSf.qrTokenUsed = tokenValue;
            if (isAllRoomsChecked && verifiedCode.toUpperCase() === String(targetFloorCode).toUpperCase()) {
              verifiedSf.status = 'completed';
              verifiedSf.completedAt = verifiedSf.completedAt || nowIso;
            }
          }

          if (sessionDoneServer) {
            sess.status = 'completed';
            sess.completedAt = sess.completedAt || nowIso;
          }

          localStorage.setItem('cached-active-session', JSON.stringify(sess));
        }
      }
    } catch {}

    try { localStorage.removeItem('lastPatrolState'); } catch {}

    setIsOfflineScan(!syncedDirectOnline);
    setScanState('success');

    if (!syncedDirectOnline && typeof navigator !== 'undefined' && navigator.onLine) {
      syncOfflineData()
        .then((syncRes) => {
          if (syncRes.qrScansSynced > 0) setIsOfflineScan(false);
          if (syncRes.sessionCompleted) setServerConfirmedComplete(true);
        })
        .catch(() => {});
    }

    onScanSuccess({ name: verifiedName, code: verifiedCode, sessionCompleted: sessionDoneServer });
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualToken.trim()) return;
    setSubmittingManual(true);
    await handleScanSuccessInternal(manualToken.trim());
    setSubmittingManual(false);
  };

  const canGoToSummary = isAllRoomsChecked && (isEntirePatrolCompletedAfterScan || serverConfirmedComplete);

  if (scanState === 'success') {
    return (
      <div className="page-content" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: '24px 16px' }}>
        <div className={styles.resultScreen} style={{ width: '100%', maxWidth: '420px', margin: '0 auto', textAlign: 'center' }}>
          <div className={`${styles.resultIcon} ${styles.resultSuccess}`} style={{ margin: '0 auto 16px' }}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>
          <h2 className={styles.resultTitle} style={{ fontSize: '22px', fontWeight: 800, marginBottom: '6px' }}>Barcode Terverifikasi!</h2>
          <p className={styles.resultText} style={{ fontWeight: 800, color: 'var(--color-success-600)', fontSize: '15px', marginBottom: '4px' }}>
            📍 {verifiedFloorInfo?.name || floor?.name}
          </p>
          <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)', maxWidth: '340px', margin: '0 auto 12px', lineHeight: 1.45 }}>
            {isAllRoomsChecked
              ? `Barcode dan seluruh ruangan di ${verifiedFloorInfo?.name || floor?.name} telah lengkap diperiksa.`
              : `Barcode lantai telah tersimpan! Silakan lanjut periksa ruangan di ${verifiedFloorInfo?.name || floor?.name} — lantai otomatis selesai saat ruangan terakhir difoto.`}
          </p>

          <div className={styles.resultMeta} style={{ display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'center', marginBottom: '20px' }}>
            {isOfflineScan ? (
              <span className="badge badge-warning badge-lg">⚡ QR Tersimpan Lokal (Auto-Sync)</span>
            ) : (
              <span className="badge badge-success badge-lg">✓ Tersinkron ke Server</span>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%' }}>
            <button
              type="button"
              onClick={() => setShowWaModal(true)}
              style={{
                width: '100%',
                padding: '12px 16px',
                backgroundColor: '#25D366',
                color: '#ffffff',
                border: 'none',
                borderRadius: '12px',
                fontSize: '13.5px',
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                cursor: 'pointer',
                boxShadow: '0 4px 12px rgba(37, 211, 102, 0.3)',
              }}
            >
              <span>📲</span>
              <span>Bagikan Laporan ke WhatsApp</span>
            </button>

            {!isAllRoomsChecked ? (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                style={{ width: '100%', borderRadius: '12px', fontWeight: 700 }}
                onClick={onClose}
              >
                ← Lanjut Periksa Ruangan di {floor?.name}
              </button>
            ) : nextFloor ? (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                style={{ width: '100%', borderRadius: '12px', fontWeight: 700 }}
                onClick={() => {
                  window.location.href = `/security/patrol/floor/${nextFloor.id}`;
                }}
              >
                Lanjut ke {nextFloor.name} →
              </button>
            ) : canGoToSummary ? (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                style={{ width: '100%', borderRadius: '12px', fontWeight: 700 }}
                onClick={() => {
                  window.location.href = '/security/patrol/summary';
                }}
              >
                🎉 Lihat Ringkasan Patroli →
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                style={{ width: '100%', borderRadius: '12px', fontWeight: 700 }}
                onClick={() => {
                  window.location.href = '/security/patrol';
                }}
              >
                ← Kembali ke Daftar Lantai Patroli
              </button>
            )}

            <button
              type="button"
              className="btn btn-outline btn-md"
              style={{ width: '100%', borderRadius: '12px', fontWeight: 600 }}
              onClick={onClose}
            >
              Tutup & Kembali ke Lantai
            </button>
          </div>
        </div>

        {showWaModal && (
          <WhatsAppFloorShareModal
            isOpen={showWaModal}
            onClose={() => setShowWaModal(false)}
            floor={floor}
            rooms={rooms && rooms.length > 0 ? rooms : (floor ? getRoomsByFloor(floor.id) : [])}
            checks={checks && checks.length > 0 ? checks : (sessionFloor?.patrolChecks || [])}
            officerName={session?.user?.name || ''}
          />
        )}
      </div>
    );
  }

  if (scanState === 'error') {
    return (
      <div className="page-content" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', padding: '24px 16px' }}>
        <div className={styles.resultScreen} style={{ width: '100%', maxWidth: '420px', margin: '0 auto', textAlign: 'center' }}>
          <div className={`${styles.resultIcon} ${styles.resultError}`} style={{ margin: '0 auto 16px' }}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <circle cx="12" cy="12" r="10" />
              <line x1="15" y1="9" x2="9" y2="15" />
              <line x1="9" y1="9" x2="15" y2="15" />
            </svg>
          </div>
          <h2 className={styles.resultTitle} style={{ fontSize: '20px', fontWeight: 800, marginBottom: '6px' }}>Validasi Gagal</h2>
          <p className={styles.resultText} style={{ fontSize: '13.5px', color: 'var(--text-secondary)', marginBottom: '20px', lineHeight: 1.5 }}>
            {errorMsg}
          </p>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%' }}>
            <button
              type="button"
              className="btn btn-primary btn-lg"
              style={{ width: '100%', borderRadius: '12px', fontWeight: 700 }}
              onClick={() => {
                setScanState('scanning');
                setErrorMsg('');
              }}
            >
              Coba Scan Ulang
            </button>

            <button
              type="button"
              className="btn btn-outline btn-md"
              style={{ width: '100%', borderRadius: '12px', fontWeight: 600 }}
              onClick={onClose}
            >
              Batal & Kembali
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page-content" style={{ paddingBottom: '32px' }}>
      <div className={styles.header} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
            aria-label="Kembali"
            style={{ width: '38px', height: '38px', borderRadius: '12px', border: '1.5px solid var(--border-color)', background: 'var(--bg-card)', color: 'var(--text-primary)' }}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <div>
            <h1 style={{ fontSize: '18px', fontWeight: 800, margin: 0, color: 'var(--text-primary)' }}>
              Scan Barcode Lantai
            </h1>
            <p style={{ fontSize: '12px', color: 'var(--text-secondary)', margin: 0 }}>
              {floor?.name || 'Verifikasi Fisik Kehadiran'}
            </p>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onClose}
          style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-secondary)' }}
        >
          ✕ Batal
        </button>
      </div>

      <div style={{ maxWidth: '480px', margin: '0 auto' }}>
        <QRScanner
          onScan={handleScanSuccessInternal}
          onError={(err) => {
            console.warn('QR Scanner notice:', err);
          }}
          onCancel={onClose}
          floorName={floor?.name}
          hideHeader={true}
        />

        <div style={{ marginTop: '16px', textAlign: 'center' }}>
          {!showManualInput ? (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => setShowManualInput(true)}
              style={{ color: 'var(--text-secondary)', fontSize: '12px', textDecoration: 'underline' }}
            >
              Stiker rusak / buram? Masukkan kode token manual
            </button>
          ) : (
            <form onSubmit={handleManualSubmit} style={{ background: 'var(--bg-card)', padding: '12px', borderRadius: '12px', border: '1px solid var(--border-color)', marginTop: '10px' }}>
              <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '6px', color: 'var(--text-primary)' }}>
                Input Kode Barcode Fisik:
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="text"
                  placeholder="Contoh: QR-SB-2024 atau token"
                  value={manualToken}
                  onChange={(e) => setManualToken(e.target.value)}
                  style={{ flex: 1, padding: '8px 12px', fontSize: '13px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)' }}
                  autoFocus
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={submittingManual || !manualToken.trim()}
                  style={{ fontWeight: 700 }}
                >
                  {submittingManual ? '...' : 'Verifikasi'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
