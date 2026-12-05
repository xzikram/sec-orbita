'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import {
  floors,
  patrolSchedules,
  getRoomsByFloor,
  getFloorById,
  isRoomChecked,
  rooms,
  dbRoomCodeMap,
} from '@/lib/dummy-data';
import styles from './patrol.module.css';
import { getCachedSettings, fetchAndCacheSettings } from '@/lib/settings-client';
import {
  getCachedFloors,
  getCachedRoomsByFloor,
  getOfflineChecks,
  getOfflineQrScans,
} from '@/lib/db';
import {
  ensureFreshPatrolCatalog,
  resolveCurrentSchedule,
} from '@/lib/offline-cache';
import { syncOfflineData } from '@/lib/sync';
import { markAppTabBooted, clearAllPatrolDrafts, resolveCurrentOfficerDraftKey } from '@/lib/patrol-draft';
import WhatsAppFloorShareModal from '@/components/WhatsAppFloorShareModal';

// Canonical physical floor progression for RS Mata JEC ORBITA
const CANONICAL_FLOOR_ORDER: Record<string, number> = {
  'SB': 0,
  'L1': 1,
  '1': 1,
  'P2': 2,
  '2': 2,
  'P3': 3,
  '3': 3,
  'P4': 4,
  '4': 4,
  'L5': 5,
  '5': 5,
  'L6': 6,
  '6': 6,
  'L7': 7,
  '7': 7,
  'L8': 8,
  '8': 8,
  'L9': 9,
  '9': 9,
  'L10': 10,
  '10': 10,
  'L11': 11,
  '11': 11,
};

function getFloorSortOrder(floorObj: any): number {
  if (!floorObj) return 999;
  // 1. Strictly prioritize database sortOrder set by Admin in Web Admin
  if (typeof floorObj.sortOrder === 'number' && !isNaN(floorObj.sortOrder)) {
    return floorObj.sortOrder;
  }
  // 2. Fallbacks only if database sortOrder is undefined or null
  const code = String(floorObj.code || floorObj.floorCodeSnapshot || '').toUpperCase().trim();
  if (CANONICAL_FLOOR_ORDER[code] !== undefined) {
    return CANONICAL_FLOOR_ORDER[code];
  }
  const name = String(floorObj.name || floorObj.floorNameSnapshot || '').toUpperCase().trim();
  if (name.includes('BASEMENT') || name.includes('SEMI')) return 0;
  const match = code.match(/\d+/) || name.match(/\d+/);
  if (match) return parseInt(match[0], 10);
  return 999;
}

