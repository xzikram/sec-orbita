'use client';

import { use, useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import CameraCapture from '@/components/CameraCapture';
import { submitRoomCheck, submitFinding } from '@/lib/data-client';
import { cacheRecentFloorPhoto } from '@/lib/whatsapp-share';
import { getCachedSettings, fetchAndCacheSettings } from '@/lib/settings-client';
import { reportClientError } from '@/lib/error-reporter';
import {
  getDefaultChecklistItems,
  getResilientRoomById,
  getResilientRoomsForFloor,
  ensureFreshPatrolCatalog,
} from '@/lib/offline-cache';
import {
  getCachedFloors,
  getOfflineChecks,
  getOfflineQrScans,
  matchFloor,
} from '@/lib/db';
import {
  saveRoomDraft,
  loadRoomDraft,
  clearRoomDraft,
  resolveCurrentOfficerDraftKey,
  markAppTabBooted,
} from '@/lib/patrol-draft';
import {
  floors,
  getRoomById,
  getFloorById,
  getRoomsByFloor,
  isRoomChecked,
  findingCategoryLabels,
  type FindingCategory,
  type ACStatus,
  type LightStatus,
} from '@/lib/dummy-data';
import styles from './room.module.css';

function getItemIcon(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('ac')) return '❄️';
  if (n.includes('lampu') || n.includes('light')) return '💡';
  if (n.includes('music') || n.includes('musik') || n.includes('audio') || n.includes('sound')) return '🎵';
  if (n.includes('suhu') || n.includes('temp')) return '🌡️';
  if (n.includes('ups') || n.includes('baterai') || n.includes('battery')) return '🔋';
  if (n.includes('kabel') || n.includes('cable')) return '🔌';
  if (n.includes('pintu') || n.includes('door') || n.includes('jendela') || n.includes('window')) return '🚪';
  if (n.includes('kebersihan') || n.includes('clean')) return '🧹';
  return '📋';
}

function isConditionItem(name: string): boolean {
  const n = name.toLowerCase();
  return n.includes('kondisi') || n.includes('kabel') || n.includes('kebersihan') || n.includes('keamanan') || n.includes('suhu');
}

