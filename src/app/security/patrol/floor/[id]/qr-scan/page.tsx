'use client';

import { use, useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import QRScanner from '@/components/QRScanner';
import { getFloorById, getRoomsByFloor, floors, isRoomChecked } from '@/lib/dummy-data';
import { getCachedSettings, fetchAndCacheSettings } from '@/lib/settings-client';
import WhatsAppFloorShareModal from '@/components/WhatsAppFloorShareModal';
import { validateAnyOfficialFloorQr, isOfficialQrValidForFloor, getFloorByQrToken } from '@/lib/qr-constants';
import { saveOfflineQrScan, getOfflineChecks, getCachedFloors, getCachedFloorsWithRooms, matchFloor } from '@/lib/db';
import { getResilientRoomsForFloor, ensureFreshPatrolCatalog } from '@/lib/offline-cache';
import { syncOfflineData } from '@/lib/sync';
import styles from './qrscan.module.css';

export default function QRScanPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id: paramId } = use(params);
  const router = useRouter();

  const [id, setId] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const match = window.location.pathname.match(/\/security\/patrol\/floor\/([^/?#]+)/);
      if (match && match[1] && match[1] !== 'undefined') return decodeURIComponent(match[1]);
    }
    return paramId;
  });

  useEffect(() => {
    if (paramId && paramId !== id) {
      setId(paramId);
    }
  }, [paramId]);

  const [session, setSession] = useState<any>(null);
  const [offlineChecks, setOfflineChecks] = useState<any[]>([]);
  const [dbFloor, setDbFloor] = useState<any>(null);
  const [cachedFloorsList, setCachedFloorsList] = useState<any[]>([]);
  const [cachedRooms, setCachedRooms] = useState<any[]>([]);

  const fallbackFloor = getFloorById(id) ||
    (() => {
      let activeSource = session;
      if (!activeSource && typeof window !== 'undefined') {
        try {
          const cached = localStorage.getItem('cached-active-session');
          if (cached) activeSource = JSON.parse(cached);
        } catch { }
      }
      const match = activeSource?.sessionFloors?.find((sf: any) =>
        sf.floorId === id ||
        sf.id === id ||
        String(sf.floorCodeSnapshot || '').toUpperCase() === String(id).toUpperCase() ||
        sf.floor?.id === id ||
        String(sf.floor?.code || '').toUpperCase() === String(id).toUpperCase()
      );
      return match ? (getFloorById(match.floorCodeSnapshot) || getFloorById(match.floorId) || getFloorById(match.floor?.code)) : undefined;
    })();

  const floor = dbFloor || fallbackFloor;

  const [scanState, setScanState] = useState<'scanning' | 'success' | 'error'>('scanning');
  const [errorMsg, setErrorMsg] = useState('Titik validasi tidak sesuai dengan lantai yang sedang diperiksa.');
  const [loading, setLoading] = useState(true);
  const [isOnline, setIsOnline] = useState(true);
  const [isOfflineScan, setIsOfflineScan] = useState(false);
  const [showManualInput, setShowManualInput] = useState(false);
  const [manualToken, setManualToken] = useState('');
  const [submittingManual, setSubmittingManual] = useState(false);
  const [syncedCount, setSyncedCount] = useState<number | null>(null);
  const [verifiedFloorInfo, setVerifiedFloorInfo] = useState<{ name: string; code: string } | null>(null);
  const [settings, setSettings] = useState(() => getCachedSettings());
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [showWaModal, setShowWaModal] = useState(false);

  useEffect(() => {
    setIsOnline(navigator.onLine);
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOfflineScan(true);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    const safetyTimer = setTimeout(() => {
      setLoading(false);
    }, 350);

    async function loadData() {
      try {
        // 1. Read cached user and cached session from localStorage immediately
        let currentUserId: string | null = null;
        const cachedUser = localStorage.getItem('cached-user');
        if (cachedUser) {
          try {
            const u = JSON.parse(cachedUser);
            currentUserId = u.id || null;
            setCurrentUser(u);
          } catch { }
        }

        const cached = localStorage.getItem('cached-active-session');
        if (cached) {
          try {
            const parsed = JSON.parse(cached);
            const todayMakassar = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(new Date());
            const sessDate = parsed.patrolDate ? (typeof parsed.patrolDate === 'string' ? parsed.patrolDate.split('T')[0] : '') : '';
            const startedTime = parsed.startedAt ? new Date(parsed.startedAt).getTime() : 0;
            const isStale = (sessDate && sessDate < todayMakassar && Date.now() - startedTime > 12 * 60 * 60 * 1000) || (startedTime > 0 && Date.now() - startedTime > 12 * 60 * 60 * 1000);

            if (isStale || (currentUserId && parsed.userId && parsed.userId !== currentUserId)) {
              if (isStale) {
                localStorage.removeItem('cached-active-session');
                localStorage.removeItem('lastPatrolState');
              }
            } else {
              setSession(parsed);
            }
          } catch { }
        }

        // 2. Read IndexedDB data
        try {
          const off = await getOfflineChecks();
          setOfflineChecks(off);
        } catch { }

        let targetFloorIdentifier: string = id;
        try {
          let cachedFloors = await getCachedFloorsWithRooms();
          if (!cachedFloors || cachedFloors.length === 0) {
            cachedFloors = await getCachedFloors();
          }
          if (Array.isArray(cachedFloors) && cachedFloors.length > 0) {
            setCachedFloorsList(cachedFloors);
          }
          const matchedFloor = cachedFloors.find((f: any) =>
            matchFloor ? matchFloor(f, id) : (
              String(f.id).toLowerCase() === String(id).toLowerCase() ||
              String(f.code || '').toLowerCase() === String(id).toLowerCase()
            )
          );
          if (matchedFloor) {
            setDbFloor(matchedFloor);
            targetFloorIdentifier = matchedFloor.code || matchedFloor.id;
          }
        } catch { }

        try {
          const rooms = await getResilientRoomsForFloor(targetFloorIdentifier);
          if (Array.isArray(rooms) && rooms.length > 0) {
            setCachedRooms(rooms);
          }
        } catch { }

        // 3. Render immediately (< 25ms)
        setLoading(false);

        fetchAndCacheSettings().then(s => setSettings(s)).catch(() => { });

        // 4. Background network update if online
        if (navigator.onLine) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 1200);

          Promise.all([
            fetch('/api/auth/me', { signal: controller.signal }).then(r => (r.ok ? r.json() : null)).catch(() => null),
            fetch('/api/patrol/sessions?personal=true', { signal: controller.signal }).then(r => (r.ok ? r.json() : null)).catch(() => null),
          ]).then(([meData, sessions]) => {
            clearTimeout(timer);
            if (Array.isArray(sessions)) {
              const myId = meData?.user?.id || currentUserId;
              const active = sessions.find((s: any) => s.status === 'in_progress' && (!myId || s.userId === myId)) || null;
              if (active) {
                setSession(active);
                try { localStorage.setItem('cached-active-session', JSON.stringify(active)); } catch { }
              }
            }
          }).catch(() => {
            clearTimeout(timer);
          });
        }
      } catch (err) {
        console.error('QR Scan load error:', err);
        setLoading(false);
      }
    }
    loadData();
    ensureFreshPatrolCatalog().catch(() => {});

    const handleCatalogUpdated = (ev: any) => {
      const updatedFloors = ev?.detail?.floors;
      if (!Array.isArray(updatedFloors) || updatedFloors.length === 0) return;
      setCachedFloorsList(updatedFloors);
      const matched = updatedFloors.find((f: any) =>
        matchFloor ? matchFloor(f, id) : (
          String(f.id).toLowerCase() === String(id).toLowerCase() ||
          String(f.code || '').toLowerCase() === String(id).toLowerCase()
        )
      );
      if (matched) {
        setDbFloor(matched);
        if (Array.isArray(matched.rooms)) {
          setCachedRooms(matched.rooms.filter((r: any) => r.isActive !== false));
        }
      }
    };

    window.addEventListener('patrol-catalog-updated', handleCatalogUpdated);

    return () => {
      clearTimeout(safetyTimer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('patrol-catalog-updated', handleCatalogUpdated);
    };
  }, [id]);

  const currentSession = session || { sessionFloors: [] };
  const sessionFloor = currentSession.sessionFloors?.find((sf: any) =>
    (floor && sf.floorCodeSnapshot === floor.code) || sf.id === id || sf.floorId === id
  );

  // Check if all rooms on this floor are checked before scanning QR
  const floorRooms = cachedRooms.length > 0 ? cachedRooms : (floor ? getRoomsByFloor(floor.id) : []);
  const uniqueChecked = new Set<string>();
  floorRooms.forEach(r => {
    if (isRoomChecked(r, sessionFloor?.patrolChecks, offlineChecks, currentSession?.id)) {
      uniqueChecked.add(r.code);
    }
  });
  if (Array.isArray(sessionFloor?.patrolChecks)) {
    sessionFloor.patrolChecks.forEach((c: any) => {
      const cCode = c.roomCodeSnapshot;
      if (cCode) uniqueChecked.add(cCode);
    });
  }
  const isAllRoomsChecked =
    sessionFloor?.status === 'completed' ||
    (floorRooms.length > 0 && (
      uniqueChecked.size >= floorRooms.length ||
      Boolean(sessionFloor?.patrolChecks && sessionFloor.patrolChecks.length >= floorRooms.length)
    ));

  // Calculate next floor based on user route direction
  const empIdForRoute = currentUser?.employeeId || 'guest';
  const savedReversed = typeof window !== 'undefined'
    ? (localStorage.getItem(`patrol-reversed-${empIdForRoute}`) ?? localStorage.getItem('patrol-reversed'))
    : null;
  const isReversed = savedReversed === 'true';
  const availableFloors = (cachedFloorsList.length > 0 ? cachedFloorsList : floors).filter(Boolean);
  const getSortVal = (fl: any) => {
    if (!fl) return 999;
    if (typeof fl.sortOrder === 'number' && !isNaN(fl.sortOrder)) return fl.sortOrder;
    const c = String(fl.code || '').toUpperCase();
    if (c.includes('SB') || c.includes('SEMI')) return 0;
    const m = c.match(/\d+/);
    return m ? parseInt(m[0], 10) : 999;
  };
  const sortedFloors = [...availableFloors].sort((a, b) => isReversed ? getSortVal(b) - getSortVal(a) : getSortVal(a) - getSortVal(b));
  const currentIdx = sortedFloors.findIndex(f => f && (f.id === floor?.id || (floor?.code && f.code === floor?.code)));

  const isOtherFloorDone = (fl: any): boolean => {
    if (!fl) return true;
    const flCode = String(fl.code || '').toUpperCase().trim();
    const sf = currentSession.sessionFloors?.find((s: any) =>
      s.floorId === fl.id ||
      String(s.floorCodeSnapshot || s.floor?.code || '').toUpperCase().trim() === flCode
    );
    if (!sf) return false;
    if (sf.status === 'completed') return true;
    const flRooms = (Array.isArray(fl.rooms) && fl.rooms.length > 0)
      ? fl.rooms.filter((r: any) => r.isActive !== false)
      : getRoomsByFloor(fl.id || flCode);
    if (flRooms.length > 0) {
      const doneCodes = new Set<string>();
      if (Array.isArray(sf.patrolChecks)) {
        sf.patrolChecks.forEach((c: any) => {
          if (c.roomCodeSnapshot) doneCodes.add(String(c.roomCodeSnapshot).toUpperCase());
          else if (c.roomId) doneCodes.add(String(c.roomId));
        });
      }
      offlineChecks.forEach((c: any) => {
        if (c.sessionId && currentSession?.id && c.sessionId !== currentSession.id) return;
        const cFloor = String(c.floorCode || '').toUpperCase().trim();
        if (cFloor === flCode || c.floorId === fl.id || c.sessionFloorId === sf.id) {
          if (c.roomCode) doneCodes.add(String(c.roomCode).toUpperCase());
          else if (c.roomId) doneCodes.add(String(c.roomId));
        }
      });
      if (doneCodes.size >= flRooms.length) return true;
    }
    return false;
  };

  const nextFloor = (() => {
    if (currentIdx === -1) return null;
    const afterCandidate = sortedFloors.slice(currentIdx + 1).find(fl => !isOtherFloorDone(fl));
    if (afterCandidate) return afterCandidate;
    for (let i = currentIdx - 1; i >= 0; i--) {
      if (!isOtherFloorDone(sortedFloors[i])) {
        return sortedFloors[i];
      }
    }
    return null;
  })();

  if (loading) {
    return (
      <div className="page-content" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60dvh' }}>
        <p className="text-sm text-muted">Memuat data scanner...</p>
      </div>
    );
  }

  // Note: Petugas bebas melakukan scan barcode kehadiran kapan saja (awal/tengah/akhir pemeriksaan)
  const handleSkipScan = () => {
    // Current floor's rooms are already 100% checked. Mark it completed locally and proceed to next floor!
    try {
      const cached = localStorage.getItem('cached-active-session');
      if (cached) {
        const sess = JSON.parse(cached);
        if (Array.isArray(sess.sessionFloors)) {
          const targetCode = floor ? floor.code : id;
          const sf = sess.sessionFloors.find((f: any) =>
            f.floorCodeSnapshot === targetCode || f.id === sessionFloor?.id || f.floorId === id || f.floor?.code === targetCode
          );
          if (sf) {
            sf.status = 'completed';
            sf.completedAt = new Date().toISOString();
            localStorage.setItem('cached-active-session', JSON.stringify(sess));
          }
        }
      }
    } catch { }

    const targetUrl = nextFloor ? `/security/patrol/floor/${nextFloor.id}` : '/security/patrol/summary';
    window.location.href = targetUrl;
  };

  const handleScanSuccess = async (scannedText: string) => {
    const rawTrimmed = scannedText.trim();
    let tokenValue = rawTrimmed;
    try {
      const parsed = JSON.parse(rawTrimmed);
      if (parsed.token) tokenValue = String(parsed.token).trim();
    } catch { }

    const targetFloorCode = floor ? floor.code : id;
    const anyOfficial = validateAnyOfficialFloorQr(tokenValue);
    const isFloorMatch = isOfficialQrValidForFloor(targetFloorCode, tokenValue);
    const matchedOfficial = anyOfficial || (isFloorMatch ? getFloorByQrToken(tokenValue) : undefined);

    // If QR does not match ANY official sticker in RS Mata JEC ORBITA
    if (!matchedOfficial && !isFloorMatch) {
      setScanState('error');
      setErrorMsg('QR Code tidak valid sebagai stiker fisik resmi RS Mata JEC ORBITA.');
      return;
    }

    // In per_floor mode, the scanned QR must match this specific floor!
    const qrScanMode = settings.qr_scan_mode || 'session';
    if (qrScanMode === 'per_floor' && !isFloorMatch) {
      setScanState('error');
      setErrorMsg(`Mode verifikasi tiap lantai aktif. Anda harus scan stiker barcode ${floor?.name || targetFloorCode} (QR yang di-scan milik ${matchedOfficial?.floorName || 'lantai lain'}).`);
      return;
    }

    const verifiedFloorCode = matchedOfficial ? matchedOfficial.floorCode : targetFloorCode;
    const verifiedFloorName = matchedOfficial ? matchedOfficial.floorName : (floor?.name || `Lantai ${targetFloorCode}`);
    setVerifiedFloorInfo({ name: verifiedFloorName, code: verifiedFloorCode });

    const currentFloorCode = floor ? floor.code : id;
    const sfId = sessionFloor?.id || (floor ? `sf-${floor.code.toLowerCase()}` : id);

    // 1. Immediately save scan record to IndexedDB
    try {
      await saveOfflineQrScan({
        id: `qr-scan-${Date.now()}-${verifiedFloorCode}`,
        sessionFloorId: sfId,
        floorCode: verifiedFloorCode,
        qrToken: tokenValue,
        scannedAt: new Date().toISOString(),
      });
    } catch (dbErr) {
      console.warn('Save offline QR scan notice:', dbErr);
    }

    // 2. Mark floor completed & QR validated in cached active session in localStorage
    try {
      const cached = localStorage.getItem('cached-active-session');
      if (cached) {
        const sess = JSON.parse(cached);
        if (Array.isArray(sess.sessionFloors)) {
          // Mark current floor completed only if all rooms checked
          const curSf = sess.sessionFloors.find((f: any) =>
            f.floorCodeSnapshot === currentFloorCode || f.id === sfId || f.floorId === id || f.floor?.code === currentFloorCode
          );
          if (curSf) {
            if (isAllRoomsChecked) {
              curSf.status = 'completed';
              curSf.completedAt = new Date().toISOString();
            } else if (curSf.status !== 'completed') {
              curSf.status = 'in_progress';
            }
          }

          // Mark verified floor with QR validated
          const verifiedSf = sess.sessionFloors.find((f: any) =>
            f.floorCodeSnapshot === verifiedFloorCode || f.floor?.code === verifiedFloorCode
          );
          if (verifiedSf) {
            verifiedSf.qrValidated = true;
            verifiedSf.qrScannedAt = new Date().toISOString();
            verifiedSf.qrTokenUsed = tokenValue;
            if (isAllRoomsChecked) {
              verifiedSf.status = 'completed';
              verifiedSf.completedAt = verifiedSf.completedAt || new Date().toISOString();
            }
          } else if (curSf) {
            curSf.qrValidated = true;
            curSf.qrScannedAt = new Date().toISOString();
            curSf.qrTokenUsed = tokenValue;
          }

          localStorage.setItem('cached-active-session', JSON.stringify(sess));
        }
      }
    } catch { }

    try { localStorage.removeItem('lastPatrolState'); } catch { }

    // 3. Immediately show success screen
    setIsOfflineScan(!navigator.onLine);
    setScanState('success');

    // 4. Background non-blocking sync: attempt server validation & memory wipe
    (async () => {
      try {
        const syncRes = await syncOfflineData();
        if (syncRes.qrScansSynced > 0 || syncRes.checksSynced > 0) {
          setIsOfflineScan(false);
        }
      } catch (syncErr) {
        console.warn('Background sync notice (offline mode active):', syncErr);
      }
    })();

    // 5. Transition: if rooms still need checking, return to floor; otherwise proceed to next floor or summary
    setTimeout(() => {
      const targetUrl = !isAllRoomsChecked
        ? `/security/patrol/floor/${floor?.id || id}`
        : (nextFloor ? `/security/patrol/floor/${nextFloor.id}` : '/security/patrol/summary');
      window.location.href = targetUrl;
    }, 2400);
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualToken.trim()) return;
    setSubmittingManual(true);
    await handleScanSuccess(manualToken.trim());
    setSubmittingManual(false);
  };

  if (scanState === 'success') {
    return (
      <div className="page-content" style={{ paddingBottom: '96px' }}>
        <div className={styles.resultScreen}>
          <div className={`${styles.resultIcon} ${styles.resultSuccess}`}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>
          <h2 className={styles.resultTitle}>Verifikasi Berhasil!</h2>
          <p className={styles.resultText} style={{ fontWeight: 800, color: 'var(--color-success-700)', fontSize: '15px', marginBottom: '4px' }}>
            📍 Terverifikasi di {verifiedFloorInfo?.name || floor?.name}
          </p>
          <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)', maxWidth: '340px', margin: '0 auto 12px', lineHeight: 1.4 }}>
            {settings.qr_scan_mode === 'per_floor'
              ? `Pemeriksaan dan barcode ${verifiedFloorInfo?.name || floor?.name} berhasil diverifikasi. Lanjutkan ke lantai berikutnya.`
              : `Pemeriksaan ${floor?.name} selesai. Kehadiran fisik sesi ini telah sah tervalidasi dan Anda tidak perlu lagi melakukan scan barcode di lantai lainnya.`}
          </p>
          <div className={styles.resultMeta} style={{ display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'center' }}>
            {isOfflineScan ? (
              <>
                <span className="badge badge-warning badge-lg">⚡ QR Tervalidasi Fisik (Mode Offline)</span>
                <span style={{ fontSize: '12px', color: 'var(--color-warning-700)', fontWeight: '600', textAlign: 'center', maxWidth: '320px' }}>
                  Data tersimpan di HP • Otomatis diunggah ke server & memori dibersihkan saat ada sinyal
                </span>
              </>
            ) : (
              <>
                <span className="badge badge-success badge-lg">✓ Kehadiran Fisik Tervalidasi</span>
                <span style={{ fontSize: '12px', color: 'var(--color-success-700)', fontWeight: '600', textAlign: 'center', maxWidth: '320px' }}>
                  ☁️ Sesi patroli ini telah memenuhi SOP kehadiran fisik RS Mata JEC ORBITA.
                </span>
              </>
            )}
          </div>

          <div style={{ marginTop: '24px', display: 'flex', flexDirection: 'column', gap: '10px', width: '100%', maxWidth: '300px', margin: '24px auto 0' }}>
            <button
              type="button"
              onClick={() => setShowWaModal(true)}
              style={{
                width: '100%',
                padding: '11px 16px',
                backgroundColor: '#25D366',
                color: '#ffffff',
                border: 'none',
                borderRadius: '10px',
                fontSize: '13.5px',
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                cursor: 'pointer',
                boxShadow: '0 4px 12px rgba(37, 211, 102, 0.3)',
                marginBottom: '2px',
              }}
              id="btn-qr-share-wa"
            >
              <span>📲</span>
              <span>Bagikan Laporan ke WhatsApp</span>
            </button>
            {!isAllRoomsChecked ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => {
                    window.location.href = `/security/patrol/floor/${floor?.id || id}`;
                  }}
                  style={{ fontWeight: 700 }}
                >
                  ← Lanjut Periksa Ruangan di {floor?.name}
                </button>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={() => {
                    window.location.href = '/security/patrol';
                  }}
                >
                  Lihat Rute Patroli
                </button>
              </>
            ) : nextFloor ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => {
                    window.location.href = `/security/patrol/floor/${nextFloor.id}`;
                  }}
                  style={{ fontWeight: 700 }}
                >
                  Lanjut ke {nextFloor.name} →
                </button>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={() => {
                    window.location.href = '/security/patrol';
                  }}
                >
                  Lihat Rute Patroli
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                onClick={() => {
                  window.location.href = '/security/patrol/summary';
                }}
                style={{ fontWeight: 700 }}
              >
                Lihat Ringkasan Patroli 🎉
              </button>
            )}
          </div>
        </div>

        {/* WhatsApp Floor Report & Collage Share Modal */}
        {floor && (
          <WhatsAppFloorShareModal
            isOpen={showWaModal}
            onClose={() => setShowWaModal(false)}
            floor={floor}
            rooms={cachedRooms.length > 0 ? cachedRooms : (floor ? getRoomsByFloor(floor.id) : [])}
            checks={[
              ...(sessionFloor?.patrolChecks || []),
              ...offlineChecks.filter((c: any) =>
                c.sessionFloorId === sessionFloor?.id ||
                c.floorId === floor?.id ||
                c.floorCode === floor?.code
              ),
            ]}
            officerName={currentUser?.name}
          />
        )}
      </div>
    );
  }

  if (scanState === 'error') {
    return (
      <div className="page-content">
        <div className={styles.resultScreen}>
          <div className={`${styles.resultIcon} ${styles.resultError}`}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </div>
          <h2 className={styles.resultTitle}>Validasi Gagal</h2>
          <p className={styles.resultText}>{errorMsg}</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%', maxWidth: '280px', margin: '16px auto 0 auto' }}>
            <button className="btn btn-primary btn-lg" onClick={() => setScanState('scanning')}>
              Scan Ulang
            </button>
            <button className="btn btn-ghost" onClick={() => setShowManualInput(true)}>
              Ketik Kode Darurat
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page-content">
      <div className={styles.header}>
        <button
          className="btn btn-ghost btn-icon"
          onClick={() => {
            window.location.href = `/security/patrol/floor/${floor?.id || id}`;
          }}
          aria-label="Kembali"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
        <div>
          <h1 className={styles.title}>Scan QR Lantai</h1>
          <p className={styles.subtitle}>{floor?.name}</p>
        </div>
      </div>

      <div className={styles.scanArea}>
        <div className={styles.scannerWrapper}>
          <QRScanner
            onScan={handleScanSuccess}
            floorName={floor?.name}
            hideHeader={true}
          />
        </div>
      </div>

      {/* Skip button for 1-barcode-per-session SOP (only shown if qrScanMode !== 'per_floor') */}
      {settings.qr_scan_mode !== 'per_floor' ? (
        <div style={{ marginTop: '14px', textAlign: 'center' }}>
          <button
            type="button"
            className="btn btn-outline"
            onClick={handleSkipScan}
            style={{
              fontSize: '12px',
              fontWeight: 700,
              padding: '8px 16px',
              borderRadius: '10px',
              color: 'var(--color-primary-700)',
              borderColor: 'var(--color-primary-300)',
              background: 'var(--color-primary-50)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <span>⏩ Lewati & Scan di Lantai Lain Nanti</span>
          </button>
          <p style={{ fontSize: '11px', color: 'var(--text-muted)', margin: '4px 0 0 0' }}>
            *Cukup 1x scan barcode di lantai manapun per sesi patroli
          </p>
        </div>
      ) : (
        <div style={{ marginTop: '14px', textAlign: 'center' }}>
          <span className="badge badge-primary" style={{ fontSize: '11px', padding: '6px 12px' }}>
            🔒 Mode Tiap Lantai: Wajib scan barcode di {floor?.name}
          </span>
        </div>
      )}

      {/* Manual Input Fallback (for damaged/unreadable printed stickers or dark areas) */}
      <div style={{ marginTop: '12px', textAlign: 'center' }}>
        {!showManualInput ? (
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => setShowManualInput(true)}
            style={{
              fontSize: '11.5px',
              padding: '6px 14px',
              borderRadius: '8px',
              color: 'var(--text-secondary)',
              borderColor: 'var(--border-light, #e2e8f0)',
              background: '#fff',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontWeight: 600,
            }}
          >
            <span>⌨️ Stiker QR gelap/rusak? Ketik kode manual</span>
          </button>
        ) : (
          <form onSubmit={handleManualSubmit} className="card" style={{ padding: '12px', textAlign: 'left', maxWidth: '320px', margin: '0 auto' }}>
            <label className="form-label" style={{ fontSize: '11px', marginBottom: '4px' }}>Kode Token QR Lantai (di bawah stiker)</label>
            <div style={{ display: 'flex', gap: '6px' }}>
              <input
                className="form-input"
                placeholder="Contoh: ORB-L1-QR-..."
                value={manualToken}
                onChange={e => setManualToken(e.target.value)}
                style={{ fontSize: '12px', padding: '6px 8px' }}
                autoFocus
              />
              <button className="btn btn-primary btn-sm" type="submit" disabled={!manualToken.trim() || submittingManual}>
                {submittingManual ? '...' : 'Cek'}
              </button>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm mt-1"
              onClick={() => setShowManualInput(false)}
              style={{ padding: 0, fontSize: '11px', color: 'var(--text-muted)' }}
            >
              Tutup Form Manual
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
