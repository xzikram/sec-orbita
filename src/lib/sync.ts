'use client';

import {
  getOfflineChecks,
  getOfflineFindings,
  getOfflineQrScans,
  deleteOfflineCheck,
  deleteOfflineFinding,
  deleteOfflineQrScan,
  deleteOfflineChecksByIds,
  deleteOfflineFindingsByIds,
  deleteOfflineQrScansByIds,
  clearTemporaryOfflineMedia,
  type OfflineCheck,
  type OfflineFinding,
  type OfflineQrScan,
} from './db';
import { flushQueuedSystemErrors } from './error-reporter';

export interface SyncResult {
  success: boolean;
  checksSynced: number;
  findingsSynced: number;
  qrScansSynced: number;
  memoryCleared?: boolean;
  sessionCompleted?: boolean;
  error?: string;
}

export type SyncProgressCallback = (progress: {
  percent: number;
  currentChunk: number;
  totalChunks: number;
  statusText: string;
}) => void;

let activeSyncPromise: Promise<SyncResult> | null = null;

export async function syncOfflineData(onProgress?: SyncProgressCallback): Promise<SyncResult> {
  if (typeof window !== 'undefined' && !navigator.onLine) {
    return { success: false, checksSynced: 0, findingsSynced: 0, qrScansSynced: 0, error: 'Perangkat offline' };
  }

  if (activeSyncPromise) {
    return activeSyncPromise;
  }

  activeSyncPromise = (async () => {
    try {
      const res = await executeSync(onProgress);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('offline-sync-complete', { detail: res }));
      }
      return res;
    } finally {
      activeSyncPromise = null;
    }
  })();

  return activeSyncPromise;
}

function updateCachedLocalSessionFromSync(serverSession: any) {
  if (typeof window === 'undefined' || !serverSession?.id) return;
  try {
    const currentRaw = localStorage.getItem('cached-active-session');
    if (!currentRaw) return;
    const parsed = JSON.parse(currentRaw);

    if (String(parsed.id).startsWith('offline-') || parsed.id === 'session-active' || parsed.id === serverSession.id) {
      parsed.id = serverSession.id;
      if (serverSession.patrolNumber) parsed.patrolNumber = serverSession.patrolNumber;
      if (serverSession.status === 'completed' || serverSession.status === 'incomplete') {
        parsed.status = serverSession.status;
        parsed.completedAt = serverSession.completedAt || parsed.completedAt;
      }
      localStorage.setItem('cached-active-session', JSON.stringify(parsed));
    }
  } catch {}
}

