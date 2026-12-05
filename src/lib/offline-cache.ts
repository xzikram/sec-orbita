'use client';

import {
  cacheMasterPatrolData,
  getCachedFloors,
  getCachedRoomsByFloor,
  getCachedRoomById,
} from './db';
import {
  floors as fallbackFloors,
  getRoomsByFloor as getFallbackRoomsByFloor,
  getRoomById as getFallbackRoomById,
} from './dummy-data';
import { syncOfflineData } from './sync';

export interface PreDownloadResult {
  success: boolean;
  floorsCount: number;
  roomsCount: number;
  fromServer?: boolean;
  error?: string;
}

export const CATALOG_CACHE_VERSION = 'sec-patrol-v37';

let activeCatalogSync: Promise<PreDownloadResult> | null = null;

/**
 * Downloads and caches all active floors, rooms, checklists, schedules, and official QR tokens from server to IndexedDB.
 * Permanent Rule: Dashboard changes (added/edited/deactivated rooms by PJ/Admin) MUST automatically sync to HP,
 * while NEVER overwriting an existing IndexedDB catalog with static dummy-data if the network temporarily drops!
 */
export async function downloadPatrolPackage(): Promise<PreDownloadResult> {
  if (activeCatalogSync) return activeCatalogSync;

  activeCatalogSync = (async (): Promise<PreDownloadResult> => {
    try {
      let serverFloors: any[] | null = null;

      if (typeof navigator === 'undefined' || navigator.onLine) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          const floorsRes = await fetch('/api/floors', {
            cache: 'no-store',
            signal: controller.signal,
          }).catch(() => null);
          clearTimeout(timer);

          if (floorsRes && floorsRes.ok) {
            const parsed = await floorsRes.json();
            if (Array.isArray(parsed) && parsed.length > 0) {
              serverFloors = parsed;
            }
          }
        } catch {
          serverFloors = null;
        }
      }

      let floorsCount = 0;
      let roomsCount = 0;
      let fromServer = false;

      if (serverFloors) {
        // Fresh live master data from Dashboard/DB -> update IndexedDB and broadcast live event to all open pages!
        const res = await cacheMasterPatrolData(serverFloors);
        floorsCount = res.floorsCount;
        roomsCount = res.roomsCount;
        fromServer = true;

        const nowIso = new Date().toISOString();
        localStorage.setItem('offline-patrol-cache-time', nowIso);
        localStorage.setItem('patrol-catalog-version', CATALOG_CACHE_VERSION);

        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('patrol-catalog-updated', { detail: { floors: serverFloors } })
          );
        }
      } else {
        // Offline or network timeout: preserve existing IndexedDB master catalog if already populated!
        const existingFloors = await getCachedFloors();
        if (existingFloors && existingFloors.length > 0) {
          let existingRoomSum = 0;
          for (const ef of existingFloors) {
            const er = await getCachedRoomsByFloor(ef.code || ef.id);
            existingRoomSum += er.length;
          }
          if (existingRoomSum > 0) {
            floorsCount = existingFloors.length;
            roomsCount = existingRoomSum;
          }
        }

        // Only seed from static fallback catalog if IndexedDB is completely empty (brand-new offline device)
        if (floorsCount === 0 || roomsCount === 0) {
          const floorsWithFallbackRooms = fallbackFloors.map((f: any) => ({
            ...f,
            rooms: getFallbackRoomsByFloor(f.id),
          }));
          const seeded = await cacheMasterPatrolData(floorsWithFallbackRooms);
          floorsCount = seeded.floorsCount;
          roomsCount = seeded.roomsCount;
        }
      }

      // Pre-cache active patrol session, schedules, checklists & auth user when online
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);

          const [sessionsRes, meRes, checklistsRes, schedulesRes] = await Promise.all([
            fetch('/api/patrol/sessions?personal=true', { cache: 'no-store', signal: controller.signal }).catch(() => null),
            fetch('/api/auth/me', { cache: 'no-store', signal: controller.signal }).catch(() => null),
            fetch('/api/checklists', { cache: 'no-store', signal: controller.signal }).catch(() => null),
            fetch('/api/schedules', { cache: 'no-store', signal: controller.signal }).catch(() => null),
          ]);
          clearTimeout(timer);

          if (checklistsRes && checklistsRes.ok) {
            const checklistsData = await checklistsRes.json();
            if (Array.isArray(checklistsData)) {
              localStorage.setItem('cached-checklist-templates', JSON.stringify(checklistsData));
            }
          }

          if (schedulesRes && schedulesRes.ok) {
            const schedulesData = await schedulesRes.json();
            if (Array.isArray(schedulesData)) {
              localStorage.setItem('cached-schedules', JSON.stringify(schedulesData));
            }
          }

          let currentUserId: string | null = null;
          if (meRes && meRes.ok) {
            const meData = await meRes.json();
            if (meData?.user) {
              currentUserId = meData.user.id || null;
              localStorage.setItem('cached-user', JSON.stringify(meData.user));
            }
          }

          if (sessionsRes && sessionsRes.ok) {
            const sessions = await sessionsRes.json();
            if (Array.isArray(sessions)) {
              const active = sessions.find((s: any) => s.status === 'in_progress' && (!currentUserId || s.userId === currentUserId)) || null;
              if (active) {
                localStorage.setItem('cached-active-session', JSON.stringify(active));
              }
            }
          }
        } catch {
          // Non-critical if offline
        }
      }

      // Pre-cache core patrol shells into CacheStorage in background when online
      if (fromServer && serverFloors && typeof window !== 'undefined' && 'caches' in window && navigator.onLine) {
        try {
          const cache = await window.caches.open(CATALOG_CACHE_VERSION);
          const routesToPrecache = [
            '/security/dashboard',
            '/security/patrol',
            '/security/patrol/summary',
          ];

          serverFloors.forEach((f: any) => {
            if (f.id) {
              routesToPrecache.push(`/security/patrol/floor/${f.id}`);
            }
            if (f.code) {
              routesToPrecache.push(`/security/patrol/floor/${f.code.toLowerCase()}`);
            }
            if (Array.isArray(f.rooms) && f.rooms.length > 0 && f.rooms[0]?.id) {
              routesToPrecache.push(`/security/patrol/room/${f.rooms[0].id}`);
            }
          });

          Promise.allSettled(
            routesToPrecache.map(async (route) => {
              try {
                const res = await fetch(route, {
                  headers: { Accept: 'text/html' },
                  credentials: 'include',
                });
                if (res.ok && res.status === 200 && !res.redirected) {
                  await cache.put(route, res);
                }
              } catch { }
            })
          ).catch(() => { });
        } catch { }
      }

      return {
        success: true,
        floorsCount,
        roomsCount,
        fromServer,
      };
    } catch (err: any) {
      return {
        success: false,
        floorsCount: 0,
        roomsCount: 0,
        error: err?.message || 'Gagal menyiapkan data offline',
      };
    } finally {
      activeCatalogSync = null;
    }
  })();

  return activeCatalogSync;
}

