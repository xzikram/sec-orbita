'use client';

import { useState, useEffect, useRef } from 'react';
import {
  generateFloorReportText,
  createFloorCollageImage,
  shareReportToWhatsApp,
  getRecentFloorPhoto,
  FloorShareData,
} from '@/lib/whatsapp-share';
import { getOfflineChecks } from '@/lib/db';
import { isCompatiblePatrolSession } from '@/lib/patrol-draft';
import styles from './whatsapp-share-modal.module.css';

interface WhatsAppFloorShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  floor: { id: string; name: string; code?: string };
  rooms: any[];
  checks: any[];
  findings?: any[];
  officerName?: string;
}

function resolvePhotoSrcFromCheck(c: any, activeSessionId?: string | null): string | null {
  if (!c) return null;
  const rCode = c.roomCode || c.roomCodeSnapshot;
  const memPhoto = getRecentFloorPhoto(activeSessionId, rCode);
  if (memPhoto) return memPhoto;
  if (typeof c.photoBase64 === 'string' && c.photoBase64.length > 20) return c.photoBase64;
  if (typeof c.photoUrl === 'string' && c.photoUrl.length > 5) return c.photoUrl;
  if (Array.isArray(c.photos) && c.photos.length > 0 && c.photos[0]?.filePath) return c.photos[0].filePath;
  if (Array.isArray(c.patrolPhotos) && c.patrolPhotos.length > 0 && c.patrolPhotos[0]?.filePath) return c.patrolPhotos[0].filePath;
  return null;
}