export default function RoomCheckPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id: paramId } = use(params);
  const router = useRouter();

  // Support instant in-memory SPA room switching — Zero network calls, zero RSC fetch!
  const [currentRoomId, setCurrentRoomId] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const match = window.location.pathname.match(/\/security\/patrol\/room\/([^/?#]+)/);
      if (match && match[1]) return decodeURIComponent(match[1]);
    }
    return paramId;
  });

  const [room, setRoom] = useState<any>(() => getRoomById(currentRoomId));
  const [dbFloor, setDbFloor] = useState<any>(null);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [session, setSession] = useState<any>(null);
  const [offlineChecks, setOfflineChecks] = useState<any[]>([]);
  const [offlineQrs, setOfflineQrs] = useState<any[]>([]);
  const [hasSessionQr, setHasSessionQr] = useState(false);
  const [settings, setSettings] = useState(() => getCachedSettings());
  const [loading, setLoading] = useState(true);

  const [isCapturing, setIsCapturing] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [acStatus, setAcStatus] = useState<ACStatus | null>(() => {
    const initialRoom = getRoomById(currentRoomId);
    return initialRoom && !initialRoom.hasAc ? 'not_available' : null;
  });
  const [lightStatus, setLightStatus] = useState<LightStatus | null>(null);
  const [musicStatus, setMusicStatus] = useState<'on' | 'off' | 'not_available' | null>(() => {
    const initialRoom = getRoomById(currentRoomId);
    return initialRoom && !initialRoom.hasMusic ? 'not_available' : null;
  });
  const [checklistValues, setChecklistValues] = useState<Record<string, string>>({});
  const [condition, setCondition] = useState<'normal' | 'finding' | null>(null);
  const [remarks, setRemarks] = useState('');
  const [findingCategory, setFindingCategory] = useState<FindingCategory | null>(null);
  const [findingDescription, setFindingDescription] = useState('');
  const [showSuccess, setShowSuccess] = useState(false);
  const [syncMode, setSyncMode] = useState<'online' | 'offline'>('online');

  const [isRecordingRemarks, setIsRecordingRemarks] = useState(false);
  const [isRecordingFinding, setIsRecordingFinding] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [floorRooms, setFloorRooms] = useState<any[]>([]);

  const recognitionRef = useRef<any>(null);
  const draftHydratedRoomRef = useRef<string | null>(null);
  const latestDraftRef = useRef<any>(null);

  useEffect(() => {
    if (paramId && paramId !== currentRoomId) {
      setCurrentRoomId(paramId);
    }
  }, [paramId]);

  // Clean up speech recognition on unmount (must be declared before any conditional returns)
  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {}
        recognitionRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    // Reset room state for new room check
    setShowSuccess(false);
    setPhoto(null);
    setPhotoFile(null);
    setRemarks('');
    setFindingCategory(null);
    setFindingDescription('');
    setChecklistValues({});

    // Read pre-selected condition if passed via query param (e.g. ?condition=finding)
    if (typeof window !== 'undefined') {
      try {
        const queryParams = new URLSearchParams(window.location.search);
        if (queryParams.get('condition') === 'finding') {
          setCondition('finding');
        } else {
          setCondition(null);
        }
      } catch {
        setCondition(null);
      }
    }

    async function loadData() {
      try {
        // 1. Instantly load cached user and cached session from localStorage (Zero Network Delay)
        let currentUserId: string | null = null;
        const cachedUser = localStorage.getItem('cached-user');
        if (cachedUser) {
          try {
            const u = JSON.parse(cachedUser);
            currentUserId = u.id || null;
            setCurrentUser(u);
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

            if (isStale || (currentUserId && parsed.userId && parsed.userId !== currentUserId)) {
              if (isStale) {
                localStorage.removeItem('cached-active-session');
                localStorage.removeItem('lastPatrolState');
              }
            } else {
              setSession(parsed);
            }
          } catch {}
        }

        // 2. Resilient room resolution (IndexedDB master_rooms -> static catalog)
        let resolvedRoom = getRoomById(currentRoomId);
        const dbRoom = await getResilientRoomById(currentRoomId);
        if (dbRoom) {
          resolvedRoom = dbRoom;
        }

        if (resolvedRoom) {
          setRoom(resolvedRoom);
          if (!resolvedRoom.hasAc) {
            setAcStatus('not_available');
          } else {
            setAcStatus(null);
          }
          setLightStatus(null);
          if (!resolvedRoom.hasMusic) {
            setMusicStatus('not_available');
          } else {
            setMusicStatus(null);
          }

          // 3. Resilient floor resolution & rooms list for progression
          const cFloors = await getCachedFloors().catch(() => []);
          const mFloor = cFloors.find((f: any) =>
            f.id === resolvedRoom.floorId ||
            (matchFloor && matchFloor(f, resolvedRoom.floorId)) ||
            String(f.code || '').toUpperCase() === String(resolvedRoom.code || '').split('-')[0].toUpperCase()
          );
          if (mFloor) {
            setDbFloor(mFloor);
          }

          const fRooms = await getResilientRoomsForFloor(mFloor?.code || resolvedRoom.floorId);
          if (fRooms && fRooms.length > 0) {
            const targetFloorCode = String(mFloor?.code || (resolvedRoom as any).floorCodeSnapshot || (resolvedRoom as any).floor?.code || (resolvedRoom.code ? resolvedRoom.code.split('-')[0] : '')).toUpperCase().trim();
            const empId = currentUserId || 'guest';
            const savedCodesStr = localStorage.getItem(`patrol-order-codes-${empId}-${targetFloorCode}`) || localStorage.getItem(`patrol-order-codes-guest-${targetFloorCode}`);
            if (savedCodesStr) {
              try {
                const savedCodes = JSON.parse(savedCodesStr) as string[];
                if (Array.isArray(savedCodes) && savedCodes.length > 0) {
                  const sorted = [...fRooms].sort((a, b) => {
                    const idxA = savedCodes.indexOf(a.code.toUpperCase());
                    const idxB = savedCodes.indexOf(b.code.toUpperCase());
                    if (idxA === -1 && idxB === -1) return (a.patrolOrder ?? 0) - (b.patrolOrder ?? 0);
                    if (idxA === -1) return 1;
                    if (idxB === -1) return -1;
                    return idxA - idxB;
                  });
                  const sortedCodes = new Set(sorted.map(r => r.code.toUpperCase()));
                  const missing = fRooms.filter(r => !sortedCodes.has(r.code.toUpperCase()));
                  setFloorRooms([...sorted, ...missing]);
                } else {
                  setFloorRooms(fRooms);
                }
              } catch {
                setFloorRooms(fRooms);
              }
            } else {
              setFloorRooms(fRooms);
            }
          }
        }

        // 4. Get offline checks and QR scans from IndexedDB
        try {
          const [offline, offlineQrsList] = await Promise.all([
            getOfflineChecks().catch(() => []),
            getOfflineQrScans().catch(() => []),
          ]);
          setOfflineChecks(offline);
          setOfflineQrs(offlineQrsList || []);
          if (offlineQrsList && offlineQrsList.length > 0) {
            setHasSessionQr(true);
          }
        } catch (e) {
          console.error('IndexedDB load error:', e);
        }

        fetchAndCacheSettings().then(s => setSettings(s)).catch(() => {});

        // Check cached active session for qrValidated
        if (cachedSess) {
          try {
            const parsed = JSON.parse(cachedSess);
            if (parsed.sessionFloors?.some((sf: any) => sf.qrValidated)) {
              setHasSessionQr(true);
            }
          } catch {}
        }

        // 5. Unblock UI immediately — 100% ready offline in < 25ms
        setLoading(false);

        // 6. Background non-blocking network refresh if online
        if (navigator.onLine) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 4000);

          Promise.all([
            fetch('/api/auth/me', { signal: controller.signal }).then(r => r.ok ? r.json() : null).catch(() => null),
            fetch('/api/patrol/sessions?personal=true', { signal: controller.signal }).then(r => r.ok ? r.json() : null).catch(() => null),
            fetch('/api/checklists', { signal: controller.signal }).then(r => r.ok ? r.json() : null).catch(() => null),
          ]).then(([meData, sessions, clData]) => {
            clearTimeout(timer);
            if (Array.isArray(clData)) {
              try { localStorage.setItem('cached-checklist-templates', JSON.stringify(clData)); } catch {}
            }
            if (meData?.user) {
              setCurrentUser(meData.user);
              try { localStorage.setItem('cached-user', JSON.stringify(meData.user)); } catch {}
            }
            if (Array.isArray(sessions)) {
              const myId = meData?.user?.id || currentUserId;
              const active = sessions.find((s: any) => s.status === 'in_progress' && (!myId || s.userId === myId)) || null;
              if (active) {
                setSession(active);
                if (active.sessionFloors?.some((sf: any) => sf.qrValidated)) {
                  setHasSessionQr(true);
                }
                try { localStorage.setItem('cached-active-session', JSON.stringify(active)); } catch {}
              }
            }
          }).catch(() => {
            clearTimeout(timer);
          });
        }
      } catch (err) {
        console.error('Room load error:', err);
        setLoading(false);
      }
    }
    loadData();
    ensureFreshPatrolCatalog().catch(() => {});

    const handleCatalogUpdated = (ev: any) => {
      const updatedFloors = ev?.detail?.floors;
      if (!Array.isArray(updatedFloors)) return;
      for (const fl of updatedFloors) {
        const roomsArr = Array.isArray(fl.rooms) ? fl.rooms.filter((r: any) => r.isActive !== false) : [];
        const matched = roomsArr.find((r: any) => r.id === currentRoomId || r.code === currentRoomId);
        if (matched) {
          setRoom(matched);
          setDbFloor(fl);
          let orderedRooms = roomsArr;
          try {
            const cu = JSON.parse(localStorage.getItem('cached-user') || '{}');
            const empId = cu?.employeeId || cu?.id || 'guest';
            const fCode = String(fl.code || '').toUpperCase().trim();
            const savedStr = fCode ? (localStorage.getItem(`patrol-order-codes-${empId}-${fCode}`) || localStorage.getItem(`patrol-order-codes-guest-${fCode}`)) : null;
            if (savedStr) {
              const savedCodes = JSON.parse(savedStr) as string[];
              if (Array.isArray(savedCodes) && savedCodes.length > 0) {
                orderedRooms = [...roomsArr].sort((a: any, b: any) => {
                  const idxA = savedCodes.indexOf(String(a.code).toUpperCase());
                  const idxB = savedCodes.indexOf(String(b.code).toUpperCase());
                  if (idxA === -1 && idxB === -1) return (a.patrolOrder ?? 0) - (b.patrolOrder ?? 0);
                  if (idxA === -1) return 1;
                  if (idxB === -1) return -1;
                  return idxA - idxB;
                });
              }
            }
          } catch {}
          setFloorRooms(orderedRooms);
          break;
        }
      }
    };

    window.addEventListener('patrol-catalog-updated', handleCatalogUpdated);
    return () => {
      window.removeEventListener('patrol-catalog-updated', handleCatalogUpdated);
    };
  }, [currentRoomId]);

  // Auto-draft hydration & persistence for standalone room page (must stay above conditional returns)
  useEffect(() => {
    markAppTabBooted();
    let cancelled = false;
    const targetCode = room?.code;
    if (!targetCode) return;

    draftHydratedRoomRef.current = null;
    const officerKey = resolveCurrentOfficerDraftKey(currentUser);
    const activeSid = session?.id || 'session-active';

    loadRoomDraft(officerKey, targetCode, activeSid)
      .then(draft => {
        if (cancelled || !draft) return;
        if (draft.photo) setPhoto(draft.photo);
        if (draft.acStatus) setAcStatus(draft.acStatus);
        if (draft.lightStatus) setLightStatus(draft.lightStatus);
        if (draft.musicStatus) setMusicStatus(draft.musicStatus);
        if (draft.checklistValues && Object.keys(draft.checklistValues).length > 0) {
          setChecklistValues(draft.checklistValues);
        }
        if (draft.condition) setCondition(draft.condition);
        if (typeof draft.remarks === 'string') setRemarks(draft.remarks);
        if (draft.findingCategory) setFindingCategory(draft.findingCategory as FindingCategory);
        if (typeof draft.findingDescription === 'string') setFindingDescription(draft.findingDescription);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          draftHydratedRoomRef.current = targetCode;
        }
      });

    return () => {
      cancelled = true;
    };
  }, [room?.id, room?.code, currentUser, session?.id]);

  useEffect(() => {
    if (!room?.code) return;
    const officerKey = resolveCurrentOfficerDraftKey(currentUser);
    const payload = {
      sessionId: session?.id || 'session-active',
      floorId: room.floorId || dbFloor?.id || '',
      floorCode: dbFloor?.code || '',
      roomId: room.id,
      roomCode: room.code,
      roomName: room.name || '',
      acStatus,
      lightStatus,
      musicStatus,
      checklistValues,
      condition,
      remarks,
      findingCategory,
      findingDescription,
      photo,
    };
    latestDraftRef.current = {
      officerKey,
      payload,
      flags: { hasAc: room.hasAc, hasMusic: room.hasMusic },
      canPersist: !showSuccess && draftHydratedRoomRef.current === room.code,
    };

    if (!showSuccess && draftHydratedRoomRef.current === room.code) {
      saveRoomDraft(officerKey, payload, { hasAc: room.hasAc, hasMusic: room.hasMusic }).catch(() => {});
    }
  }, [
    room?.id,
    room?.code,
    room?.name,
    room?.floorId,
    room?.hasAc,
    room?.hasMusic,
    dbFloor?.id,
    dbFloor?.code,
    currentUser,
    session?.id,
    acStatus,
    lightStatus,
    musicStatus,
    checklistValues,
    condition,
    remarks,
    findingCategory,
    findingDescription,
    photo,
    showSuccess,
  ]);

  useEffect(() => {
    const flushNow = () => {
      const snap = latestDraftRef.current;
      if (snap && snap.canPersist && snap.payload?.roomCode) {
        saveRoomDraft(snap.officerKey, snap.payload, snap.flags).catch(() => {});
      }
    };
    const onVis = () => {
      if (document.visibilityState === 'hidden') flushNow();
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', flushNow);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', flushNow);
    };
  }, []);

  if (loading) {
    return <div className="page-content" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60dvh' }}><p className="text-sm text-muted">Memuat data pemeriksaan...</p></div>;
  }

  if (!room) {
    return (
      <div className="page-content" style={{ textAlign: 'center', padding: '3rem 1rem' }}>
        <p style={{ color: 'var(--text-secondary)', marginBottom: '1rem' }}>Ruangan tidak ditemukan</p>
        <button className="btn btn-outline btn-sm" onClick={() => { window.location.href = '/security/patrol'; }}>
          Kembali ke Rute Patroli
        </button>
      </div>
    );
  }

  const floor = dbFloor || getFloorById(room.floorId) || (room.code ? getFloorById(room.code.split('-')[0]) : undefined);
  const activeFloorRooms = floorRooms.length > 0 ? floorRooms : (floor ? getRoomsByFloor(floor.id) : getRoomsByFloor(room.floorId));
  const currentSession = session || { sessionFloors: [] };
  const sessionFloor = currentSession.sessionFloors?.find((sf: any) => {
    if (!floor) return false;
    const sfCode = String(sf.floorCodeSnapshot || sf.floor?.code || '').toUpperCase().trim();
    const fCode = String(floor.code || '').toUpperCase().trim();
    const sfName = String(sf.floorNameSnapshot || sf.floor?.name || '').toUpperCase().trim();
    const fName = String(floor.name || '').toUpperCase().trim();
    return (
      sfCode === fCode ||
      sf.floorId === floor.id ||
      sf.floorId === room.floorId ||
      sfName === fName ||
      (fCode && sfCode.includes(fCode))
    );
  });
  
  // Checklist items resolution (standard computation, no hooks after conditional returns)
  const checklistItems: string[] = (room?.checklistTemplate?.items && Array.isArray(room.checklistTemplate.items) && room.checklistTemplate.items.length > 0)
    ? room.checklistTemplate.items
    : getDefaultChecklistItems();

  const gridItems: string[] = (() => {
    const items = checklistItems.filter(item => {
      const n = item.toLowerCase().trim();
      return n !== 'kondisi ruangan' && n !== 'status ruangan' && n !== 'kondisi';
    });
    // Ensure Music item is available if room.hasMusic === true
    if (room?.hasMusic && !items.some(i => i.toLowerCase().includes('music') || i.toLowerCase().includes('musik'))) {
      items.push('Music');
    }
    if (items.length === 0) {
      const fallback = ['Lampu'];
      if (room?.hasAc !== false) fallback.unshift('AC');
      if (room?.hasMusic) fallback.push('Music');
      return fallback;
    }
    return items;
  })();

  const missingItem = gridItems.find(item => {
    const lower = item.toLowerCase();
    if (lower.includes('ac')) {
      return room?.hasAc && !acStatus;
    }
    if (lower.includes('lampu') || lower.includes('light')) {
      return room?.hasLight && !lightStatus;
    }
    if (lower.includes('music') || lower.includes('musik')) {
      return room?.hasMusic && (!musicStatus || musicStatus === 'not_available');
    }
    return !checklistValues[item];
  });

  // Combine online (DB) checks and offline checks for this floor (by code snapshot)
  const combinedCheckedSet = new Set<string>();
  activeFloorRooms.forEach((r: any) => {
    if (isRoomChecked(r, sessionFloor?.patrolChecks, offlineChecks, currentSession?.id)) {
      combinedCheckedSet.add(r.code);
    }
  });
  const checked = combinedCheckedSet.size;
  const isFloorFullyChecked = activeFloorRooms.length > 0 && checked >= activeFloorRooms.length;


  const toggleSpeechRecognition = (target: 'remarks' | 'finding') => {
    setSpeechError(null);

    // If already recording this target, clicking the button cleanly stops it
    if ((target === 'remarks' && isRecordingRemarks) || (target === 'finding' && isRecordingFinding)) {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {}
        recognitionRef.current = null;
      }
      setIsRecordingRemarks(false);
      setIsRecordingFinding(false);
      return;
    }

    // If recording another target, cancel it first
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {}
      recognitionRef.current = null;
    }
    setIsRecordingRemarks(false);
    setIsRecordingFinding(false);

    const SpeechRecognition =
      typeof window !== 'undefined'
        ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
        : null;

    if (!SpeechRecognition) {
      setSpeechError('Perekaman suara tidak didukung di browser ini.');
      setTimeout(() => setSpeechError(null), 4000);
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.lang = 'id-ID';
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;

      if (target === 'remarks') {
        setIsRecordingRemarks(true);
      } else {
        setIsRecordingFinding(true);
      }

      recognition.onresult = (event: any) => {
        let transcript = '';
        for (let i = event.resultIndex || 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        const cleanText = transcript.trim();
        if (cleanText) {
          if (target === 'remarks') {
            setRemarks(prev => (prev ? `${prev} ${cleanText}` : cleanText));
          } else {
            setFindingDescription(prev => (prev ? `${prev} ${cleanText}` : cleanText));
          }
        }
      };

      recognition.onerror = (event: any) => {
        // Do NOT treat aborted or no-speech as an error message
        if (event.error === 'aborted' || event.error === 'no-speech') {
          setIsRecordingRemarks(false);
          setIsRecordingFinding(false);
          recognitionRef.current = null;
          return;
        }

        console.warn('Speech recognition status:', event.error);
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          setSpeechError('Izin mikrofon diperlukan. Mohon izinkan mikrofon di browser.');
        } else if (event.error === 'network') {
          setSpeechError('Koneksi internet diperlukan untuk pengenalan suara.');
        } else {
          setSpeechError(`Selesai merekam (${event.error})`);
        }
        setTimeout(() => setSpeechError(null), 3500);

        setIsRecordingRemarks(false);
        setIsRecordingFinding(false);
        recognitionRef.current = null;
      };

      recognition.onend = () => {
        setIsRecordingRemarks(false);
        setIsRecordingFinding(false);
        recognitionRef.current = null;
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch (err: any) {
      console.warn('Failed to start speech recognition:', err);
      setIsRecordingRemarks(false);
      setIsRecordingFinding(false);
      recognitionRef.current = null;
    }
  };

  const canSubmit = () => {
    const settings = getCachedSettings();
    const photoRequired = settings.require_photo !== 'false';
    if (photoRequired && !photo) return false;
    if (room.hasAc && !acStatus) return false;
    if (room.hasLight && !lightStatus) return false;
    if (room.hasMusic && (!musicStatus || musicStatus === 'not_available')) return false;
    if (missingItem) return false;
    if (!condition) return false;
    if (condition === 'finding' && (!findingCategory || !findingDescription.trim())) return false;
    return true;
  };

  const handleSubmit = async () => {
    if (!canSubmit()) return;

    try {
      const activeSessionId = sessionFloor?.sessionId || currentSession?.id || 'session-active';
      const sessionFloorId = sessionFloor?.id || `sf-${(floor?.code || 'l1').toLowerCase()}`;

      // Call submitRoomCheck helper with rich metadata
      const finalChecklistValues: Record<string, string> = {
        ...checklistValues,
      };
      if (acStatus) finalChecklistValues['AC'] = acStatus;
      if (lightStatus) finalChecklistValues['Lampu'] = lightStatus;
      if (musicStatus && musicStatus !== 'not_available') finalChecklistValues['Music'] = musicStatus;
      if (condition) finalChecklistValues['Kondisi Ruangan'] = condition;

      const result = await submitRoomCheck({
        sessionId: activeSessionId,
        sessionFloorId,
        roomId: room.id,
        roomCode: room.code,
        floorId: room.floorId,
        floorCode: floor?.code || '',
        acStatus: acStatus || 'not_available',
        lightStatus: lightStatus === 'not_available' ? 'off' : (lightStatus || 'off'),
        checklistValues: finalChecklistValues,
        condition: condition || 'normal',
        remarks: remarks || undefined,
        photoBase64: photo || '',
      });

      // If there is a finding, submit it as well
      if (condition === 'finding' && findingCategory && findingDescription) {
        await submitFinding({
          checkId: result.checkId || undefined,
          sessionId: activeSessionId,
          floorId: room.floorId,
          roomId: room.id,
          floorNameSnapshot: floor?.name || 'Unknown',
          roomNameSnapshot: room.name,
          category: findingCategory,
          description: findingDescription,
        });
      }

      // Save patrol checkpoint state
      try {
        const lastPatrolState = {
          sessionId: activeSessionId,
          floorId: room.floorId,
          floorName: floor?.name || 'Lantai',
          roomId: room.id,
          roomName: room.name,
          timestamp: new Date().toISOString(),
        };
        localStorage.setItem('lastPatrolState', JSON.stringify(lastPatrolState));
      } catch (e) {
        console.error('Failed to save lastPatrolState:', e);
      }

      // Clear room draft immediately after permanent save
      clearRoomDraft(resolveCurrentOfficerDraftKey(currentUser), room.code).catch(() => {});

      // Show success screen immediately
      setSyncMode(result.mode);
      setShowSuccess(true);
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        navigator.vibrate([60, 40, 100]);
      }

      if (photo) {
        cacheRecentFloorPhoto(activeSessionId, room.code, photo);
      }

      // Update local cached active session instantly without heavy network overfetching
      try {
        const cachedRaw = localStorage.getItem('cached-active-session');
        if (cachedRaw) {
          const sess = JSON.parse(cachedRaw);
          if (Array.isArray(sess.sessionFloors)) {
            const sf = sess.sessionFloors.find((f: any) =>
              f.id === sessionFloorId || f.floorId === room.floorId || (floor && f.floorCodeSnapshot === floor.code)
            );
            if (sf) {
              if (!Array.isArray(sf.patrolChecks)) sf.patrolChecks = [];
              const existingIdx = sf.patrolChecks.findIndex((c: any) => c.roomId === room.id || c.roomCodeSnapshot === room.code);
              const checkData = {
                id: result.checkId || `check-${room.id}-${Date.now()}`,
                roomId: room.id,
                roomCodeSnapshot: room.code,
                roomNameSnapshot: room.name,
                acStatus: acStatus || 'not_available',
                lightStatus: lightStatus === 'not_available' ? 'off' : (lightStatus || 'off'),
                condition: condition || 'normal',
                remarks: remarks || undefined,
                photoUrl: result.photoUrl || undefined,
                checkedAt: new Date().toISOString(),
              };
              if (existingIdx !== -1) {
                sf.patrolChecks[existingIdx] = { ...sf.patrolChecks[existingIdx], ...checkData };
              } else {
                sf.patrolChecks.push(checkData);
              }
              localStorage.setItem('cached-active-session', JSON.stringify(sess));
            }
          }
        }
      } catch (cacheErr) {
        console.warn('Local session state update notice:', cacheErr);
      }

      // Build an up-to-date checked set that includes the current room
      const updatedCheckedSet = new Set(combinedCheckedSet);
      updatedCheckedSet.add(room.code);

      // Find next unchecked room
      setTimeout(async () => {
        try {
          const currentIndex = activeFloorRooms.findIndex(r => r.id === room.id || r.code === room.code);
          const nextRoom = 
            (currentIndex !== -1 ? activeFloorRooms.slice(currentIndex + 1).find(r => !updatedCheckedSet.has(r.code) && r.id !== room.id && r.code !== room.code) : null) ||
            activeFloorRooms.find(r => !updatedCheckedSet.has(r.code) && r.id !== room.id && r.code !== room.code);

          if (nextRoom) {
            // Instant client-side SPA room switching — 100% offline in-memory routing
            setShowSuccess(false);
            setPhoto(null);
            setPhotoFile(null);
            setRemarks('');
            setFindingCategory(null);
            setFindingDescription('');
            setCondition(null);
            setAcStatus(nextRoom.hasAc ? null : 'not_available');
            setLightStatus(null);
            setMusicStatus(nextRoom.hasMusic ? null : 'not_available');
            setChecklistValues({});
            setCurrentRoomId(nextRoom.id);
            if (typeof window !== 'undefined') {
              window.history.replaceState(null, '', `/security/patrol/room/${nextRoom.id}`);
            }
          } else {
            // Determine dynamic floor order respecting database sortOrder
            let floorsToOrder: any[] = [];
            try {
              const cachedRaw = localStorage.getItem('cached-active-session');
              if (cachedRaw) {
                const parsedSess = JSON.parse(cachedRaw);
                if (Array.isArray(parsedSess.sessionFloors) && parsedSess.sessionFloors.length > 0) {
                  floorsToOrder = parsedSess.sessionFloors.map((sf: any) => ({
                    id: sf.floorId || sf.id,
                    code: sf.floorCodeSnapshot || sf.floor?.code || '',
                    name: sf.floorNameSnapshot || sf.floor?.name || '',
                    sortOrder: typeof sf.floor?.sortOrder === 'number' ? sf.floor.sortOrder : (typeof sf.sortOrder === 'number' ? sf.sortOrder : 999),
                  }));
                }
              }
            } catch {}

            if (floorsToOrder.length === 0) {
              const cFloors = await getCachedFloors().catch(() => []);
              if (cFloors.length > 0) {
                floorsToOrder = cFloors;
              } else {
                floorsToOrder = floors;
              }
            }

            const getSortVal = (fl: any) => {
              if (typeof fl.sortOrder === 'number' && !isNaN(fl.sortOrder)) return fl.sortOrder;
              const c = String(fl.code || '').toUpperCase();
              if (c.includes('SB') || c.includes('SEMI')) return 0;
              const m = c.match(/\d+/);
              return m ? parseInt(m[0], 10) : 999;
            };

            const empIdForRoute = currentUser?.employeeId || 'guest';
            const savedReversed = typeof window !== 'undefined'
              ? (localStorage.getItem(`patrol-reversed-${empIdForRoute}`) ?? localStorage.getItem('patrol-reversed'))
              : null;
            const isReversed = savedReversed === 'true';
            const sortedFloors = [...floorsToOrder].sort((a, b) => isReversed ? getSortVal(b) - getSortVal(a) : getSortVal(a) - getSortVal(b));
            const currentFloorCode = (floor?.code || '').toUpperCase();
            const currentIdx = sortedFloors.findIndex(f => f.id === room.floorId || (currentFloorCode && String(f.code || '').toUpperCase() === currentFloorCode));

            const isOtherFloorDone = (fl: any): boolean => {
              if (!fl) return true;
              const flCode = String(fl.code || '').toUpperCase().trim();
              const sf = currentSession.sessionFloors?.find((s: any) =>
                s.floorId === fl.id ||
                String(s.floorCodeSnapshot || s.floor?.code || '').toUpperCase().trim() === flCode
              );
              if (!sf) return false;
              if (sf.status === 'completed') return true;
              const flRooms = getRoomsByFloor(fl.id || flCode);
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

            const isRequireQr = settings.require_qr !== 'false';
            const qrScanMode = settings.qr_scan_mode || 'session';

            let thisFloorHasQr = false;
            let sessionAlreadyHasQr = hasSessionQr;

            try {
              const cached = localStorage.getItem('cached-active-session');
              if (cached) {
                const sess = JSON.parse(cached);
                const targetCode = floor ? floor.code : room.floorId;
                const sf = sess.sessionFloors?.find((f: any) => 
                  f.floorCodeSnapshot === targetCode || f.floorId === room.floorId || f.floor?.code === targetCode
                );
                if (sf?.qrValidated) {
                  thisFloorHasQr = true;
                }
                if (sess.sessionFloors?.some((sfItem: any) => sfItem.qrValidated)) {
                  sessionAlreadyHasQr = true;
                }
              }
            } catch {}

            // Also check offlineQrs
            const floorCodeClean = String(floor?.code || room.floorId || '').replace(/^floor-/, '').replace(/^sf-/, '').toUpperCase().trim();
            if (offlineQrs.some((q: any) => {
              const qCode = String(q.floorCode || '').toUpperCase().trim();
              return (floorCodeClean && qCode === floorCodeClean) ||
                q.sessionFloorId === room.floorId ||
                q.sessionFloorId === `sf-${floorCodeClean.toLowerCase()}`;
            })) {
              thisFloorHasQr = true;
            }

            const isFloorQrSatisfied = !isRequireQr || (
              qrScanMode === 'per_floor' ? thisFloorHasQr : (thisFloorHasQr || sessionAlreadyHasQr)
            );

            // Mark floor completed in cached session
            try {
              const cached = localStorage.getItem('cached-active-session');
              if (cached) {
                const sess = JSON.parse(cached);
                if (Array.isArray(sess.sessionFloors)) {
                  const targetCode = floor ? floor.code : room.floorId;
                  const sf = sess.sessionFloors.find((f: any) => 
                    f.floorCodeSnapshot === targetCode || f.floorId === room.floorId || f.floor?.code === targetCode
                  );
                  if (sf) {
                    if (isFloorQrSatisfied) {
                      sf.status = 'completed';
                      sf.completedAt = new Date().toISOString();
                    }
                    localStorage.setItem('cached-active-session', JSON.stringify(sess));
                  }
                }
              }
            } catch {}

            let targetUrl = '';
            if (isFloorQrSatisfied) {
              // Physical presence verified according to active rule! Directly continue to next floor or summary!
              targetUrl = nextFloor ? `/security/patrol/floor/${nextFloor.id}` : '/security/patrol/summary';
            } else {
              // QR verification required before continuing
              const floorTarget = floor ? floor.id : room.floorId;
              targetUrl = `/security/patrol/floor/${floorTarget}/qr-scan`;
            }

            window.location.href = targetUrl;
          }
        } catch (navErr: any) {
          console.error('Navigation error after submit:', navErr);
          reportClientError({
            message: navErr?.message || 'Error navigasi setelah simpan ruangan',
            stack: navErr?.stack,
            url: window.location.href,
          });
          const floorTarget = floor ? floor.id : room.floorId;
          const targetUrl = hasSessionQr ? '/security/patrol' : `/security/patrol/floor/${floorTarget}/qr-scan`;
          window.location.href = targetUrl;
        }
      }, 1000);
    } catch (submitErr: any) {
      console.error('Submit room check error:', submitErr);
      reportClientError({
        message: submitErr?.message || 'Gagal menyimpan pemeriksaan ruangan',
        stack: submitErr?.stack || null,
        url: window.location.href,
        details: { roomId: room.id, roomCode: room.code },
      });
      alert('Terjadi kendala saat menyimpan pemeriksaan. Silakan coba kembali.');
    }
  };

  if (showSuccess) {
    return (
      <div className="page-content">
        <div className={styles.successScreen}>
          <div className={styles.successIcon}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>
          <h2 className={styles.successTitle}>Tersimpan!</h2>
          <p className={styles.successText}>{room.name} berhasil diperiksa</p>
          <div className={styles.successMeta}>
            {syncMode === 'online' ? (
              <span className="sync-indicator sync-synced">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                Tersinkronisasi
              </span>
            ) : (
              <span className="sync-indicator sync-pending" style={{ background: 'var(--color-warning-50)', color: 'var(--color-warning-700)', borderColor: 'var(--color-warning-200)', display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '4px 10px', borderRadius: 'var(--radius-full)', fontSize: '11px', fontWeight: 'bold' }}>
                📱 Tersimpan Lokal (Offline)
              </span>
            )}
          </div>
        </div>
      </div>
    );
  }

  // If all rooms on the floor have already been completed, display celebratory floor completion view
  if (isFloorFullyChecked) {
    return (
      <div className="page-content" style={{ paddingBottom: '96px' }}>
        {/* Header */}
        <div className={styles.header}>
          <div className={styles.headerLeft}>
            <button
              className={styles.backBtn}
              onClick={() => {
                const targetUrl = `/security/patrol/floor/${floor?.id || room.floorId}`;
                window.location.href = targetUrl;
              }}
              aria-label="Kembali"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
            <div className={styles.headerInfo}>
              <div className={styles.roomTitleRow}>
                <h1 className={styles.roomName}>{floor?.name || 'Lantai Selesai'}</h1>
              </div>
              <span className={styles.headerFloor}>{activeFloorRooms.length} Ruangan Selesai Diperiksa</span>
            </div>
          </div>
          <span className="badge badge-success badge-lg" style={{ fontWeight: 800 }}>
            {activeFloorRooms.length}/{activeFloorRooms.length} Selesai ✓
          </span>
        </div>

        {/* Full progress bar */}
        <div className={styles.progressBar} style={{ marginBottom: '1.5rem' }}>
          <div className={styles.progressFill} style={{ width: '100%', background: 'var(--color-success-500, #10b981)' }} />
        </div>

        {/* Modern Celebration Card */}
        <div className="card animate-scale-in" style={{ textAlign: 'center', padding: '2rem 1.25rem', borderRadius: '16px', background: '#fff', border: '1px solid var(--color-neutral-200)', boxShadow: '0 4px 16px rgba(0,0,0,0.06)' }}>
          <div style={{
            width: '68px',
            height: '68px',
            borderRadius: '50%',
            background: 'var(--color-success-50, #ecfdf5)',
            border: '2px solid var(--color-success-300, #a7f3d0)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            margin: '0 auto 1rem',
            color: 'var(--color-success-600, #059669)',
          }}>
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>

          <h2 style={{ fontSize: '20px', fontWeight: 800, color: 'var(--text-primary)', marginBottom: '8px' }}>
            Seluruh Ruangan Selesai!
          </h2>
          <p style={{ fontSize: '13.5px', color: 'var(--text-secondary)', lineHeight: 1.5, marginBottom: '1.5rem', maxWidth: '360px', marginInline: 'auto' }}>
            Semua {activeFloorRooms.length} ruangan di <strong>{floor?.name || 'lantai ini'}</strong> telah selesai diperiksa.
          </p>

          <div style={{
            background: 'var(--color-primary-50, #eff6ff)',
            border: '1px solid var(--color-primary-200, #bfdbfe)',
            borderRadius: '12px',
            padding: '1rem',
            marginBottom: '1.5rem',
            textAlign: 'left',
          }}>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
              <span style={{ fontSize: '22px', lineHeight: 1 }}>📷</span>
              <div>
                <div style={{ fontWeight: 700, fontSize: '14px', color: 'var(--color-primary-900, #1e3a8a)', marginBottom: '4px' }}>
                  Langkah Terakhir: Scan QR Lantai
                </div>
                <div style={{ fontSize: '12px', color: 'var(--color-primary-700, #1d4ed8)', lineHeight: 1.4 }}>
                  Scan stiker QR fisik yang tertempel di dinding lantai ini untuk memvalidasi dan menyelesaikan patroli lantai.
                </div>
              </div>
            </div>
          </div>

          <button
            className="btn btn-success btn-xl"
            style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', fontWeight: 800, fontSize: '16px', padding: '14px 20px', borderRadius: '12px', marginBottom: '10px' }}
            onClick={() => {
              const targetUrl = `/security/patrol/floor/${floor?.id || room.floorId}/qr-scan`;
              window.location.href = targetUrl;
            }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <rect x="3" y="3" width="7" height="7" />
              <rect x="14" y="3" width="7" height="7" />
              <rect x="14" y="14" width="7" height="7" />
              <rect x="3" y="14" width="7" height="7" />
            </svg>
            Scan QR Lantai Sekarang →
          </button>

          <button
            className="btn btn-ghost btn-sm"
            style={{ width: '100%', color: 'var(--text-secondary)', fontWeight: 600 }}
            onClick={() => {
              if (typeof window !== 'undefined' && window.history.length > 1) {
                router.back();
              } else {
                const targetUrl = `/security/patrol/floor/${floor?.id || room.floorId}`;
                router.push(targetUrl);
              }
            }}
          >
            Lihat Ringkasan Ruangan Lantai
          </button>
        </div>
      </div>
    );
  }

  const currentRoomIndex = activeFloorRooms.findIndex((r: any) => 
    String(r.id).toLowerCase() === String(room?.id || '').toLowerCase() || 
    String(r.code).toUpperCase() === String(room?.code || '').toUpperCase()
  );
  const totalRoomsCount = Math.max(1, activeFloorRooms.length);
  const currentRoomOrder = currentRoomIndex !== -1 ? currentRoomIndex + 1 : 1;
  const displayRoomOrder = Math.min(Math.max(1, currentRoomOrder), totalRoomsCount);
  const isCurrentRoomAlreadyChecked = isRoomChecked(room, sessionFloor?.patrolChecks, offlineChecks, currentSession?.id);

  return (
    <div className="page-content" style={{ paddingBottom: '32px' }}>
      <div className={styles.inspectionContainer}>
        {/* Header */}
        <div className={styles.header}>
          <div className={styles.headerLeft}>
            <button
              className={styles.backBtn}
              onClick={() => {
                const targetUrl = `/security/patrol/floor/${floor?.id || room.floorId}`;
                window.location.href = targetUrl;
              }}
              aria-label="Kembali"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
            <div className={styles.headerInfo}>
              <div className={styles.roomTitleRow}>
                <h1 className={styles.roomName}>{room.name}</h1>
                <span className={styles.roomCodeBadge}>{room.code}</span>
              </div>
              <span className={styles.headerFloor}>{floor?.name}</span>
            </div>
          </div>
          <span className={styles.stepBadge}>
            {displayRoomOrder}/{totalRoomsCount}
          </span>
        </div>

        {/* Slim progress bar */}
        <div className={styles.progressBar}>
          <div
            className={styles.progressFill}
            style={{ width: `${Math.min(100, Math.round((checked / totalRoomsCount) * 100))}%` }}
          />
        </div>

        {/* Already Checked Notice */}
        {isCurrentRoomAlreadyChecked && (
          <div style={{
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            borderRadius: '12px',
            padding: '10px 14px',
            marginBottom: '12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '18px', color: '#059669', lineHeight: 1 }}>✓</span>
              <div>
                <div style={{ fontSize: '12.5px', fontWeight: 800, color: '#065f46' }}>
                  Ruangan Ini Sudah Diperiksa
                </div>
                <div style={{ fontSize: '11px', color: '#047857' }}>
                  {isFloorFullyChecked ? 'Seluruh ruangan di lantai ini telah selesai!' : 'Data tersimpan. Anda dapat memperbarui jika perlu.'}
                </div>
              </div>
            </div>
            {isFloorFullyChecked && (
              hasSessionQr ? (
                <button
                  type="button"
                  style={{
                    background: '#059669',
                    color: '#ffffff',
                    border: 'none',
                    fontSize: '11px',
                    fontWeight: 800,
                    whiteSpace: 'nowrap',
                    padding: '6px 12px',
                    borderRadius: '8px',
                    cursor: 'pointer'
                  }}
                  onClick={() => {
                    window.location.href = '/security/patrol';
                  }}
                >
                  Lantai Selesai ✓ →
                </button>
              ) : (
                <button
                  type="button"
                  style={{
                    background: '#059669',
                    color: '#ffffff',
                    border: 'none',
                    fontSize: '11px',
                    fontWeight: 800,
                    whiteSpace: 'nowrap',
                    padding: '6px 12px',
                    borderRadius: '8px',
                    cursor: 'pointer'
                  }}
                  onClick={() => {
                    window.location.href = `/security/patrol/floor/${floor?.id || room.floorId}/qr-scan`;
                  }}
                >
                  Scan QR →
                </button>
              )
            )}
          </div>
        )}

        {/* Modern Photo Card */}
        <div className={styles.photoCard}>
          <div className={styles.photoCardContent}>
            <div
              className={`${styles.photoTrigger} ${photo ? styles.hasPhoto : ''}`}
              onClick={() => setIsCapturing(true)}
              title="Ambil Foto"
              role="button"
            >
              {photo ? (
                <img src={photo} alt="Foto Bukti" />
              ) : (
                <>
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                  <span style={{ fontSize: '10px', fontWeight: '800' }}>FOTO</span>
                </>
              )}
            </div>
            <div className={styles.photoGuideBox}>
              <div className={styles.photoGuideTitle}>Foto Bukti Pemeriksaan</div>
              <p className={styles.photoGuideText}>{room.photoGuide || `Foto area ${room.name}`}</p>
              <div className={styles.photoActionRow}>
                {photo ? (
                  <>
                    <span className={styles.photoStatusBadge}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                      Foto Tersimpan
                    </span>
                    <button
                      type="button"
                      className={styles.photoRetakeBtn}
                      onClick={() => setIsCapturing(true)}
                    >
                      Ulang Foto
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={styles.photoRequiredBadge}
                    onClick={() => setIsCapturing(true)}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <circle cx="12" cy="12" r="10" />
                      <line x1="12" y1="8" x2="12" y2="12" />
                      <line x1="12" y1="16" x2="12.01" y2="16" />
                    </svg>
                    Wajib Ambil Foto
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {isCapturing && (
          <CameraCapture
            onCapture={(file, preview) => {
              setPhoto(preview);
              setPhotoFile(file);
              setIsCapturing(false);
            }}
            onCancel={() => setIsCapturing(false)}
            roomName={room.name}
            officerName="Petugas Security"
          />
        )}

        {/* Dynamic Utilities Grid (AC, Lampu, Music, & other checklist items) */}
        <div className={styles.utilitiesGrid}>
          {gridItems.map(item => {
            const lower = item.toLowerCase();
            if (lower.includes('ac')) {
              return (
                <div key={item} className={styles.utilityCard}>
                  <div className={styles.utilityLabel}>
                    <span>❄️ {item}</span>
                    {!room.hasAc && <span className={styles.noAcBadge}>TIDAK ADA</span>}
                  </div>
                  {!room.hasAc ? (
                    <div className={styles.noAcNotice}>
                      <span>Area ini tanpa AC</span>
                    </div>
                  ) : (
                    <div className={styles.btnGroupCompact}>
                      <button
                        type="button"
                        className={`${styles.btnCompact} ${acStatus === 'on' ? styles.activeOn : ''}`}
                        onClick={() => {
                          setAcStatus('on');
                          setChecklistValues(prev => ({ ...prev, [item]: 'on', AC: 'on' }));
                        }}
                      >
                        ON
                      </button>
                      <button
                        type="button"
                        className={`${styles.btnCompact} ${acStatus === 'off' ? styles.activeOff : ''}`}
                        onClick={() => {
                          setAcStatus('off');
                          setChecklistValues(prev => ({ ...prev, [item]: 'off', AC: 'off' }));
                        }}
                      >
                        OFF
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            if (lower.includes('lampu') || lower.includes('light')) {
              return (
                <div key={item} className={styles.utilityCard}>
                  <div className={styles.utilityLabel}>
                    <span>💡 {item}</span>
                    {!room.hasLight && <span className={styles.noAcBadge}>TIDAK ADA</span>}
                  </div>
                  <div className={styles.btnGroupCompact}>
                    <button
                      type="button"
                      className={`${styles.btnCompact} ${lightStatus === 'on' ? styles.activeOn : ''}`}
                      onClick={() => {
                        setLightStatus('on');
                        setChecklistValues(prev => ({ ...prev, [item]: 'on', Lampu: 'on' }));
                      }}
                    >
                      ON
                    </button>
                    <button
                      type="button"
                      className={`${styles.btnCompact} ${lightStatus === 'off' ? styles.activeOff : ''}`}
                      onClick={() => {
                        setLightStatus('off');
                        setChecklistValues(prev => ({ ...prev, [item]: 'off', Lampu: 'off' }));
                      }}
                    >
                      OFF
                    </button>
                  </div>
                </div>
              );
            }

            if (lower.includes('music') || lower.includes('musik')) {
              return (
                <div key={item} className={styles.utilityCard}>
                  <div className={styles.utilityLabel}>
                    <span>🎵 {item}</span>
                    {!room.hasMusic && <span className={styles.noAcBadge}>TIDAK ADA</span>}
                  </div>
                  {!room.hasMusic ? (
                    <div className={styles.noAcNotice}>
                      <span>Area ini tanpa Music Gedung</span>
                    </div>
                  ) : (
                    <div className={styles.btnGroupCompact}>
                      <button
                        type="button"
                        className={`${styles.btnCompact} ${musicStatus === 'on' ? styles.activeOn : ''}`}
                        onClick={() => {
                          setMusicStatus('on');
                          setChecklistValues(prev => ({ ...prev, [item]: 'on', Music: 'on', music: 'on' }));
                        }}
                      >
                        ON
                      </button>
                      <button
                        type="button"
                        className={`${styles.btnCompact} ${musicStatus === 'off' ? styles.activeOff : ''}`}
                        onClick={() => {
                          setMusicStatus('off');
                          setChecklistValues(prev => ({ ...prev, [item]: 'off', Music: 'off', music: 'off' }));
                        }}
                      >
                        OFF
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            const isCond = isConditionItem(item);
            const val = checklistValues[item];
            return (
              <div key={item} className={styles.utilityCard}>
                <div className={styles.utilityLabel}>
                  <span>{getItemIcon(item)} {item}</span>
                </div>
                {isCond ? (
                  <div className={styles.btnGroupCompact}>
                    <button
                      type="button"
                      className={`${styles.btnCompact} ${val === 'normal' ? styles.activeOn : ''}`}
                      onClick={() => setChecklistValues(prev => ({ ...prev, [item]: 'normal' }))}
                    >
                      NORMAL
                    </button>
                    <button
                      type="button"
                      className={`${styles.btnCompact} ${val === 'kendala' ? styles.activeOff : ''}`}
                      onClick={() => setChecklistValues(prev => ({ ...prev, [item]: 'kendala' }))}
                    >
                      KENDALA
                    </button>
                  </div>
                ) : (
                  <div className={styles.btnGroupCompact}>
                    <button
                      type="button"
                      className={`${styles.btnCompact} ${val === 'on' ? styles.activeOn : ''}`}
                      onClick={() => setChecklistValues(prev => ({ ...prev, [item]: 'on' }))}
                    >
                      ON
                    </button>
                    <button
                      type="button"
                      className={`${styles.btnCompact} ${val === 'off' ? styles.activeOff : ''}`}
                      onClick={() => setChecklistValues(prev => ({ ...prev, [item]: 'off' }))}
                    >
                      OFF
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Condition Card */}
        <div className={styles.conditionCard}>
          <div className={styles.conditionLabel}>🛡️ Status Keamanan & Fasilitas</div>
          <div className={styles.conditionToggle}>
            <button
              type="button"
              className={`${styles.conditionBtn} ${condition === 'normal' ? styles.activeNormal : ''}`}
              onClick={() => {
                setCondition('normal');
                setFindingCategory(null);
                setFindingDescription('');
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                <polyline points="22 4 12 14.01 9 11.01" />
              </svg>
              AMAN / NORMAL
            </button>
            <button
              type="button"
              className={`${styles.conditionBtn} ${condition === 'finding' ? styles.activeFinding : ''}`}
              onClick={() => setCondition('finding')}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              ADA TEMUAN
            </button>
          </div>

          {/* Optional remarks for normal */}
          {condition === 'normal' && (
            <div className={styles.remarksBox}>
              <div className={styles.remarksHeader}>
                <span className={styles.remarksLabel}>Catatan Tambahan (Opsional)</span>
                <button
                  type="button"
                  onClick={() => toggleSpeechRecognition('remarks')}
                  className={`${styles.voiceBtn} ${isRecordingRemarks ? styles.voiceBtnActive : styles.voiceBtnNormal}`}
                  title={isRecordingRemarks ? 'Klik untuk berhenti merekam' : 'Klik untuk rekam suara'}
                >
                  🎙️ {isRecordingRemarks ? 'Berhenti' : 'Suara'}
                </button>
              </div>
              {speechError && <p style={{ fontSize: '11px', color: 'var(--color-danger-600)', margin: '0 0 6px' }}>{speechError}</p>}
              <input
                className={styles.remarksInput}
                placeholder="Keterangan tambahan jika ada..."
                value={remarks}
                onChange={(e) => setRemarks(e.target.value)}
                id="input-remarks"
              />
            </div>
          )}
        </div>

        {/* Finding Form */}
        {condition === 'finding' && (
          <div className={styles.findingSection}>
            <div style={{ fontSize: '12px', fontWeight: '800', color: '#b91c1c', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span>⚠️</span> KATEGORI TEMUAN *
            </div>
            <div className={styles.categoryGrid}>
              {(Object.entries(findingCategoryLabels) as [FindingCategory, string][]).map(([key, label]) => (
                <button
                  key={key}
                  className={`${styles.categoryBtn} ${findingCategory === key ? styles.categoryActive : ''}`}
                  onClick={() => setFindingCategory(key)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '10px 0 6px 0' }}>
              <span style={{ fontSize: '12px', fontWeight: '800', color: '#b91c1c' }}>DESKRIPSI TEMUAN *</span>
              <button
                type="button"
                onClick={() => toggleSpeechRecognition('finding')}
                className={`${styles.voiceBtn} ${isRecordingFinding ? styles.voiceBtnActive : styles.voiceBtnNormal}`}
                title={isRecordingFinding ? 'Klik untuk berhenti merekam' : 'Klik untuk rekam suara'}
              >
                🎙️ {isRecordingFinding ? 'Berhenti' : 'Suara'}
              </button>
            </div>
            {speechError && <p style={{ fontSize: '11px', color: 'var(--color-danger-600)', margin: '0 0 6px' }}>{speechError}</p>}
            <textarea
              className={styles.findingTextarea}
              placeholder="Jelaskan detail kondisi temuan yang ditemukan..."
              value={findingDescription}
              onChange={(e) => setFindingDescription(e.target.value)}
              rows={3}
              id="input-finding-description"
            />
          </div>
        )}

        {/* Submit Button */}
        <div className={styles.submitSection}>
          <button
            className={`${styles.submitBtn} ${!canSubmit() ? styles.btnDisabled : ''}`}
            onClick={handleSubmit}
            disabled={!canSubmit()}
            id="btn-save-next"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <polyline points="20 6 9 17 4 12" />
            </svg>
            SIMPAN & LANJUT
          </button>
          {!canSubmit() && (
            <div className={styles.submitHint}>
              <span className={styles.submitHintWarn}>
                {!photo ? '⚠️ Ambil foto bukti terlebih dahulu' :
                 (room.hasAc && !acStatus) ? '⚠️ Pilih status AC (ON / OFF)' :
                 (room.hasLight && !lightStatus) ? '⚠️ Pilih status lampu (ON / OFF)' :
                 (room.hasMusic && (!musicStatus || musicStatus === 'not_available')) ? '⚠️ Pilih status Music Gedung (ON / OFF)' :
                 missingItem ? `⚠️ Pilih status ${missingItem} (${isConditionItem(missingItem) ? 'NORMAL / KENDALA' : 'ON / OFF'})` :
                 !condition ? '⚠️ Pilih status (Aman / Ada Temuan)' :
                 (condition === 'finding' && !findingCategory) ? '⚠️ Pilih kategori temuan' :
                 (condition === 'finding' && !findingDescription.trim()) ? '⚠️ Tulis deskripsi temuan' :
                 ''}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