/**
 * Ensures the device always syncs the latest rooms, floors, and checklists from Dashboard whenever online.
 * Uses a fast 15-second freshness window so edits made by PJ/Admin appear practically immediately on HP!
 */
export async function ensureFreshPatrolCatalog(force: boolean = false): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    const currentVer = localStorage.getItem('patrol-catalog-version');
    const lastCacheTime = localStorage.getItem('offline-patrol-cache-time');
    const isStale = !lastCacheTime || (Date.now() - new Date(lastCacheTime).getTime() > 15 * 1000);

    if (force || currentVer !== CATALOG_CACHE_VERSION || (navigator.onLine && isStale)) {
      await downloadPatrolPackage();
    }
  } catch (err) {
    console.warn('[OfflineCache] ensureFreshPatrolCatalog notice:', err);
  }
}

export async function getResilientRoomsForFloor(floorIdOrCode: string): Promise<any[]> {
  try {
    if (typeof window !== 'undefined' && navigator.onLine) {
      ensureFreshPatrolCatalog().catch(() => { });
    }
    const cached = await getCachedRoomsByFloor(floorIdOrCode);
    if (cached && cached.length > 0) return cached.filter((r: any) => r.isActive !== false);
  } catch { }

  return getFallbackRoomsByFloor(floorIdOrCode);
}