export default function PatrolPage() {
  const [isReversed, setIsReversed] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [session, setSession] = useState<any>(null);
  const [offlineChecks, setOfflineChecks] = useState<any[]>([]);
  const [offlineQrs, setOfflineQrs] = useState<any[]>([]);
  const [offlineQrCount, setOfflineQrCount] = useState(0);
  const [settings, setSettings] = useState(() => getCachedSettings());
  const [catalogFloors, setCatalogFloors] = useState<any[]>([]);
  const [catalogRoomsMap, setCatalogRoomsMap] = useState<Record<string, any[]>>({});
  const [loading, setLoading] = useState(true);
  const [showEarlyFinishModal, setShowEarlyFinishModal] = useState(false);
  const [showEarlyQrWarning, setShowEarlyQrWarning] = useState(false);
  const [earlyReason, setEarlyReason] = useState('Panggilan Darurat / Insiden IGD');
  const [earlyNotes, setEarlyNotes] = useState('');
  const [submittingEarly, setSubmittingEarly] = useState(false);
  const [isStartingDirectly, setIsStartingDirectly] = useState(false);
  const [completingPatrol, setCompletingPatrol] = useState(false);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [selectedShareFloor, setSelectedShareFloor] = useState<any>(null);
  const [showWaModal, setShowWaModal] = useState(false);

  useEffect(() => {
    setMounted(true);
    markAppTabBooted();
    // 1. Instantly read user's saved route direction preference
    try {
      const saved = localStorage.getItem('patrol-reversed');
      if (saved === 'true') {
        setIsReversed(true);
      }
    } catch {}

    async function loadData() {
      try {
        let currentUserId: string | null = null;
        const cachedUser = localStorage.getItem('cached-user');
        if (cachedUser) {
          try {
            const u = JSON.parse(cachedUser);
            currentUserId = u.id || null;
            setCurrentUser(u);
            const empId = u.employeeId || 'guest';
            const saved = localStorage.getItem(`patrol-reversed-${empId}`) || localStorage.getItem('patrol-reversed');
            if (saved === 'true') {
              setIsReversed(true);
            }
          } catch {}
        }

        const cachedSess = localStorage.getItem('cached-active-session');
        if (cachedSess) {
          try {
            const parsed = JSON.parse(cachedSess);
            const todayMakassar = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(new Date());
            const sessDate = parsed.patrolDate ? (typeof parsed.patrolDate === 'string' ? parsed.patrolDate.split('T')[0] : '') : '';
            const startedTime = parsed.startedAt ? new Date(parsed.startedAt).getTime() : 0;
            const isStale = (sessDate && sessDate < todayMakassar && Date.now() - startedTime > 12 * 60 * 60 * 1000) || (startedTime > 0 && Date.now() - startedTime > 12 * 60 * 60 * 1000);

            if (isStale || (currentUserId && parsed.userId && parsed.userId !== currentUserId) || parsed.status !== 'in_progress') {
              if (isStale || parsed.status !== 'in_progress') {
                localStorage.removeItem('cached-active-session');
                localStorage.removeItem('lastPatrolState');
              }
            } else {
              setSession(parsed);
            }
          } catch {}
        }

        // 2. Get offline checks and QR scans from IndexedDB
        try {
          const [offline, offlineQrsList, cFloors] = await Promise.all([
            getOfflineChecks().catch(() => []),
            getOfflineQrScans().catch(() => []),
            getCachedFloors().catch(() => []),
          ]);
          setOfflineChecks(offline);
          setOfflineQrs(offlineQrsList || []);
          setOfflineQrCount(offlineQrsList ? offlineQrsList.length : 0);

          if (Array.isArray(cFloors) && cFloors.length > 0) {
            setCatalogFloors(cFloors);
            const rMap: Record<string, any[]> = {};
            await Promise.all(
              cFloors.map(async (cf: any) => {
                const r = await getCachedRoomsByFloor(cf.code || cf.id).catch(() => []);
                if (r && r.length > 0) {
                  rMap[cf.id] = r;
                  rMap[cf.code.toUpperCase()] = r;
                }
              })
            );
            setCatalogRoomsMap(rMap);
          }
        } catch (e) {
          console.error('IndexedDB load error:', e);
        }

        // 3. Render immediately (< 25ms)
        setLoading(false);

        // 4. Background network update if online
        if (navigator.onLine) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 4000);

          Promise.all([
            fetch('/api/auth/me', { signal: controller.signal }).then(r => r.ok ? r.json() : null).catch(() => null),
            fetch('/api/patrol/sessions?personal=true', { signal: controller.signal }).then(r => r.ok ? r.json() : null).catch(() => null),
          ]).then(([meData, sessions]) => {
            clearTimeout(timer);
            if (meData?.user) {
              const empId = meData.user.employeeId || 'guest';
              const saved = localStorage.getItem(`patrol-reversed-${empId}`) || localStorage.getItem('patrol-reversed');
              if (saved === 'true') {
                setIsReversed(true);
              }
              setCurrentUser(meData.user);
              try { localStorage.setItem('cached-user', JSON.stringify(meData.user)); } catch {}
            }
            if (Array.isArray(sessions)) {
              const myId = meData?.user?.id || currentUserId;
              const active = sessions.find((s: any) => s.status === 'in_progress' && (!myId || s.userId === myId)) || null;
              if (active) {
                setSession(active);
                try { localStorage.setItem('cached-active-session', JSON.stringify(active)); } catch {}
              } else {
                // Shield local session: Do NOT delete if it is an offline session or still within 12h in-progress shift
                try {
                  const rawCurrent = localStorage.getItem('cached-active-session');
                  let preserveLocal = false;
                  if (rawCurrent) {
                    const parsedCurrent = JSON.parse(rawCurrent);
                    const startedTime = parsedCurrent.startedAt ? new Date(parsedCurrent.startedAt).getTime() : 0;
                    const isRecent = startedTime > 0 && (Date.now() - startedTime < 12 * 60 * 60 * 1000);
                    const isOfflineSess = String(parsedCurrent.id || '').startsWith('offline-') || parsedCurrent.id === 'session-active';
                    if (parsedCurrent.status === 'in_progress' && (isOfflineSess || isRecent)) {
                      preserveLocal = true;
                    }
                  }
                  if (!preserveLocal) {
                    setSession(null);
                    localStorage.removeItem('cached-active-session');
                  }
                } catch {}
              }
            }
          }).catch(() => {
            clearTimeout(timer);
          });
        }
      } catch (err) {
        console.error('Patrol load error:', err);
        setLoading(false);
      }
    }
    loadData();

    // Pre-cache patrol package and auto-heal stale catalog in background
    ensureFreshPatrolCatalog().catch(() => {});

    // Fetch operational system settings in background
    fetchAndCacheSettings().then(setSettings).catch(() => {});

    // Background auto-sync if online & pre-warm offline patrol shells
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      syncOfflineData().catch(() => {});

      setTimeout(() => {
        try {
          const warmUrls = [
            '/security/patrol/summary',
            '/security/patrol/floor/f-sb/qr-scan',
            '/security/patrol/floor/f-sb',
            '/security/patrol/room/rm-sb-01',
          ];
          warmUrls.forEach(u => fetch(u, { credentials: 'include' }).catch(() => {}));
        } catch {}
      }, 500);
    }

    const handleSyncDone = () => {
      (async () => {
        const [off, offQrs] = await Promise.all([
          getOfflineChecks().catch(() => []),
          getOfflineQrScans().catch(() => []),
        ]);
        setOfflineChecks(off);
        setOfflineQrs(offQrs);
        setOfflineQrCount(offQrs.length);
        try {
          const cachedRaw = localStorage.getItem('cached-active-session');
          if (cachedRaw) setSession(JSON.parse(cachedRaw));
        } catch {}
      })();
    };

    const handleCatalogUpdated = (ev: any) => {
      const updatedFloors = ev?.detail?.floors;
      if (Array.isArray(updatedFloors) && updatedFloors.length > 0) {
        setCatalogFloors(updatedFloors);
        const rMap: Record<string, any[]> = {};
        updatedFloors.forEach((cf: any) => {
          const activeRooms = Array.isArray(cf.rooms) ? cf.rooms.filter((r: any) => r.isActive !== false) : [];
          if (activeRooms.length > 0) {
            rMap[cf.id] = activeRooms;
            if (cf.code) rMap[String(cf.code).toUpperCase()] = activeRooms;
          }
        });
        setCatalogRoomsMap(rMap);
      }
    };

    const handleSettingsUpdated = (ev: any) => {
      if (ev?.detail) setSettings(ev.detail);
    };

    window.addEventListener('offline-sync-complete', handleSyncDone);
    window.addEventListener('patrol-catalog-updated', handleCatalogUpdated);
    window.addEventListener('patrol-settings-updated', handleSettingsUpdated);
    return () => {
      window.removeEventListener('offline-sync-complete', handleSyncDone);
      window.removeEventListener('patrol-catalog-updated', handleCatalogUpdated);
      window.removeEventListener('patrol-settings-updated', handleSettingsUpdated);
    };
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined' && 'caches' in window && navigator.onLine && catalogFloors.length > 0) {
      catalogFloors.forEach((f: any) => {
        fetch(`/security/patrol/floor/${f.id}`, { credentials: 'include' }).catch(() => {});
        fetch(`/security/patrol/floor/${f.id}/qr-scan`, { credentials: 'include' }).catch(() => {});
      });
    }
  }, [catalogFloors]);

  const handleSetReversed = (reversed: boolean) => {
    setIsReversed(reversed);
    try {
      localStorage.setItem('patrol-reversed', String(reversed));
      fetch('/api/auth/me')
        .then(res => res.json())
        .then(data => {
          const empId = data.user?.employeeId || 'guest';
          localStorage.setItem(`patrol-reversed-${empId}`, String(reversed));
        })
        .catch(() => {});
    } catch {}
  };

  const handleEarlyFinish = async (e?: React.FormEvent, forceBypass?: boolean) => {
    if (e) e.preventDefault();
    if (!currentSession?.id) return;

    const hasChecks = checkedRooms > 0;
    const hasQr = currentSession.sessionFloors?.some((sf: any) => sf.qrValidated) || offlineQrCount > 0;
    const isEmergency = earlyReason.includes('Darurat Ekstrem') || earlyReason.includes('Kode Merah');

    // Option B: If rooms checked > 0 and no barcode scan yet, require scan unless extreme emergency
    if (hasChecks && !hasQr && !isEmergency && !forceBypass) {
      setShowEarlyQrWarning(true);
      return;
    }

    setSubmittingEarly(true);
    try {
      // 1. Fast attempt with 1500ms timeout if online
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);

        await fetch('/api/patrol/sessions/early-finish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: currentSession.id,
            reason: earlyReason,
            notes: earlyNotes,
          }),
          signal: controller.signal,
        }).catch(() => null);
        clearTimeout(timer);
      }
    } catch {}

    // 2. Offline-First Resilience: Mark local session incomplete with notes & reason
    try {
      const cached = localStorage.getItem('cached-active-session');
      if (cached) {
        const sess = JSON.parse(cached);
        sess.status = 'incomplete';
        sess.earlyReason = earlyReason;
        sess.earlyNotes = earlyNotes;
        sess.completedAt = new Date().toISOString();
        localStorage.setItem('cached-active-session', JSON.stringify(sess));
      }
      localStorage.removeItem('lastPatrolState');
    } catch {}

    // 3. Trigger background sync if online
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      syncOfflineData().catch(() => {});
    }

    // 4. Navigate immediately to summary page without hanging or alert blocker
    window.location.href = '/security/patrol/summary';
  };

  const handleEmergencyBypass = () => {
    setEarlyReason('🚨 Panggilan Darurat Ekstrem / Kode Merah');
    setShowEarlyQrWarning(false);
    handleEarlyFinish(undefined, true);
  };

  const handleStartOrResumeDirectly = async () => {
    setIsStartingDirectly(true);
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        const res = await fetch('/api/patrol/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        if (res.ok) {
          const newSess = await res.json();
          setSession(newSess);
          try {
            localStorage.setItem('cached-active-session', JSON.stringify(newSess));
          } catch {}
          return;
        }
      }

      // Offline fallback: Create resilient offline session locally
      let currentUserId: string | undefined = undefined;
      try {
        const cu = localStorage.getItem('cached-user');
        if (cu) currentUserId = JSON.parse(cu).id;
      } catch {}

      const cachedFloors = await getCachedFloors().catch(() => []);
      const fallbackFloors = cachedFloors.length > 0 ? cachedFloors : floors;
      const sched = resolveCurrentSchedule() || {
        id: 'default-sched',
        name: 'Ronda Patroli',
        patrolNumber: 1,
        startTime: '07:00',
        endTime: '10:00',
      };
      const offlineSession = {
        id: `offline-sess-${Date.now()}`,
        userId: currentUserId,
        patrolNumber: sched.patrolNumber || 1,
        status: 'in_progress',
        startedAt: new Date().toISOString(),
        schedule: sched,
        sessionFloors: fallbackFloors.map((f: any) => ({
          id: `sf-${f.code.toLowerCase()}`,
          floorId: f.id,
          floorNameSnapshot: f.name,
          floorCodeSnapshot: f.code,
          status: 'pending',
          qrValidated: false,
          patrolChecks: [],
        })),
      };
      localStorage.setItem('cached-active-session', JSON.stringify(offlineSession));
      setSession(offlineSession);
    } catch {
      try {
        const cachedFloors = await getCachedFloors().catch(() => []);
        const fallbackFloors = cachedFloors.length > 0 ? cachedFloors : floors;
        const sched = resolveCurrentSchedule() || {
          id: 'default-sched',
          name: 'Ronda Patroli',
          patrolNumber: 1,
          startTime: '07:00',
          endTime: '10:00',
        };
        const offlineSession = {
          id: `offline-sess-${Date.now()}`,
          patrolNumber: sched.patrolNumber || 1,
          status: 'in_progress',
          startedAt: new Date().toISOString(),
          schedule: sched,
          sessionFloors: fallbackFloors.map((f: any) => ({
            id: `sf-${f.code.toLowerCase()}`,
            floorId: f.id,
            floorNameSnapshot: f.name,
            floorCodeSnapshot: f.code,
            status: 'pending',
            qrValidated: false,
            patrolChecks: [],
          })),
        };
        localStorage.setItem('cached-active-session', JSON.stringify(offlineSession));
        setSession(offlineSession);
      } catch {}
    } finally {
      setIsStartingDirectly(false);
    }
  };

  const handleCompletePatrol = async () => {
    const sId = session?.id;
    if (!sId) {
      window.location.href = '/security/patrol/summary';
      return;
    }
    setCompletingPatrol(true);
    try {
      if (navigator.onLine) {
        await fetch('/api/patrol/sessions/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sId }),
        }).catch(() => null);
      }
      try {
        const cached = localStorage.getItem('cached-active-session');
        if (cached) {
          const sess = JSON.parse(cached);
          sess.status = 'completed';
          sess.completedAt = new Date().toISOString();
          localStorage.setItem('cached-active-session', JSON.stringify(sess));
        }
      } catch {}
      await clearAllPatrolDrafts(resolveCurrentOfficerDraftKey(currentUser)).catch(() => {});
    } finally {
      window.location.href = '/security/patrol/summary';
    }
  };

  if (loading) {
    return (
      <div className="page-content" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60dvh' }}>
        <p className="text-sm text-muted">Memuat sesi patroli...</p>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="page-content" style={{ textAlign: 'center', padding: '48px 16px' }}>
        <div style={{ fontSize: 48, marginBottom: 16 }}>🛡️</div>
        <h2 style={{ fontSize: 'var(--font-size-xl)', fontWeight: 'var(--font-weight-bold)', marginBottom: 8 }}>
          Tidak Ada Sesi Patroli Aktif
        </h2>
        <p className="text-muted" style={{ maxWidth: 420, margin: '0 auto 24px', fontSize: 'var(--font-size-sm)' }}>
          Anda belum memulai sesi patroli atau sesi sebelumnya telah diselesaikan sebagian/ditutup. Anda dapat melanjutkan atau memulai patroli baru sekarang.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '320px', margin: '0 auto' }}>
          <button
            onClick={handleStartOrResumeDirectly}
            disabled={isStartingDirectly}
            className="btn btn-primary btn-lg"
            style={{ fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}
          >
            {isStartingDirectly ? 'Menyiapkan Sesi...' : '🛡️ Mulai / Lanjutkan Patroli'}
          </button>
          <Link href="/security/dashboard" className="btn btn-outline">
            Kembali ke Beranda
          </Link>
        </div>
      </div>
    );
  }

  const currentSession = session;
  const schedule = currentSession.schedule || patrolSchedules.find(s => s.id === currentSession.scheduleId) || patrolSchedules[0];

  const activeFloorsList = catalogFloors.length > 0 ? catalogFloors : floors;

  const getFloorRoomsForFloor = (floorObj: any): any[] => {
    if (!floorObj) return [];
    const code = String(floorObj.code || floorObj.floorCodeSnapshot || '').toUpperCase().trim();
    const id = String(floorObj.id || floorObj.floorId || '').trim();
    if (catalogRoomsMap[code]?.length) return catalogRoomsMap[code];
    if (catalogRoomsMap[id]?.length) return catalogRoomsMap[id];
    return getRoomsByFloor(floorObj.id || code);
  };

  const sessionFloorsSource = (currentSession.sessionFloors && currentSession.sessionFloors.length > 0)
    ? currentSession.sessionFloors
    : activeFloorsList.map((f: any) => ({
        id: `sf-${String(f.code || '').toLowerCase()}`,
        floorId: f.id,
        floorNameSnapshot: f.name,
        floorCodeSnapshot: f.code,
        status: 'pending',
        qrValidated: false,
        patrolChecks: [],
      }));

  const sessionHasQr = sessionFloorsSource.some((s: any) => s.qrValidated) || offlineQrCount > 0;

  const rawFloorProgress = sessionFloorsSource.map((sf: any) => {
    const floor = activeFloorsList.find((f: any) => 
      f.id === sf.floorId || 
      String(f.code || '').toUpperCase() === String(sf.floorCodeSnapshot || '').toUpperCase() ||
      (sf.floor?.code && String(f.code || '').toUpperCase() === String(sf.floor.code || '').toUpperCase())
    ) || getFloorById(sf.floorCodeSnapshot) || getFloorById(sf.floorId) || getFloorById(sf.floorNameSnapshot) || floors[0];

    const floorRooms = getFloorRoomsForFloor(floor);
    const activeCodesOnFloor = new Set(floorRooms.map((r: any) => String(r.code || '').toUpperCase()));
    
    const combinedFloorChecked = new Set<string>();
    floorRooms.forEach((r: any) => {
      if (isRoomChecked(r, sf.patrolChecks, offlineChecks, currentSession.id)) {
        combinedFloorChecked.add(String(r.code).toUpperCase());
      }
    });

    // Only count registered checks that belong to currently active rooms on this floor
    if (Array.isArray(sf.patrolChecks)) {
      sf.patrolChecks.forEach((c: any) => {
        const cCode = String(c.roomCodeSnapshot || (c.roomId && dbRoomCodeMap[c.roomId]) || '').toUpperCase();
        if (cCode && (activeCodesOnFloor.size === 0 || activeCodesOnFloor.has(cCode))) {
          combinedFloorChecked.add(cCode);
        }
      });
    }

    const total = floorRooms.length > 0 ? floorRooms.length : (sf.patrolChecks?.length || 1);
    const isExplicitlyCompleted = sf.status === 'completed';
    const checked = combinedFloorChecked.size;
    const boundedChecked = Math.min(checked, total);
    const percent = total > 0 ? Math.min(100, Math.round((boundedChecked / total) * 100)) : 0;

    const isRequireQr = settings.require_qr !== 'false';
    const qrScanMode = settings.qr_scan_mode || 'per_floor';

    const thisFloorCode = String(floor?.code || sf.floorCodeSnapshot || '').toUpperCase().trim();
    const hasThisFloorQr = sf.qrValidated || offlineQrs.some((q: any) => {
      const qFloorCode = String(q.floorCode || '').toUpperCase().trim();
      return (thisFloorCode && qFloorCode === thisFloorCode) ||
        q.sessionFloorId === sf.id ||
        (sf.floorCodeSnapshot && q.sessionFloorId === `sf-${String(sf.floorCodeSnapshot).toLowerCase()}`);
    });

    const isQrSatisfied = !isRequireQr || (
      qrScanMode === 'per_floor' ? hasThisFloorQr : (hasThisFloorQr || sessionHasQr)
    );

    // Completed whenever ALL active rooms on floor are checked AND QR requirement is satisfied (start, middle, or end!)
    let computedStatus: 'completed' | 'waiting_qr' | 'in_progress' | 'pending' = 'pending';
    if ((percent === 100 || (isExplicitlyCompleted && boundedChecked >= total)) && isQrSatisfied) {
      computedStatus = 'completed';
    } else if (percent === 100 && !isQrSatisfied) {
      computedStatus = 'waiting_qr';
    } else if (boundedChecked > 0 || hasThisFloorQr || sf.status === 'in_progress') {
      computedStatus = 'in_progress';
    } else {
      computedStatus = 'pending';
    }

    return {
      ...sf,
      floor,
      sortOrder: getFloorSortOrder(floor),
      total,
      checked: boundedChecked,
      percent,
      computedStatus,
    };
  });

  // Strictly sort by canonical floor order ascending (SB -> 11) or descending (11 -> SB)
  const floorProgress = [...rawFloorProgress].sort((a, b) => {
    return isReversed ? b.sortOrder - a.sortOrder : a.sortOrder - b.sortOrder;
  });

  const totalRooms = floorProgress.reduce((sum: number, f: any) => sum + f.total, 0) || 134;
  const checkedRooms = floorProgress.reduce((sum: number, f: any) => sum + f.checked, 0);
  const overallProgress = totalRooms > 0 ? Math.min(100, Math.round((checkedRooms / totalRooms) * 100)) : 0;
  const isPatrolFullyCompleted = overallProgress === 100 && floorProgress.length > 0 && floorProgress.every((f: any) => f.computedStatus === 'completed');

  const activeOrFirstFloor = floorProgress.find(f => f.computedStatus === 'in_progress' || f.computedStatus === 'waiting_qr') || floorProgress[0];

  const getStatusIcon = (computedStatus: string, index: number) => {
    if (computedStatus === 'completed') {
      return (
        <div className={`${styles.statusCircle} ${styles.statusCompleted}`}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </div>
      );
    }
    if (computedStatus === 'waiting_qr') {
      return (
        <div className={`${styles.statusCircle}`} style={{ background: '#fef3c7', borderColor: '#f59e0b', color: '#d97706' }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <rect x="3" y="3" width="7" height="7" />
            <rect x="14" y="3" width="7" height="7" />
            <rect x="14" y="14" width="7" height="7" />
            <rect x="3" y="14" width="7" height="7" />
          </svg>
        </div>
      );
    }
    if (computedStatus === 'in_progress') {
      return (
        <div className={`${styles.statusCircle} ${styles.statusActive}`}>
          <span className={styles.statusActiveInner} />
        </div>
      );
    }
    return (
      <div className={`${styles.statusCircle} ${styles.statusPending}`}>
        <span className={styles.statusNumber}>{index + 1}</span>
      </div>
    );
  };

  const getProgressColor = (percent: number) => {
    if (percent === 100) return 'progress-fill-success';
    if (percent > 0) return 'progress-fill-primary';
    return 'progress-fill-primary';
  };

  return (
    <div className="page-content" style={{ paddingBottom: '96px' }}>
      {/* Patrol Header */}
      <div className={`${styles.patrolInfo} animate-slide-up`}>
        <div className={styles.patrolInfoHeader}>
          <div>
            <h1 className={styles.patrolTitle}>Patroli #{currentSession.patrolNumber || 1}</h1>
            <p className={styles.patrolPeriod}>
              {currentSession.startedAt ? `Mulai ${new Date(currentSession.startedAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Makassar' })} WITA` : (schedule ? `${schedule.startTime} - ${schedule.endTime}` : 'Patroli Aktif')}
            </p>
            {currentSession.user?.name && (
              <p style={{ fontSize: '11px', color: 'var(--text-secondary)', margin: '3px 0 0' }}>
                Petugas: <strong>{currentSession.user.name}</strong>
                {currentSession.notes?.includes('[BERGABUNG:') && (
                  <span style={{ marginLeft: '6px', background: 'rgba(16, 185, 129, 0.15)', color: '#059669', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>
                    🤝 Tim Kolaboratif
                  </span>
                )}
              </p>
            )}
          </div>
          <span className="badge badge-info badge-lg">Sedang Berjalan</span>
        </div>

        <div className={styles.overallProgress}>
          <div className={styles.progressHeader}>
            <span className="text-sm text-secondary">Progress</span>
            <span className="font-bold text-lg">{overallProgress}%</span>
          </div>
          <div className="progress-bar progress-bar-lg">
            <div
              className={`progress-bar-fill ${getProgressColor(overallProgress)}`}
              style={{ width: `${overallProgress}%` }}
            />
          </div>
          <p className="text-xs text-muted mt-1">
            {checkedRooms} dari {totalRooms} ruangan • {floorProgress.filter((f: any) => f.computedStatus === 'completed').length} dari {floorProgress.length} lantai
          </p>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px', paddingTop: '8px', borderTop: '1px dashed var(--border-light)' }}>
            {offlineChecks.length > 0 ? (
              <span style={{ fontSize: '11px', color: 'var(--color-warning-700)', display: 'flex', alignItems: 'center', gap: '4px' }}>
                📱 <strong>{offlineChecks.length} titik tersimpan lokal</strong> (auto-sync saat scan QR)
              </span>
            ) : (
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                Memori HP: 0 KB (Lega)
              </span>
            )}
            {isPatrolFullyCompleted ? (
              <button
                type="button"
                className="btn btn-success btn-xs"
                onClick={handleCompletePatrol}
                disabled={completingPatrol}
                style={{ padding: '4px 12px', fontSize: '11px', fontWeight: 700, color: '#fff', background: '#059669', borderColor: '#059669', borderRadius: '6px', cursor: 'pointer' }}
                id="btn-complete-patrol-header"
              >
                {completingPatrol ? 'Menyimpan...' : '✅ Selesaikan Patroli'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-outline btn-xs"
                onClick={() => setShowEarlyFinishModal(true)}
                style={{ color: '#dc2626', borderColor: 'rgba(220, 38, 38, 0.3)', padding: '3px 8px', fontSize: '11px', fontWeight: 600 }}
                id="btn-early-finish"
              >
                ⏹️ Selesaikan Sebagian
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Completed Patrol Summary Banner */}
      {isPatrolFullyCompleted && (
        <div className="card animate-scale-in" style={{ marginTop: '1rem', background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)', color: '#fff', padding: '16px', borderRadius: '12px', boxShadow: '0 4px 14px rgba(16, 185, 129, 0.25)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
            <div>
              <span style={{ fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.05em', opacity: 0.9, fontWeight: 700 }}>🎉 Patroli Lengkap</span>
              <h3 style={{ margin: '2px 0 0 0', fontSize: '15px', color: '#fff', fontWeight: 800 }}>Semua Lantai Berhasil Diperiksa!</h3>
            </div>
            <button
              type="button"
              onClick={handleCompletePatrol}
              className="btn"
              style={{ background: '#fff', color: '#059669', fontWeight: 700, padding: '8px 16px', borderRadius: '8px', fontSize: '13px', cursor: 'pointer', border: 'none' }}
              id="btn-view-summary"
            >
              Lihat Ringkasan →
            </button>
          </div>
        </div>
      )}

      {/* Floor Timeline */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '1.25rem', marginBottom: '0.75rem' }}>
        <div>
          <h3 className="section-title" style={{ margin: 0, fontSize: '15px' }}>Rute Patroli</h3>
          <p style={{ margin: 0, fontSize: '11px', color: 'var(--text-muted)' }}>
            {isReversed ? 'Arah: Dari Atas ke Bawah (11 ➔ SB)' : 'Arah: Dari Bawah ke Atas (SB ➔ 11)'}
          </p>
        </div>
        
        {/* Sleek Segmented Switcher for Direction */}
        <div style={{ display: 'flex', background: 'var(--color-neutral-100)', padding: '2px', borderRadius: '8px', border: '1px solid var(--border-light)' }}>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => handleSetReversed(false)}
            id="btn-route-sb-11"
            style={{
              padding: '5px 9px',
              fontSize: '11px',
              fontWeight: '700',
              borderRadius: '6px',
              border: 'none',
              background: !isReversed ? 'var(--color-primary-600)' : 'transparent',
              color: !isReversed ? '#fff' : 'var(--text-secondary)',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
            }}
          >
            ⬆️ SB ➔ 11
          </button>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => handleSetReversed(true)}
            id="btn-route-11-sb"
            style={{
              padding: '5px 9px',
              fontSize: '11px',
              fontWeight: '700',
              borderRadius: '6px',
              border: 'none',
              background: isReversed ? 'var(--color-primary-600)' : 'transparent',
              color: isReversed ? '#fff' : 'var(--text-secondary)',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
            }}
          >
            ⬇️ 11 ➔ SB
          </button>
        </div>
      </div>

      <div className={styles.timeline}>
        {floorProgress.map((fp: any, index: number) => (
          <Link
            key={fp.id}
            href={`/security/patrol/floor/${fp.floor.id}`}
            className={`${styles.timelineItem} animate-slide-up stagger-${index + 1}`}
            id={`patrol-floor-${fp.floor.code}`}
            onClick={(e) => {
              if (typeof window !== 'undefined') {
                e.preventDefault();
                window.location.href = `/security/patrol/floor/${fp.floor.id}`;
              }
            }}
          >
            {/* Timeline connector */}
            {index < floorProgress.length - 1 && (
              <div className={`${styles.timelineConnector} ${fp.computedStatus === 'completed' ? styles.connectorCompleted : ''}`} />
            )}

            {/* Status icon */}
            {getStatusIcon(fp.computedStatus, index)}

            {/* Floor card */}
            <div className={`card ${styles.timelineCard} ${fp.computedStatus === 'in_progress' ? styles.timelineCardActive : ''}`}>
              <div className="card-body">
                <div className={styles.floorCardHeader}>
                  <div>
                    <h4 className={styles.floorName}>{fp.floor.name}</h4>
                    <p className={styles.floorRoomCount}>
                      {fp.checked}/{fp.total} Ruangan
                    </p>
                  </div>
                  <div className={styles.floorPercent}>
                    <span className={`${styles.percentValue} ${fp.computedStatus === 'completed' ? 'text-success' : ''}`}>
                      {fp.percent}%
                    </span>
                  </div>
                </div>

                <div className="progress-bar mt-2">
                  <div
                    className={`progress-bar-fill ${getProgressColor(fp.percent)}`}
                    style={{ width: `${fp.percent}%` }}
                  />
                </div>

                {fp.computedStatus === 'completed' && fp.completedAt && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', marginTop: '6px' }}>
                    <p className={styles.completedTime} style={{ margin: 0 }} suppressHydrationWarning>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <circle cx="12" cy="12" r="10" />
                        <polyline points="12 6 12 12 16 14" />
                      </svg>
                      Selesai {mounted && fp.completedAt ? (() => {
                        try {
                          const d = new Date(fp.completedAt);
                          return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
                        } catch { return ''; }
                      })() : ''}
                      {fp.qrValidated && (
                        <span className={styles.qrBadge}>
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                          QR
                        </span>
                      )}
                    </p>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setSelectedShareFloor(fp.floor);
                        setShowWaModal(true);
                      }}
                      style={{
                        padding: '3px 9px',
                        backgroundColor: '#25D366',
                        color: '#ffffff',
                        border: 'none',
                        borderRadius: '6px',
                        fontSize: '11px',
                        fontWeight: 700,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        cursor: 'pointer',
                        boxShadow: '0 2px 6px rgba(37, 211, 102, 0.25)',
                      }}
                      title={`Bagikan Laporan ${fp.floor.name} ke WhatsApp`}
                      id={`btn-share-wa-${fp.floor.code}`}
                    >
                      <span>📲</span>
                      <span>Share WA</span>
                    </button>
                  </div>
                )}

                {fp.computedStatus === 'waiting_qr' && (
                  <div style={{ marginTop: '8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', fontSize: '11px', color: '#b45309', background: '#fef3c7', padding: '5px 9px', borderRadius: '6px', fontWeight: 600 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <span>📱</span>
                      <span>
                        {settings.qr_scan_mode === 'per_floor'
                          ? 'Ruangan Selesai — Belum Scan Barcode Lantai Ini'
                          : 'Ruangan Selesai — Belum Ada Scan Barcode Sesi'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setSelectedShareFloor(fp.floor);
                        setShowWaModal(true);
                      }}
                      style={{
                        padding: '3px 8px',
                        backgroundColor: '#25D366',
                        color: '#ffffff',
                        border: 'none',
                        borderRadius: '6px',
                        fontSize: '11px',
                        fontWeight: 700,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                      }}
                      title={`Bagikan Laporan ${fp.floor.name} ke WhatsApp`}
                    >
                      <span>📲</span>
                      <span>Share WA</span>
                    </button>
                  </div>
                )}

                {fp.computedStatus === 'in_progress' && (
                  <div className={styles.activeHint}>
                    <span className="status-dot status-dot-info" />
                    <span>Sedang diperiksa ({fp.checked}/{fp.total}) — Tap untuk lanjut</span>
                  </div>
                )}

                {fp.computedStatus === 'pending' && (
                  <p className={styles.pendingHint}>Belum dimulai</p>
                )}
              </div>
            </div>
          </Link>
        ))}
      </div>

      {isPatrolFullyCompleted ? (
        <div style={{ marginTop: '20px', padding: '16px', background: 'rgba(16, 185, 129, 0.12)', borderRadius: '12px', border: '1px solid rgba(16, 185, 129, 0.35)', textAlign: 'center' }} className="animate-scale-in">
          <div style={{ fontSize: '28px', marginBottom: '8px' }}>🎉</div>
          <h3 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-success-600)', margin: '0 0 6px 0' }}>Semua Lantai Telah Selesai!</h3>
          <p style={{ fontSize: '12px', color: 'var(--text-secondary)', margin: '0 0 14px 0' }}>
            Seluruh {totalRooms} ruangan & barcode telah lengkap. Selesaikan patroli untuk menyimpan laporan penuh.
          </p>
          <button
            type="button"
            className="btn btn-success btn-lg"
            onClick={handleCompletePatrol}
            disabled={completingPatrol}
            style={{ width: '100%', fontWeight: 700, padding: '12px', fontSize: '14px', borderRadius: '8px', color: '#fff', background: '#059669', borderColor: '#059669', cursor: 'pointer' }}
            id="btn-complete-patrol-bottom"
          >
            {completingPatrol ? 'Menyimpan Laporan...' : '✅ Selesaikan Patroli'}
          </button>
        </div>
      ) : overallProgress >= 75 ? (
        <div style={{ marginTop: '16px', padding: '12px 14px', background: 'rgba(245, 158, 11, 0.12)', borderRadius: '12px', border: '1px solid rgba(245, 158, 11, 0.35)', fontSize: '12px', color: 'var(--text-primary)' }}>
          <div style={{ fontWeight: 800, marginBottom: '4px', color: '#d97706' }}>
            ⏳ Sedikit lagi selesai ({checkedRooms}/{totalRooms} ruangan):
          </div>
          <div style={{ color: 'var(--text-secondary)', lineHeight: 1.45 }}>
            Masih kurang di:{' '}
            <strong>
              {floorProgress
                .filter((fp: any) => fp.computedStatus !== 'completed')
                .map((fp: any) =>
                  fp.computedStatus === 'waiting_qr'
                    ? `${fp.floor?.code || fp.floorNameSnapshot} (belum scan QR)`
                    : `${fp.floor?.code || fp.floorNameSnapshot} (${fp.checked}/${fp.total} ruang)`
                )
                .join(', ')}
            </strong>
            . Selesaikan titik tersebut agar tombol hijau <em>Selesaikan Patroli</em> muncul otomatis.
          </div>
        </div>
      ) : null}

      {/* Modal Akhiri Patroli Lebih Awal */}
      {showEarlyFinishModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.65)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: '16px',
          backdropFilter: 'blur(3px)'
        }}>
          {showEarlyQrWarning ? (
            <div className="card animate-scale-in" style={{ width: '100%', maxWidth: '400px', padding: '22px', borderRadius: '16px', boxShadow: '0 10px 25px rgba(0,0,0,0.3)', border: '1px solid #fecaca', background: 'var(--bg-card)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
                <div style={{ width: '40px', height: '40px', borderRadius: '50%', background: '#fef2f2', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '20px' }}>
                  ⚠️
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#991b1b' }}>Verifikasi Barcode Diperlukan</h3>
                  <span style={{ fontSize: '11px', color: '#b91c1c' }}>SOP Verifikasi Fisik RS Mata JEC ORBITA</span>
                </div>
              </div>
              <p style={{ fontSize: '12.5px', color: 'var(--text-secondary)', margin: '0 0 16px 0', lineHeight: 1.5 }}>
                Anda telah memeriksa <strong>{checkedRooms} ruangan</strong>, tetapi <strong>belum melakukan scan barcode sama sekali</strong> dalam sesi ini.
                <br /><br />
                SOP mengharuskan minimal <strong>1 kali scan barcode</strong> di lantai mana saja untuk memvalidasi bahwa patroli dilakukan secara fisik di lokasi.
              </p>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <Link
                  href={`/security/patrol/floor/${activeOrFirstFloor?.floor?.id || activeOrFirstFloor?.floorId}/qr-scan`}
                  className="btn btn-primary"
                  style={{ fontWeight: 700, justifyContent: 'center', padding: '10px' }}
                  onClick={(e) => {
                    if (typeof window !== 'undefined') {
                      e.preventDefault();
                      window.location.href = `/security/patrol/floor/${activeOrFirstFloor?.floor?.id || activeOrFirstFloor?.floorId}/qr-scan`;
                    }
                  }}
                >
                  📱 Scan Barcode di {activeOrFirstFloor?.floor?.name || 'Lantai Ini'}
                </Link>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={handleEmergencyBypass}
                  style={{
                    fontSize: '11.5px',
                    color: '#dc2626',
                    borderColor: '#fca5a5',
                    background: '#fef2f2',
                    fontWeight: 700,
                    padding: '8px'
                  }}
                >
                  🚨 Panggilan Darurat Ekstrem / Kode Merah (Bypass Barcode)
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setShowEarlyQrWarning(false)}
                  style={{ color: 'var(--text-muted)' }}
                >
                  Kembali ke Form Alasan
                </button>
              </div>
            </div>
          ) : (
            <div className="card animate-scale-in" style={{ width: '100%', maxWidth: '400px', padding: '20px', borderRadius: '16px', boxShadow: '0 10px 25px rgba(0,0,0,0.3)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                <span style={{ fontSize: '20px' }}>⚠️</span>
                <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700 }}>Akhiri Patroli Lebih Awal?</h3>
              </div>
              <p style={{ fontSize: '12px', color: 'var(--text-secondary)', margin: '0 0 14px 0', lineHeight: 1.4 }}>
                {checkedRooms === 0 
                  ? 'Belum ada ruangan yang diperiksa. Sesi ini dapat langsung diakhiri.'
                  : `Patroli baru selesai ${checkedRooms} dari ${totalRooms} ruangan. Pilih alasan resmi di bawah ini:`}
              </p>

              <form onSubmit={handleEarlyFinish}>
                <div style={{ marginBottom: '12px' }}>
                  <label style={{ fontSize: '11px', fontWeight: 600, display: 'block', marginBottom: '4px', color: 'var(--text-primary)' }}>
                    Alasan Berhenti:
                  </label>
                  <select
                    className="form-input"
                    style={{ width: '100%', fontSize: '12px', padding: '8px' }}
                    value={earlyReason}
                    onChange={(e) => setEarlyReason(e.target.value)}
                    required
                  >
                    <option value="Panggilan Darurat / Insiden IGD">🚨 Panggilan Darurat / Insiden IGD</option>
                    <option value="🚨 Panggilan Darurat Ekstrem / Kode Merah">🚨 Panggilan Darurat Ekstrem / Kode Merah</option>
                    <option value="Lantai / Area Steril (Tindakan Pasien/Operasi)">🏥 Lantai / Area Steril (Tindakan Pasien/Operasi)</option>
                    <option value="Waktu Shift Berakhir / Apel & Serah Terima">⏰ Waktu Shift Berakhir / Apel & Serah Terima</option>
                    <option value="Pintu / Akses Area Terkunci">🚪 Pintu / Akses Area Terkunci</option>
                    <option value="Instruksi Komandan Regu (Danru)">👮 Instruksi Komandan Regu (Danru)</option>
                    <option value="Lainnya">📝 Lainnya (Isi catatan di bawah)</option>
                  </select>
                </div>

                <div style={{ marginBottom: '16px' }}>
                  <label style={{ fontSize: '11px', fontWeight: 600, display: 'block', marginBottom: '4px', color: 'var(--text-primary)' }}>
                    Catatan Tambahan (Opsional):
                  </label>
                  <textarea
                    className="form-input"
                    rows={2}
                    style={{ width: '100%', fontSize: '12px', resize: 'none' }}
                    placeholder="Contoh: Dipanggil penanganan pasien gaduh gelisah di lobi..."
                    value={earlyNotes}
                    onChange={(e) => setEarlyNotes(e.target.value)}
                  />
                </div>

                <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setShowEarlyFinishModal(false);
                      setShowEarlyQrWarning(false);
                    }}
                    disabled={submittingEarly}
                  >
                    Batal
                  </button>
                  <button
                    type="submit"
                    className="btn btn-danger btn-sm"
                    style={{ background: '#dc2626', color: '#fff', border: 'none' }}
                    disabled={submittingEarly}
                  >
                    {submittingEarly ? 'Menyimpan...' : 'Konfirmasi Selesai'}
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      )}

      {/* WhatsApp Floor Report & Collage Share Modal */}
      {selectedShareFloor && (
        <WhatsAppFloorShareModal
          isOpen={showWaModal}
          onClose={() => {
            setShowWaModal(false);
            setSelectedShareFloor(null);
          }}
          floor={selectedShareFloor}
          rooms={catalogRoomsMap[selectedShareFloor.id] || catalogRoomsMap[selectedShareFloor.code] || getRoomsByFloor(selectedShareFloor.id)}
          checks={[
            ...(session?.sessionFloors?.find((sf: any) =>
              sf.floorId === selectedShareFloor.id ||
              sf.floorCodeSnapshot === selectedShareFloor.code ||
              sf.floor?.code === selectedShareFloor.code
            )?.patrolChecks || []),
            ...offlineChecks.filter((c: any) =>
              c.floorId === selectedShareFloor.id ||
              c.floorCode === selectedShareFloor.code ||
              c.sessionFloorId === `sf-${String(selectedShareFloor.code || '').toLowerCase()}`
            ),
          ]}
          officerName={currentUser?.name}
        />
      )}
    </div>
  );
}