export default function WhatsAppFloorShareModal({
  isOpen,
  onClose,
  floor,
  rooms,
  checks,
  findings = [],
  officerName,
}: WhatsAppFloorShareModalProps) {
  const [reportText, setReportText] = useState('');
  const [collagePreviewUrl, setCollagePreviewUrl] = useState<string | null>(null);
  const [collageFile, setCollageFile] = useState<File | null>(null);
  const [photoItemsState, setPhotoItemsState] = useState<{ src: string; label: string; code: string }[]>([]);
  const [photoCount, setPhotoCount] = useState(0);
  const [loadedProgress, setLoadedProgress] = useState<{ loaded: number; total: number }>({ loaded: 0, total: 0 });
  const [isGeneratingCollage, setIsGeneratingCollage] = useState(true);
  const [isSendingOriginal, setIsSendingOriginal] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const userEditedTextRef = useRef(false);

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 3500);
  };

  useEffect(() => {
    if (!isOpen) {
      userEditedTextRef.current = false;
      return;
    }

    let cancelled = false;
    setIsGeneratingCollage(true);
    setCollagePreviewUrl(null);
    setCollageFile(null);
    setLoadedProgress({ loaded: 0, total: Math.max(1, checks.length) });

    // Resolve officer name & active session metadata from localStorage fallback if not explicitly passed
    let resolvedOfficer = officerName || '';
    let activeSessionId: string | null = null;
    let patrolNumber: number | string | undefined = undefined;

    try {
      if (!resolvedOfficer) {
        const rawUser = localStorage.getItem('cached-user');
        if (rawUser) resolvedOfficer = JSON.parse(rawUser)?.name || '';
      }
      const rawSess = localStorage.getItem('cached-active-session');
      if (rawSess) {
        const parsedSess = JSON.parse(rawSess);
        activeSessionId = parsedSess?.id || null;
        patrolNumber = parsedSess?.patrolNumber;
      }
    } catch {}

    // 1. Immediate initial text generation
    const initialShareData: FloorShareData = {
      floorId: floor.id,
      floorCode: floor.code || '',
      floorName: floor.name,
      rooms,
      checks,
      findings,
      officerName: resolvedOfficer,
      patrolNumber,
    };
    setReportText(generateFloorReportText(initialShareData));

    async function preparePhotosAndCollage() {
      try {
        // A. Fetch offline checks strictly matching the current session
        let idbChecks: any[] = [];
        try {
          const allIdb = await getOfflineChecks();
          idbChecks = (allIdb || []).filter((c: any) => isCompatiblePatrolSession(c.sessionId, activeSessionId));
        } catch {}

        // B. Read cached-active-session checks
        const cachedSessionChecks: any[] = [];
        try {
          const rawSess = localStorage.getItem('cached-active-session');
          if (rawSess) {
            const parsed = JSON.parse(rawSess);
            if (Array.isArray(parsed.sessionFloors)) {
              parsed.sessionFloors.forEach((sf: any) => {
                if (Array.isArray(sf.patrolChecks)) {
                  cachedSessionChecks.push(
                    ...sf.patrolChecks.map((pc: any) => ({
                      ...pc,
                      floorCodeSnapshot: pc.floorCodeSnapshot || sf.floorCodeSnapshot || sf.floor?.code,
                      floorId: pc.floorId || sf.floorId,
                    }))
                  );
                }
              });
            }
          }
        } catch {}

        const floorCodeNorm = String(floor.code || '').replace(/^floor-/, '').replace(/^sf-/, '').toUpperCase().trim();
        const floorIdNorm = String(floor.id || '').toLowerCase().trim();
        const roomIds = new Set(rooms.map((r: any) => String(r.id || '').toLowerCase()).filter(Boolean));
        const roomCodes = new Set(rooms.map((r: any) => String(r.code || '').toUpperCase()).filter(Boolean));

        const mergeCandidates = (sourceList: any[], targetMap: Map<string, any>) => {
          sourceList.forEach((c: any) => {
            if (!c) return;
            const cFloorCode = String(c.floorCode || c.floorCodeSnapshot || '').replace(/^floor-/, '').replace(/^sf-/, '').toUpperCase().trim();
            const cFloorId = String(c.floorId || '').toLowerCase().trim();
            const cRoomId = String(c.roomId || '').toLowerCase().trim();
            const cRoomCode = String(c.roomCode || c.roomCodeSnapshot || '').toUpperCase().trim();

            const isMatch =
              (floorCodeNorm && cFloorCode === floorCodeNorm) ||
              (floorIdNorm && cFloorId === floorIdNorm) ||
              (cRoomId && roomIds.has(cRoomId)) ||
              (cRoomCode && roomCodes.has(cRoomCode)) ||
              (c.sessionFloorId && floorCodeNorm && String(c.sessionFloorId).toUpperCase().includes(floorCodeNorm));

            if (!isMatch) return;

            const matchedRoom = rooms.find(
              (r: any) =>
                (cRoomId && String(r.id || '').toLowerCase() === cRoomId) ||
                (cRoomCode && String(r.code || '').toUpperCase() === cRoomCode)
            );
            const canonicalKey = String(matchedRoom?.code || cRoomCode || cRoomId || c.id).toUpperCase();
            const existing = targetMap.get(canonicalKey);
            if (!existing) {
              targetMap.set(canonicalKey, { ...c });
            } else {
              const existingSrc = resolvePhotoSrcFromCheck(existing, activeSessionId);
              const nextSrc = resolvePhotoSrcFromCheck(c, activeSessionId);
              targetMap.set(canonicalKey, {
                ...existing,
                ...c,
                remarks: existing.remarks || c.remarks,
                photoBase64: existing.photoBase64 || c.photoBase64,
                photoUrl: existing.photoUrl || c.photoUrl,
                photos: (Array.isArray(existing.photos) && existing.photos.length > 0) ? existing.photos : c.photos,
                ...(existingSrc && !nextSrc ? { photoUrl: existingSrc } : {}),
              });
            }
          });
        };

        const checkMap = new Map<string, any>();
        mergeCandidates(checks, checkMap);
        mergeCandidates(idbChecks, checkMap);
        mergeCandidates(cachedSessionChecks, checkMap);

        // C. If online and some checked rooms still lack photo paths (e.g. page reloaded after online check),
        // fetch the live session once from server so 100% of floor photos are recovered!
        const missingPhotos = Array.from(checkMap.values()).some(c => !resolvePhotoSrcFromCheck(c, activeSessionId));
        if (
          typeof navigator !== 'undefined' &&
          navigator.onLine &&
          activeSessionId &&
          !activeSessionId.startsWith('offline-sess-') &&
          !activeSessionId.startsWith('session-') &&
          (missingPhotos || checkMap.size === 0)
        ) {
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 4000);
            const sessRes = await fetch(`/api/patrol/sessions?id=${encodeURIComponent(activeSessionId)}`, {
              signal: controller.signal,
            });
            clearTimeout(timer);
            if (sessRes.ok) {
              const sessArr = await sessRes.json();
              const fullSess = Array.isArray(sessArr) ? sessArr[0] : sessArr;
              if (fullSess?.sessionFloors) {
                const serverChecks: any[] = [];
                fullSess.sessionFloors.forEach((sf: any) => {
                  if (Array.isArray(sf.patrolChecks)) {
                    serverChecks.push(
                      ...sf.patrolChecks.map((pc: any) => ({
                        ...pc,
                        floorCodeSnapshot: pc.floorCodeSnapshot || sf.floorCodeSnapshot || sf.floor?.code,
                        floorId: pc.floorId || sf.floorId,
                      }))
                    );
                  }
                });
                mergeCandidates(serverChecks, checkMap);
              }
            }
          } catch {}
        }

        if (cancelled) return;

        // D. Order matched checks according to the officer's displayed room order
        const orderedChecks: any[] = [];
        const usedKeys = new Set<string>();
        rooms.forEach((r: any) => {
          const k = String(r.code || r.id || '').toUpperCase();
          if (checkMap.has(k)) {
            orderedChecks.push(checkMap.get(k));
            usedKeys.add(k);
          }
        });
        for (const [k, val] of checkMap.entries()) {
          if (!usedKeys.has(k)) orderedChecks.push(val);
        }

        // Update report text unless officer already started editing manually
        if (!userEditedTextRef.current) {
          setReportText(
            generateFloorReportText({
              floorId: floor.id,
              floorCode: floor.code || '',
              floorName: floor.name,
              rooms,
              checks: orderedChecks.length > 0 ? orderedChecks : checks,
              findings,
              officerName: resolvedOfficer,
              patrolNumber,
            })
          );
        }

        // E. Collect photo sources & labels
        const photoItems: { src: string; label: string; code: string }[] = [];
        orderedChecks.forEach((c, i) => {
          const pSrc = resolvePhotoSrcFromCheck(c, activeSessionId);
          if (!pSrc) return;
          const matchedRoom = rooms.find(
            (r: any) =>
              String(r.id || '').toLowerCase() === String(c.roomId || '').toLowerCase() ||
              String(r.code || '').toUpperCase() === String(c.roomCode || c.roomCodeSnapshot || '').toUpperCase()
          );
          const rCode = c.roomCode || c.roomCodeSnapshot || matchedRoom?.code || `R${i + 1}`;
          const rName = matchedRoom?.name || c.roomNameSnapshot || rCode;
          photoItems.push({
            src: pSrc,
            code: rCode,
            label: `${rCode} • ${rName}`,
          });
        });

        setPhotoItemsState(photoItems);
        setPhotoCount(photoItems.length);
        setLoadedProgress({ loaded: 0, total: photoItems.length });

        // F. Parallel collage assembly (< 0.5s)
        if (photoItems.length > 0) {
          const collage = await createFloorCollageImage(photoItems, floor.name, {
            officerName: resolvedOfficer,
            patrolNumber,
            onProgress: (loaded, total) => {
              if (!cancelled) setLoadedProgress({ loaded, total });
            },
          });

          if (!cancelled && collage) {
            setCollagePreviewUrl(collage.dataUrl);
            setCollageFile(collage.file);
            setPhotoCount(collage.loadedCount);
            if (typeof navigator !== 'undefined' && navigator.vibrate) {
              try { navigator.vibrate(25); } catch {}
            }
          }
        }
      } catch (err) {
        console.warn('Prepare WhatsApp collage notice:', err);
      } finally {
        if (!cancelled) {
          setIsGeneratingCollage(false);
        }
      }
    }

    preparePhotosAndCollage();

    return () => {
      cancelled = true;
    };
  }, [isOpen, floor, rooms, checks, findings, officerName]);

  if (!isOpen) return null;

  const handleApplyKetChip = (newKet: string) => {
    userEditedTextRef.current = true;
    setReportText((prev) => {
      const ketRegex = /^\*?KET:\*?.*$/im;
      if (ketRegex.test(prev)) {
        return prev.replace(ketRegex, `*KET:* ${newKet}`);
      }
      return `${prev}\n*KET:* ${newKet}`;
    });
  };

  const handleApplySituationChip = (newSit: string) => {
    userEditedTextRef.current = true;
    setReportText((prev) => {
      const sitRegex = /^Terpantau.*$/im;
      if (sitRegex.test(prev)) {
        return prev.replace(sitRegex, `Terpantau ${newSit}.`);
      }
      return prev;
    });
  };

  // Primary Action: NEVER silently sends text-only when photos exist!
  const handlePrimaryShare = async () => {
    if (isGeneratingCollage) return;

    if (collageFile) {
      const result = await shareReportToWhatsApp(reportText, [collageFile]);
      if (result.success) {
        showToast('✓ Kolase & teks siap! Jika teks belum tampil di WA, tekan Tempel (Paste).');
      }
      return;
    }

    // Only if truly 0 photos exist on this floor
    await shareReportToWhatsApp(reportText, []);
    showToast('✓ Membuka WhatsApp dengan laporan teks!');
  };

  const handleShareOriginalPhotos = async () => {
    if (isSendingOriginal || photoItemsState.length === 0) return;
    setIsSendingOriginal(true);
    try {
      const files: File[] = [];
      await Promise.all(
        photoItemsState.slice(0, 10).map(async (item, idx) => {
          try {
            const res = await fetch(item.src, { credentials: 'include' });
            if (res.ok) {
              const blob = await res.blob();
              files.push(new File([blob], `${item.code || `foto-${idx + 1}`}.jpg`, { type: 'image/jpeg' }));
            }
          } catch {}
        })
      );

      if (files.length === 0 && collageFile) {
        files.push(collageFile);
      }
      const result = await shareReportToWhatsApp(reportText, files);
      if (result.success) {
        showToast('✓ Foto asli & teks disalin ke clipboard! (Tekan Tempel / Paste di WA)');
      }
    } finally {
      setIsSendingOriginal(false);
    }
  };

  const handleShareTextOnly = async () => {
    await shareReportToWhatsApp(reportText, []);
    showToast('✓ Membuka WhatsApp dengan laporan teks saja!');
  };

  const handleCopyText = async () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(reportText);
        showToast('✓ Teks laporan berhasil disalin ke clipboard!');
      } catch {
        showToast('Gagal menyalin teks');
      }
    }
  };

  const handleDownloadCollage = () => {
    if (!collagePreviewUrl) return;
    try {
      const a = document.createElement('a');
      a.href = collagePreviewUrl;
      a.download = collageFile?.name || `kolase-${floor.name.toLowerCase().replace(/\s+/g, '-')}-${Date.now()}.jpg`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      showToast('✓ Foto kolase berhasil disimpan ke Galeri/Download HP!');
    } catch {
      showToast('Gagal mengunduh gambar');
    }
  };

  const progressPct = loadedProgress.total > 0
    ? Math.min(100, Math.round((loadedProgress.loaded / loadedProgress.total) * 100))
    : 40;

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        {/* Modal Header */}
        <div className={styles.header}>
          <div className={styles.headerTitle}>
            <div className={styles.headerIcon}>📲</div>
            <div>
              <h3>Bagikan Laporan ke WhatsApp</h3>
              <p>
                Area {floor.name} •{' '}
                {isGeneratingCollage
                  ? 'Menyiapkan foto...'
                  : collageFile
                    ? `${photoCount} Foto Siap Kirim`
                    : 'Mode Teks'}
              </p>
            </div>
          </div>
          <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="Tutup">
            ✕
          </button>
        </div>

        {/* Modal Body */}
        <div className={styles.body}>
          {/* Collage Photo Grid Preview */}
          <div className={styles.collageSection}>
            <div className={styles.sectionLabel}>
              <span>📸 Kolase Foto Bukti ({photoCount} Titik)</span>
              {isGeneratingCollage ? (
                <span style={{ color: '#d97706', fontWeight: 700 }}>
                  ⏳ {loadedProgress.loaded}/{loadedProgress.total || '...'}
                </span>
              ) : collageFile ? (
                <span style={{ color: '#10b981', fontWeight: 700 }}>✓ Siap Dikirim</span>
              ) : (
                <span style={{ color: '#64748b', fontWeight: 600 }}>0 Foto</span>
              )}
            </div>

            {isGeneratingCollage ? (
              <div className={styles.collageLoading}>
                <div style={{ width: '100%', maxWidth: '260px', height: '8px', background: '#e2e8f0', borderRadius: '999px', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${progressPct}%`,
                      height: '100%',
                      background: 'linear-gradient(90deg, #128c7e 0%, #25d366 100%)',
                      transition: 'width 0.18s ease',
                    }}
                  />
                </div>
                <span style={{ fontWeight: 600, fontSize: '12px' }}>
                  Merangkai foto ruangan ({loadedProgress.loaded}/{loadedProgress.total || '...'}) secara instan...
                </span>
              </div>
            ) : collagePreviewUrl ? (
              <div>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={collagePreviewUrl}
                  alt="Pratinjau Kolase Patroli"
                  className={styles.collagePreview}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '6px' }}>
                  <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                    1 gambar kolase ({photoCount} ruangan tergabung)
                  </span>
                  <button
                    type="button"
                    onClick={handleDownloadCollage}
                    style={{ background: 'none', border: 'none', color: '#128c7e', cursor: 'pointer', fontSize: '11.5px', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                  >
                    ⬇️ Simpan ke HP
                  </button>
                </div>
              </div>
            ) : (
              <p style={{ margin: '8px 0', fontSize: '12px', color: 'var(--text-secondary)' }}>
                Belum ada foto ruangan yang diambil di lantai ini. Anda dapat mengirim teks laporan di bawah.
              </p>
            )}
          </div>

          {/* Quick Change Chips */}
          <div>
            <div className={styles.sectionLabel}>
              <span>⚡ Ubah Keterangan Cepat (1-Klik)</span>
            </div>
            <div className={styles.chipsContainer}>
              <button
                type="button"
                className={styles.chip}
                onClick={() => handleApplyKetChip('LAMPU DAN AC ON.')}
              >
                💡 Lampu & AC ON
              </button>
              <button
                type="button"
                className={styles.chip}
                onClick={() => handleApplyKetChip('LAMPU DAN AC OFF.')}
              >
                🌙 Lampu & AC OFF
              </button>
              <button
                type="button"
                className={styles.chip}
                onClick={() => handleApplyKetChip('Sebagian Lampu ON dan sebagian AC OFF 🙏')}
              >
                ⚡ Sebagian ON / OFF
              </button>
              <button
                type="button"
                className={styles.chip}
                onClick={() => handleApplySituationChip('situasi dalam keadaan aman terkendali')}
              >
                🛡️ Situasi Aman
              </button>
            </div>
          </div>

          {/* Editable Textarea */}
          <div className={styles.textareaWrapper}>
            <div className={styles.sectionLabel}>
              <span>📝 Teks Laporan (Bisa Diedit)</span>
              <button
                type="button"
                onClick={handleCopyText}
                style={{ background: 'none', border: 'none', color: '#128c7e', cursor: 'pointer', fontSize: '11.5px', fontWeight: 700 }}
              >
                📋 Salin Teks
              </button>
            </div>
            <textarea
              className={styles.reportTextarea}
              value={reportText}
              onChange={(e) => {
                userEditedTextRef.current = true;
                setReportText(e.target.value);
              }}
              placeholder="Menyusun laporan..."
              rows={7}
            />
          </div>

          {/* Helpful Tip */}
          <div style={{
            background: '#f0fdf4',
            border: '1px solid #bbf7d0',
            borderRadius: '10px',
            padding: '8px 12px',
            fontSize: '11.5px',
            color: '#15803d',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
          }}>
            <span>💡</span>
            <span>
              <strong>Tips:</strong> Teks otomatis ikut tersalin. Jika di beberapa HP caption WhatsApp kosong saat pilih grup, cukup tekan <strong>Tempel / Paste</strong>!
            </span>
          </div>

          {toastMsg && <div className={styles.toastSuccess}>{toastMsg}</div>}
        </div>

        {/* Modal Footer / Action Buttons */}
        <div className={styles.footer}>
          {/* Primary Button: Locked while assembling collage so it NEVER accidentally sends text-only! */}
          <button
            type="button"
            className={styles.btnPrimaryWa}
            onClick={handlePrimaryShare}
            disabled={isGeneratingCollage}
            id="btn-share-wa-collage"
            style={
              isGeneratingCollage
                ? {
                    background: '#94a3b8',
                    boxShadow: 'none',
                    cursor: 'wait',
                  }
                : !collageFile
                  ? {
                      background: '#0ea5e9',
                      boxShadow: '0 4px 12px rgba(14, 165, 233, 0.3)',
                    }
                  : undefined
            }
          >
            {isGeneratingCollage ? (
              <>
                <span>⏳</span>
                <span>
                  Menyiapkan Kolase Foto ({loadedProgress.loaded}/{loadedProgress.total || '...'})...
                </span>
              </>
            ) : collageFile ? (
              <>
                <span>📸</span>
                <span>Kirim Foto Kolase + Teks ke WA ({photoCount} Foto)</span>
              </>
            ) : (
              <>
                <span>💬</span>
                <span>Belum Ada Foto — Kirim Teks Saja ke WA</span>
              </>
            )}
          </button>

          {/* Secondary Explicit Options */}
          <div
            className={styles.secondaryRow}
            style={{
              gridTemplateColumns: collagePreviewUrl && photoCount > 1 ? '1fr 1fr 1fr' : collagePreviewUrl ? '1fr 1fr' : '1fr',
            }}
          >
            {collagePreviewUrl && (
              <button
                type="button"
                className={styles.btnSecondary}
                onClick={handleDownloadCollage}
                id="btn-save-collage-gallery"
                style={{ background: '#ecfdf5', borderColor: '#a7f3d0', color: '#065f46', fontWeight: 700 }}
              >
                <span>💾</span>
                <span>Simpan Foto</span>
              </button>
            )}

            {collagePreviewUrl && photoCount > 1 && (
              <button
                type="button"
                className={styles.btnSecondary}
                onClick={handleShareOriginalPhotos}
                disabled={isSendingOriginal}
                id="btn-share-wa-multi-photos"
              >
                <span>📸</span>
                <span>{isSendingOriginal ? 'Menyiapkan...' : 'Foto Terpisah'}</span>
              </button>
            )}

            {(isGeneratingCollage || collagePreviewUrl) && (
              <button
                type="button"
                className={styles.btnSecondary}
                onClick={handleShareTextOnly}
                id="btn-share-wa-text-only"
              >
                <span>📝</span>
                <span>Kirim Teks Saja</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