async function executeSync(onProgress?: SyncProgressCallback): Promise<SyncResult> {
  flushQueuedSystemErrors().catch(() => {});

  let checksSynced = 0;
  let findingsSynced = 0;
  let qrScansSynced = 0;
  let sessionCompleted = false;

  let localSession: any = null;
  if (typeof window !== 'undefined') {
    try {
      const raw = localStorage.getItem('cached-active-session');
      if (raw) localSession = JSON.parse(raw);
    } catch {}
  }

  try {
    const checks: OfflineCheck[] = await getOfflineChecks();
    const findings: OfflineFinding[] = await getOfflineFindings();
    const qrScans: OfflineQrScan[] = await getOfflineQrScans();

    const totalItems = checks.length + findings.length + qrScans.length;
    if (totalItems === 0) {
      return { success: true, checksSynced: 0, findingsSynced: 0, qrScansSynced: 0, memoryCleared: true };
    }

    // 1. Chunked Batch Upload (/api/patrol/sync-bundle)
    // Send findings & QR scans on the LAST chunk so all preceding room checks already exist in DB!
    const CHUNK_SIZE = 8;
    const checkChunks: OfflineCheck[][] = [];
    for (let i = 0; i < checks.length; i += CHUNK_SIZE) {
      checkChunks.push(checks.slice(i, i + CHUNK_SIZE));
    }

    const totalChunks = Math.max(1, checkChunks.length);
    let batchSucceeded = true;

    if (checkChunks.length > 0) {
      for (let idx = 0; idx < checkChunks.length; idx++) {
        const chunk = checkChunks[idx];
        const isLastChunk = idx === checkChunks.length - 1;

        const chunkFindings = isLastChunk ? findings : [];
        const chunkQrScans = isLastChunk ? qrScans : [];

        if (onProgress) {
          const percent = Math.round(((idx + 1) / totalChunks) * 90);
          onProgress({
            percent,
            currentChunk: idx + 1,
            totalChunks,
            statusText: `Mengunggah data paket ${idx + 1}/${totalChunks}...`,
          });
        }

        try {
          const res = await fetch('/api/patrol/sync-bundle', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: localSession?.id,
              status: isLastChunk ? localSession?.status : undefined,
              reason: localSession?.earlyReason || localSession?.reason,
              notes: localSession?.earlyNotes || localSession?.notes,
              completedAt: localSession?.completedAt,
              checks: chunk,
              findings: chunkFindings,
              qrScans: chunkQrScans,
            }),
          });

          if (res.ok) {
            const data = await res.json();
            const syncedChecks: string[] = data.syncedCheckIds || [];
            const syncedFnds: string[] = data.syncedFindingIds || [];
            const syncedQrs: string[] = data.syncedQrScanIds || [];

            await Promise.all([
              deleteOfflineChecksByIds(syncedChecks),
              deleteOfflineFindingsByIds(syncedFnds),
              deleteOfflineQrScansByIds(syncedQrs),
            ]);

            checksSynced += syncedChecks.length;
            findingsSynced += syncedFnds.length;
            qrScansSynced += syncedQrs.length;

            if (data.session?.id) {
              localSession = { ...(localSession || {}), id: data.session.id };
              updateCachedLocalSessionFromSync(data.session);
              if (data.session.status === 'completed') {
                sessionCompleted = true;
              }
            }
          } else {
            batchSucceeded = false;
            break;
          }
        } catch (chunkErr) {
          console.warn('Batch chunk error, falling back to item loop:', chunkErr);
          batchSucceeded = false;
          break;
        }
      }
    } else if (findings.length > 0 || qrScans.length > 0) {
      try {
        const res = await fetch('/api/patrol/sync-bundle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: localSession?.id,
            status: localSession?.status,
            reason: localSession?.earlyReason || localSession?.reason,
            notes: localSession?.earlyNotes || localSession?.notes,
            completedAt: localSession?.completedAt,
            checks: [],
            findings,
            qrScans,
          }),
        });
        if (res.ok) {
          const data = await res.json();
          await Promise.all([
            deleteOfflineFindingsByIds(data.syncedFindingIds || []),
            deleteOfflineQrScansByIds(data.syncedQrScanIds || []),
          ]);
          findingsSynced += (data.syncedFindingIds || []).length;
          qrScansSynced += (data.syncedQrScanIds || []).length;

          if (data.session?.id) {
            updateCachedLocalSessionFromSync(data.session);
            if (data.session.status === 'completed') {
              sessionCompleted = true;
            }
          }
        } else {
          batchSucceeded = false;
        }
      } catch {
        batchSucceeded = false;
      }
    }

    // 2. Fallback to individual items if batch endpoint failed
    if (!batchSucceeded) {
      const remainingChecks = await getOfflineChecks();
      const remainingFindings = await getOfflineFindings();
      const remainingQrScans = await getOfflineQrScans();

      for (const check of remainingChecks) {
        try {
          const res = await fetch('/api/patrol/checks', {
            method: 'POST',
            body: JSON.stringify({
              sessionId: check.sessionId || localSession?.id,
              sessionFloorId: check.sessionFloorId,
              roomId: check.roomId,
              roomCode: check.roomCode,
              acStatus: check.acStatus,
              lightStatus: check.lightStatus,
              checklistValues: check.checklistValues,
              condition: check.condition,
              remarks: check.remarks,
              photoBase64: check.photoBase64,
              checkedAt: check.checkedAt,
            }),
            headers: { 'Content-Type': 'application/json' },
          });

          if (res.ok) {
            const cData = await res.json().catch(() => null);
            if (cData?.sessionCompleted) sessionCompleted = true;
            await deleteOfflineCheck(check.id);
            checksSynced++;
          }
        } catch {
          break;
        }
      }

      for (const finding of remainingFindings) {
        try {
          const res = await fetch('/api/findings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...finding,
              sessionId: finding.sessionId || localSession?.id,
            }),
          });
          if (res.ok) {
            await deleteOfflineFinding(finding.id);
            findingsSynced++;
          }
        } catch {
          break;
        }
      }

      for (const scan of remainingQrScans) {
        try {
          const res = await fetch('/api/patrol/qr-validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionFloorId: scan.sessionFloorId,
              floorCode: scan.floorCode,
              qrToken: scan.qrToken,
            }),
          });
          if (res.ok) {
            const qData = await res.json().catch(() => null);
            if (qData?.sessionCompleted) sessionCompleted = true;
            await deleteOfflineQrScan(scan.id);
            qrScansSynced++;
          }
        } catch {
          break;
        }
      }
    }

    const remainingChecksCount = (await getOfflineChecks()).length;
    const remainingFindingsCount = (await getOfflineFindings()).length;
    const remainingQrCount = (await getOfflineQrScans()).length;

    const allCleaned = remainingChecksCount === 0 && remainingFindingsCount === 0 && remainingQrCount === 0;

    if (allCleaned) {
      try {
        await clearTemporaryOfflineMedia();
        if (typeof window !== 'undefined') {
          const currentRaw = localStorage.getItem('cached-active-session');
          if (currentRaw) {
            try {
              const parsed = JSON.parse(currentRaw);
              if (parsed.status === 'completed' || parsed.status === 'incomplete') {
                localStorage.removeItem('cached-active-session');
                localStorage.removeItem('lastPatrolState');
              }
            } catch {}
          }
        }
      } catch (clearErr) {
        console.warn('Post-sync clear notice:', clearErr);
      }
    }

    if (onProgress) {
      onProgress({
        percent: 100,
        currentChunk: totalChunks,
        totalChunks,
        statusText: 'Sinkronisasi selesai! Penyimpanan HP dibersihkan.',
      });
    }

    return {
      success: checksSynced > 0 || findingsSynced > 0 || qrScansSynced > 0 || allCleaned,
      checksSynced,
      findingsSynced,
      qrScansSynced,
      memoryCleared: allCleaned,
      sessionCompleted,
    };
  } catch (err) {
    console.error('Offline Sync Error:', err);
    return {
      success: false,
      checksSynced,
      findingsSynced,
      qrScansSynced,
      error: err instanceof Error ? err.message : 'Terjadi kesalahan saat sinkronisasi',
    };
  }
}