export async function getResilientRoomById(roomId: string): Promise<any | null> {
  try {
    const cached = await getCachedRoomById(roomId);
    if (cached) return cached;
  } catch { }

  return getFallbackRoomById(roomId);
}

/**
 * Safely refreshes application cache & Service Worker WITHOUT deleting:
 * 1. Unsynced offline patrol checks/photos/findings (flushes them first if online!),
 * 2. Active patrol session in progress,
 * 3. Any officer's personal patrol route order (`patrol-order-*`, `patrol-reversed*`).
 */
export async function clearApplicationCacheAndReload(redirectUrl: string = '/security/dashboard'): Promise<void> {
  if (typeof window === 'undefined') return;

  try {
    // 1. Flush any pending offline patrol data first if online so zero inspections are lost!
    if (navigator.onLine) {
      await syncOfflineData().catch(() => { });
    }

    // 2. Delete browser CacheStorage (HTML/JS shell caches only)
    if ('caches' in window) {
      const cacheNames = await caches.keys();
      await Promise.all(cacheNames.map(name => caches.delete(name)));
    }

    // 3. Notify Service Worker controller to clear caches & skip waiting
    if (navigator.serviceWorker?.controller) {
      try {
        navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_CACHE' });
        navigator.serviceWorker.controller.postMessage({ type: 'SKIP_WAITING' });
      } catch { }
    }

    // 4. Reset ONLY catalog version markers so fresh rooms/floors download immediately on reload.
    // NEVER touch `cached-active-session` if in_progress, and NEVER touch `patrol-order-*` or `patrol-reversed*`!
    try {
      localStorage.removeItem('patrol-catalog-version');
      localStorage.removeItem('offline-patrol-cache-time');
      localStorage.removeItem('pwa_prompt_dismissed_at');
    } catch { }

    if ('serviceWorker' in navigator) {
      try {
        const registrations = await navigator.serviceWorker.getRegistrations();
        for (const reg of registrations) {
          await reg.update().catch(() => { });
        }
      } catch { }
    }
  } catch (err) {
    console.error('Error in clearApplicationCacheAndReload:', err);
  } finally {
    const separator = redirectUrl.includes('?') ? '&' : '?';
    window.location.href = `${redirectUrl}${separator}refresh=${Date.now()}`;
  }
}

export function getCachedChecklistTemplates(): any[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem('cached-checklist-templates');
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function getDefaultChecklistItems(): string[] {
  const templates = getCachedChecklistTemplates();
  const def = templates.find((t: any) => t.isDefault && t.isActive !== false) || templates.find((t: any) => t.isActive !== false) || templates[0];
  if (def && Array.isArray(def.items) && def.items.length > 0) {
    return def.items;
  }
  return ['AC', 'Lampu', 'Music', 'Kondisi Ruangan'];
}

export function getCachedSchedules(): any[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem('cached-schedules');
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function resolveCurrentSchedule(schedules?: any[]): any {
  const scheds = (schedules && schedules.length > 0) ? schedules : getCachedSchedules();
  const now = new Date();
  const timeFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Makassar',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const nowTime = timeFormatter.format(now).replace('.', ':');
  const hour = parseInt(nowTime.split(':')[0] || '0', 10);
  const slotNum = Math.min(8, Math.max(1, Math.floor((hour === 24 ? 0 : hour) / 3) + 1));

  if (scheds && scheds.length > 0) {
    const matched = scheds.find((s: any) => {
      if (s.endTime === '00:00' && s.startTime > '00:00') return nowTime >= s.startTime;
      if (s.startTime < s.endTime) return nowTime >= s.startTime && nowTime < s.endTime;
      return nowTime >= s.startTime || nowTime < s.endTime;
    });
    if (matched) return matched;
    const bySlot = scheds.find((s: any) => s.patrolNumber === slotNum);
    if (bySlot) return bySlot;
  }

  const startH = String((slotNum - 1) * 3).padStart(2, '0');
  const endH = slotNum === 8 ? '00' : String(slotNum * 3).padStart(2, '0');
  return {
    patrolNumber: slotNum,
    name: `Patroli ${slotNum}`,
    startTime: `${startH}:00`,
    endTime: `${endH}:00`,
  };
}
