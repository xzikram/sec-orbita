'use client';

// Resilient client-side auto-draft & active screen persistence for Security Patrol.
// Protects officers against losing unsaved room photos/checklists or active floor/room position
// when switching to WhatsApp, Phone, Camera, HT Digital, or any other app (even if Android/iOS kills the tab for RAM).

const DRAFT_DB_NAME = 'jec_patrol_draft_db';
const DRAFT_DB_VERSION = 1;
const STORE_ROOM_PHOTOS = 'room_draft_photos';

const DRAFT_META_PREFIX = 'patrol-room-draft:';
const ACTIVE_VIEW_PREFIX = 'patrol-active-view:';
const BOOT_SESSION_KEY = 'sec-patrol-tab-booted';

// Drafts expire automatically after 6 hours so stale state never lingers across shifts
const MAX_DRAFT_AGE_MS = 6 * 60 * 60 * 1000;
const MAX_COLD_RESUME_AGE_MS = 3 * 60 * 60 * 1000;

export interface RoomDraftMeta {
  sessionId: string;
  floorId: string;
  floorCode: string;
  roomId: string;
  roomCode: string;
  roomName?: string;
  acStatus: 'on' | 'off' | 'not_available' | null;
  lightStatus: 'on' | 'off' | 'not_available' | null;
  musicStatus: 'on' | 'off' | 'not_available' | null;
  checklistValues: Record<string, string>;
  condition: 'normal' | 'finding' | null;
  remarks: string;
  findingCategory: string | null;
  findingDescription: string;
  hasPhoto: boolean;
  updatedAt: number;
}

export interface RoomDraftFull extends RoomDraftMeta {
  photo: string | null;
}

export interface ActivePatrolViewState {
  sessionId: string;
  floorUrl: string;
  floorId: string;
  floorCode: string;
  floorName?: string;
  activeModal: 'room' | 'qr' | 'floor';
  roomId?: string | null;
  roomCode?: string | null;
  roomName?: string | null;
  updatedAt: number;
}

export function resolveCurrentOfficerDraftKey(explicitUser?: { id?: string; employeeId?: string } | null): string {
  if (explicitUser?.employeeId) return String(explicitUser.employeeId).trim();
  if (explicitUser?.id) return String(explicitUser.id).trim();
  if (typeof window !== 'undefined') {
    try {
      const raw = localStorage.getItem('cached-user');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.employeeId) return String(parsed.employeeId).trim();
        if (parsed?.id) return String(parsed.id).trim();
      }
    } catch {}
  }
  return 'officer';
}

function isPlaceholderSessionId(id?: string | null): boolean {
  if (!id) return true;
  const s = String(id);
  return s === 'session-active' || s.startsWith('offline-sess-') || s.startsWith('session-offline-');
}

export function isCompatiblePatrolSession(savedSessionId?: string | null, activeSessionId?: string | null): boolean {
  if (!savedSessionId || !activeSessionId) return true;
  if (savedSessionId === activeSessionId) return true;
  // Allow seamless continuity if an offline placeholder session ID was synced into a server UUID while switching apps
  if (isPlaceholderSessionId(savedSessionId) || isPlaceholderSessionId(activeSessionId)) {
    return true;
  }
  return false;
}

function openDraftDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Draft IndexedDB timeout'));
      }
    }, 2500);

    const req = indexedDB.open(DRAFT_DB_NAME, DRAFT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ROOM_PHOTOS)) {
        db.createObjectStore(STORE_ROOM_PHOTOS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(req.result);
      }
    };
    req.onerror = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(req.error);
      }
    };
  });
}

function makeRoomDraftKey(userKey: string, roomCode: string): string {
  return `${DRAFT_META_PREFIX}${userKey}:${String(roomCode || '').toUpperCase().trim()}`;
}

function makePhotoStoreKey(userKey: string, roomCode: string): string {
  return `photo:${userKey}:${String(roomCode || '').toUpperCase().trim()}`;
}

async function saveDraftPhoto(photoKey: string, photoBase64: string | null): Promise<void> {
  if (typeof window === 'undefined') return;
  if (!photoBase64) {
    await deleteDraftPhoto(photoKey);
    return;
  }

  try {
    const db = await openDraftDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_ROOM_PHOTOS, 'readwrite');
      tx.objectStore(STORE_ROOM_PHOTOS).put({
        id: photoKey,
        photoBase64,
        updatedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    try { sessionStorage.removeItem(photoKey); } catch {}
    return;
  } catch {
    // Fallback to sessionStorage if IndexedDB is restricted
    try {
      sessionStorage.setItem(photoKey, photoBase64);
    } catch {}
  }
}

async function loadDraftPhoto(photoKey: string): Promise<string | null> {
  if (typeof window === 'undefined') return null;

  try {
    const db = await openDraftDB();
    const record = await new Promise<any>((resolve, reject) => {
      const tx = db.transaction(STORE_ROOM_PHOTOS, 'readonly');
      const req = tx.objectStore(STORE_ROOM_PHOTOS).get(photoKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (record?.photoBase64) return record.photoBase64;
  } catch {}

  try {
    return sessionStorage.getItem(photoKey);
  } catch {
    return null;
  }
}

async function deleteDraftPhoto(photoKey: string): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.removeItem(photoKey);
  } catch {}
  try {
    const db = await openDraftDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_ROOM_PHOTOS, 'readwrite');
      tx.objectStore(STORE_ROOM_PHOTOS).delete(photoKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {}
}

export function hasMeaningfulDraftInput(
  draft: {
    photo?: string | null;
    hasPhoto?: boolean;
    acStatus?: string | null;
    lightStatus?: string | null;
    musicStatus?: string | null;
    checklistValues?: Record<string, string>;
    condition?: string | null;
    remarks?: string;
    findingCategory?: string | null;
    findingDescription?: string;
  },
  room?: { hasAc?: boolean; hasMusic?: boolean } | null
): boolean {
  if (draft.photo || draft.hasPhoto) return true;
  if (draft.remarks && draft.remarks.trim().length > 0) return true;
  if (draft.condition) return true;
  if (draft.findingCategory || (draft.findingDescription && draft.findingDescription.trim().length > 0)) return true;
  if (draft.lightStatus) return true;
  if (room?.hasAc !== false && draft.acStatus && draft.acStatus !== 'not_available') return true;
  if (room?.hasMusic && draft.musicStatus && draft.musicStatus !== 'not_available') return true;
  if (draft.checklistValues && Object.keys(draft.checklistValues).length > 0) return true;
  return false;
}

export async function saveRoomDraft(
  userKey: string,
  input: Omit<RoomDraftMeta, 'hasPhoto' | 'updatedAt'> & { photo: string | null },
  roomFlags?: { hasAc?: boolean; hasMusic?: boolean }
): Promise<void> {
  if (typeof window === 'undefined' || !input.roomCode) return;

  const metaKey = makeRoomDraftKey(userKey, input.roomCode);
  const photoKey = makePhotoStoreKey(userKey, input.roomCode);

  if (!hasMeaningfulDraftInput(input, roomFlags)) {
    try { localStorage.removeItem(metaKey); } catch {}
    await deleteDraftPhoto(photoKey);
    return;
  }

  const meta: RoomDraftMeta = {
    sessionId: input.sessionId || 'session-active',
    floorId: input.floorId || '',
    floorCode: input.floorCode || '',
    roomId: input.roomId,
    roomCode: input.roomCode,
    roomName: input.roomName,
    acStatus: input.acStatus,
    lightStatus: input.lightStatus,
    musicStatus: input.musicStatus,
    checklistValues: input.checklistValues || {},
    condition: input.condition,
    remarks: input.remarks || '',
    findingCategory: input.findingCategory,
    findingDescription: input.findingDescription || '',
    hasPhoto: Boolean(input.photo),
    updatedAt: Date.now(),
  };

  try {
    localStorage.setItem(metaKey, JSON.stringify(meta));
  } catch {}

  if (input.photo) {
    await saveDraftPhoto(photoKey, input.photo);
  } else {
    await deleteDraftPhoto(photoKey);
  }
}

export async function loadRoomDraft(
  userKey: string,
  roomCode: string,
  activeSessionId?: string | null
): Promise<RoomDraftFull | null> {
  if (typeof window === 'undefined' || !roomCode) return null;

  const metaKey = makeRoomDraftKey(userKey, roomCode);
  const photoKey = makePhotoStoreKey(userKey, roomCode);

  try {
    const raw = localStorage.getItem(metaKey);
    if (!raw) return null;

    const meta = JSON.parse(raw) as RoomDraftMeta;
    if (!meta || !meta.updatedAt || Date.now() - meta.updatedAt > MAX_DRAFT_AGE_MS) {
      localStorage.removeItem(metaKey);
      await deleteDraftPhoto(photoKey);
      return null;
    }

    if (!isCompatiblePatrolSession(meta.sessionId, activeSessionId)) {
      localStorage.removeItem(metaKey);
      await deleteDraftPhoto(photoKey);
      return null;
    }

    const photo = meta.hasPhoto ? await loadDraftPhoto(photoKey) : null;
    return {
      ...meta,
      hasPhoto: Boolean(photo),
      photo,
    };
  } catch {
    return null;
  }
}

export async function clearRoomDraft(userKey: string, roomCode: string): Promise<void> {
  if (typeof window === 'undefined' || !roomCode) return;
  const metaKey = makeRoomDraftKey(userKey, roomCode);
  const photoKey = makePhotoStoreKey(userKey, roomCode);
  try {
    localStorage.removeItem(metaKey);
  } catch {}
  await deleteDraftPhoto(photoKey);
}

export function saveActivePatrolView(userKey: string, state: Omit<ActivePatrolViewState, 'updatedAt'>): void {
  if (typeof window === 'undefined') return;
  try {
    const payload: ActivePatrolViewState = {
      ...state,
      updatedAt: Date.now(),
    };
    localStorage.setItem(`${ACTIVE_VIEW_PREFIX}${userKey}`, JSON.stringify(payload));
  } catch {}
}

export function getActivePatrolView(
  userKey: string,
  activeSessionId?: string | null,
  maxAgeMs: number = MAX_DRAFT_AGE_MS
): ActivePatrolViewState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${ACTIVE_VIEW_PREFIX}${userKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ActivePatrolViewState;
    if (!parsed || !parsed.updatedAt || Date.now() - parsed.updatedAt > maxAgeMs) {
      localStorage.removeItem(`${ACTIVE_VIEW_PREFIX}${userKey}`);
      return null;
    }
    if (!isCompatiblePatrolSession(parsed.sessionId, activeSessionId)) {
      localStorage.removeItem(`${ACTIVE_VIEW_PREFIX}${userKey}`);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearActivePatrolView(userKey?: string): void {
  if (typeof window === 'undefined') return;
  try {
    const resolved = userKey || resolveCurrentOfficerDraftKey();
    localStorage.removeItem(`${ACTIVE_VIEW_PREFIX}${resolved}`);
  } catch {}
}

export async function clearAllPatrolDrafts(userKey?: string): Promise<void> {
  if (typeof window === 'undefined') return;
  const resolved = userKey || resolveCurrentOfficerDraftKey();

  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith(`${DRAFT_META_PREFIX}${resolved}:`) || k === `${ACTIVE_VIEW_PREFIX}${resolved}`) {
        toRemove.push(k);
      }
    }
    toRemove.forEach(k => localStorage.removeItem(k));
  } catch {}

  try {
    const db = await openDraftDB();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_ROOM_PHOTOS, 'readwrite');
      tx.objectStore(STORE_ROOM_PHOTOS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {}
}

/**
 * Detects whether this tab/PWA instance just cold-booted (e.g. OS killed background app while officer
 * opened WhatsApp/Phone/Camera and officer reopened SecPatrol from Home Screen icon).
 * Returns true ONLY once per tab/WebAPK lifecycle!
 */
export function consumeColdAppBootFlag(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (sessionStorage.getItem(BOOT_SESSION_KEY) === '1') {
      return false;
    }
    sessionStorage.setItem(BOOT_SESSION_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

export function markAppTabBooted(): void {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(BOOT_SESSION_KEY, '1');
  } catch {}
}

export { MAX_COLD_RESUME_AGE_MS };
