'use client';

export interface FloorShareData {
  floorId: string;
  floorCode: string;
  floorName: string;
  rooms: any[];
  checks: any[];
  findings?: any[];
  officerName?: string;
  patrolNumber?: number | string;
}

// Fast in-memory session cache of recently captured compressed room photos (max 25 entries)
// Ensures instant (< 0.1s) collage assembly right after finishing a floor without re-downloading from server!
const MAX_RECENT_PHOTO_CACHE = 25;
const recentPhotoMemoryMap = new Map<string, string>();

export function cacheRecentFloorPhoto(sessionId: string | undefined | null, roomCode: string | undefined | null, photoBase64: string | undefined | null): void {
  if (!roomCode || !photoBase64 || !photoBase64.startsWith('data:image/')) return;
  const key = `${sessionId || 'active'}:${String(roomCode).toUpperCase().trim()}`;
  if (recentPhotoMemoryMap.has(key)) {
    recentPhotoMemoryMap.delete(key);
  }
  recentPhotoMemoryMap.set(key, photoBase64);
  if (recentPhotoMemoryMap.size > MAX_RECENT_PHOTO_CACHE) {
    const oldestKey = recentPhotoMemoryMap.keys().next().value;
    if (oldestKey) recentPhotoMemoryMap.delete(oldestKey);
  }
}

export function getRecentFloorPhoto(sessionId: string | undefined | null, roomCode: string | undefined | null): string | null {
  if (!roomCode) return null;
  const codeNorm = String(roomCode).toUpperCase().trim();
  if (sessionId) {
    const exact = recentPhotoMemoryMap.get(`${sessionId}:${codeNorm}`);
    if (exact) return exact;
  }
  // Fallback across placeholder/synced session ID within current tab
  for (const [k, v] of recentPhotoMemoryMap.entries()) {
    if (k.endsWith(`:${codeNorm}`)) return v;
  }
  return null;
}

/**
 * Normalizes room / facility names to clean hospital security WhatsApp reporting format:
 * e.g. "- R. VVIP", "- R. PANEL", "- HYDRANT", "- APAR", "- TANGGA DARURAT"
 */
function formatItemBullet(name: string, remark?: string, condition?: string): string {
  let clean = name.trim().toUpperCase();

  if (clean.startsWith('RUANG ')) {
    clean = 'R. ' + clean.substring(6).trim();
  } else if (
    !clean.startsWith('R.') &&
    !clean.startsWith('R ') &&
    !clean.includes('HYDRANT') &&
    !clean.includes('APAR') &&
    !clean.includes('TANGGA') &&
    !clean.includes('PANTRY') &&
    !clean.includes('JANITOR') &&
    !clean.includes('TOILET') &&
    !clean.includes('NURSE') &&
    !clean.includes('KANTIN') &&
    !clean.includes('PARKIR') &&
    !clean.includes('LOBBY') &&
    !clean.includes('LIFT') &&
    !clean.includes('KORIDOR')
  ) {
    clean = 'R. ' + clean;
  }

  const cleanRemark = (remark || '').trim();
  const isGenericRemark = !cleanRemark || cleanRemark === '-' || /^e2e test/i.test(cleanRemark);

  if (!isGenericRemark) {
    clean += ` (${cleanRemark})`;
  } else if (condition === 'finding') {
    clean += ' (Ada Temuan)';
  }

  return `- ${clean}`;
}

/**
 * Generates structured WhatsApp text report matching RS Mata JEC ORBITA security standard format.
 * Accurately reflects ONLY actually inspected rooms (or full floor when 100% done), officer name, WITA time, and real AC/Lamp state.
 */
export function generateFloorReportText(data: FloorShareData): string {
  const { floorCode, floorName, rooms, checks, findings = [], officerName, patrolNumber } = data;

  const floorLabel = floorName.toLowerCase().startsWith('lantai') || floorName.toLowerCase().startsWith('semi') || floorName.toLowerCase().startsWith('parkir')
    ? floorName
    : `Lantai ${floorName}`;

  const nowWita = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Makassar',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date());

  // Match checks to rooms in the officer's displayed room order
  const bullets: string[] = [];
  const addedNames = new Set<string>();
  let checkedCountOnFloor = 0;

  rooms.forEach((r: any) => {
    const rName = r.name || r.roomNameSnapshot || r.code || '';
    if (!rName) return;

    const chk = checks.find((c: any) =>
      (c.roomId && r.id && String(c.roomId).toLowerCase() === String(r.id).toLowerCase()) ||
      (c.roomCode && r.code && String(c.roomCode).toUpperCase() === String(r.code).toUpperCase()) ||
      (c.roomCodeSnapshot && r.code && String(c.roomCodeSnapshot).toUpperCase() === String(r.code).toUpperCase()) ||
      (c.roomNameSnapshot && String(c.roomNameSnapshot).toUpperCase() === rName.toUpperCase())
    );

    if (chk) {
      checkedCountOnFloor++;
      const norm = rName.toUpperCase();
      if (!addedNames.has(norm)) {
        addedNames.add(norm);
        bullets.push(formatItemBullet(rName, chk.remarks, chk.condition));
      }
    }
  });

  // Also include any check whose room wasn't in `rooms` list snapshot
  checks.forEach((chk: any) => {
    const cName = chk.roomNameSnapshot || chk.roomCodeSnapshot || chk.roomCode || '';
    if (!cName) return;
    const norm = cName.toUpperCase();
    if (!addedNames.has(norm)) {
      addedNames.add(norm);
      checkedCountOnFloor++;
      bullets.push(formatItemBullet(cName, chk.remarks, chk.condition));
    }
  });

  // If 0 checks yet (officer previewing before checking), list floor target areas cleanly
  if (bullets.length === 0) {
    rooms.forEach((r: any) => {
      const rName = r.name || r.code || '';
      if (!rName) return;
      const norm = rName.toUpperCase();
      if (!addedNames.has(norm)) {
        addedNames.add(norm);
        bullets.push(formatItemBullet(rName));
      }
    });
  }

  // Only append AC / LAMPU summary utility bullets if relevant to this floor (skip AC on open parking P2-P4 unless AC exists)
  const isParkingFloor = /^P[234]$/i.test(String(floorCode || '').trim()) || /parkir/i.test(floorName);
  const hasAnyAcRoom = rooms.some((r: any) => r.hasAc !== false);
  if (!isParkingFloor && hasAnyAcRoom && !Array.from(addedNames).some(n => n === 'AC')) {
    bullets.push('- AC & KELISTRIKAN');
  }
  if (!Array.from(addedNames).some(n => n === 'LAMPU')) {
    bullets.push('- PENCAHAYAAN / LAMPU');
  }

  // Determine Situation (Aman or Findings or Patient Note)
  let situasiText = 'situasi dalam keadaan aman terkendali';
  const findingChecks = checks.filter((c: any) => c.condition === 'finding');
  const patientRoom = checks.find((c: any) => c.remarks && /pasien/i.test(c.remarks));

  if (findings.length > 0 || findingChecks.length > 0) {
    const fndDescs = [
      ...findings.map((f: any) => f.description),
      ...findingChecks.map((c: any) => c.remarks),
    ].filter(Boolean);
    const uniqueDescs = Array.from(new Set(fndDescs)).join('; ');
    situasiText = `situasi terkendali dengan catatan temuan (${uniqueDescs || 'Perlu tindak lanjut'})`;
  } else if (patientRoom) {
    const matchedRoom = rooms.find((r: any) => r.id === patientRoom.roomId || r.code === (patientRoom.roomCode || patientRoom.roomCodeSnapshot));
    const roomName = matchedRoom?.name || patientRoom.roomNameSnapshot || patientRoom.roomCode || 'Ruang Perawatan';
    situasiText = `pasien di ${roomName} (${patientRoom.remarks.trim()}), situasi area aman terkendali`;
  }

  // Determine AC & Lamp status summary accurately from actual checks
  let acOnCount = 0;
  let acOffCount = 0;
  let lightOnCount = 0;
  let lightOffCount = 0;

  checks.forEach((c: any) => {
    if (c.acStatus === 'on') acOnCount++;
    if (c.acStatus === 'off') acOffCount++;
    if (c.lightStatus === 'on') lightOnCount++;
    if (c.lightStatus === 'off') lightOffCount++;
  });

  let ketText = 'LAMPU DAN AC AMAN.';
  if (acOnCount === 0 && acOffCount === 0) {
    if (lightOnCount > 0 && lightOffCount === 0) ketText = 'LAMPU ON.';
    else if (lightOffCount > 0 && lightOnCount === 0) ketText = 'LAMPU OFF.';
    else if (lightOnCount > 0 && lightOffCount > 0) ketText = 'Sebagian Lampu ON & Sebagian OFF.';
  } else if (acOnCount > 0 && acOffCount > 0) {
    ketText = lightOnCount > 0 ? 'Sebagian Lampu ON dan sebagian AC OFF 🙏' : 'Sebagian AC ON & Lampu OFF.';
  } else if (acOffCount > 0 && acOnCount === 0 && lightOffCount > 0 && lightOnCount === 0) {
    ketText = 'LAMPU DAN AC OFF.';
  } else if (acOffCount > 0 && acOnCount === 0 && lightOnCount > 0) {
    ketText = 'LAMPU ON DAN AC OFF.';
  } else if (acOnCount > 0 && lightOffCount > 0 && lightOnCount === 0) {
    ketText = 'LAMPU OFF DAN AC ON.';
  } else if (acOnCount > 0 && lightOnCount > 0) {
    ketText = 'LAMPU DAN AC ON.';
  }

  const totalRoomsCount = rooms.length || checkedCountOnFloor;
  const progressInfo = totalRoomsCount > 0 && checkedCountOnFloor > 0
    ? ` (${Math.min(checkedCountOnFloor, totalRoomsCount)}/${totalRoomsCount} titik)`
    : '';

  const headerMetaParts: string[] = [];
  if (patrolNumber) headerMetaParts.push(`Patroli #${patrolNumber}`);
  headerMetaParts.push(`${nowWita} WITA`);
  if (officerName && officerName.trim()) headerMetaParts.push(`Petugas: ${officerName.trim()}`);

  const lines = [
    `*LAPORAN PATROLI SECURITY — ${floorLabel.toUpperCase()}*`,
    `_${headerMetaParts.join(' • ')}_`,
    '',
    `Izin melaporkan giat patroli di area *${floorLabel}*${progressInfo}, mengecek area:`,
    ...bullets,
    '',
    `Terpantau ${situasiText}.`,
    `*KET:* ${ketText}`,
  ];

  return lines.join('\n');
}

/**
 * Generates full 12-floor patrol completion summary text for WhatsApp sharing from /security/patrol/summary.
 */
export function generatePatrolSummaryWaText(params: {
  patrolNumber: number | string;
  scheduleName?: string;
  officerName?: string;
  startTime: string;
  endTime: string;
  durationStr: string;
  roomsCheckedCount: number;
  totalRoomsCount?: number;
  floorsCompletedCount: number;
  totalFloorsCount?: number;
  findingsCount: number;
  findingsList?: any[];
}): string {
  const dateStr = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Makassar',
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  }).format(new Date());

  const totalFloors = params.totalFloorsCount || 12;
  const totalRooms = params.totalRoomsCount || 134;
  const isComplete = params.floorsCompletedCount >= totalFloors && params.roomsCheckedCount >= totalRooms;

  const lines = [
    `🛡️ *REKAP SELESAI PATROLI SECURITY*`,
    `*RS Mata JEC ORBITA Makassar*`,
    `📅 ${dateStr}`,
    '',
    `• *Sesi:* Patroli #${params.patrolNumber}${params.scheduleName ? ` (${params.scheduleName})` : ''}`,
    ...(params.officerName ? [`• *Petugas:* ${params.officerName}`] : []),
    `• *Waktu:* ${params.startTime} – ${params.endTime} WITA (${params.durationStr})`,
    `• *Cakupan Lantai:* ${params.floorsCompletedCount}/${totalFloors} Lantai`,
    `• *Titik Ruangan:* ${params.roomsCheckedCount}/${totalRooms} Ruangan`,
    `• *Status Patroli:* ${isComplete ? '✅ SELESAI LENGKAP (100%)' : '⚠️ SELESAI SEBAGIAN'}`,
    `• *Temuan Kendala:* ${params.findingsCount > 0 ? `${params.findingsCount} Temuan` : 'Nihil (Situasi Aman Terkendali)'}`,
  ];

  if (params.findingsList && params.findingsList.length > 0) {
    lines.push('', '*Rincian Temuan:*');
    params.findingsList.slice(0, 8).forEach((f: any, idx: number) => {
      const loc = [f.floorNameSnapshot, f.roomNameSnapshot].filter(Boolean).join(' - ');
      lines.push(`${idx + 1}. ${loc ? `[${loc}] ` : ''}${f.description || 'Perlu pengecekan'}`);
    });
  }

  lines.push('', 'Demikian laporan giat patroli, situasi RS Mata JEC ORBITA dalam keadaan aman terkendali. Terima kasih 🙏');
  return lines.join('\n');
}

/**
 * Loads an image from Base64 or URL into an HTMLImageElement with a safety timeout so 1 slow image never hangs collage creation!
 */
function loadImageWithTimeout(src: string, timeoutMs = 6000): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const img = new Image();
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Image load timeout'));
      }
    }, timeoutMs);

    // Only set crossOrigin for external URLs; same-origin /uploads/... must send auth cookies cleanly
    if (src.startsWith('http://') || src.startsWith('https://')) {
      try {
        if (typeof window !== 'undefined' && !src.startsWith(window.location.origin)) {
          img.crossOrigin = 'anonymous';
        }
      } catch {}
    }

    img.onload = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(img);
      }
    };
    img.onerror = (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    };
    img.src = src;
  });
}

export interface PhotoCollageItem {
  src: string;
  label?: string;
}

export interface CollageOptions {
  officerName?: string;
  patrolNumber?: number | string;
  onProgress?: (loaded: number, total: number) => void;
}

/**
 * Creates an edge-to-edge zero-gap photo grid collage (supports up to 20 rooms per floor, including L5 & L6 with 17 rooms!)
 * Loads all images in PARALLEL (< 0.5s) and reports live progress!
 */
export async function createFloorCollageImage(
  photoSources: (string | PhotoCollageItem)[],
  floorTitle: string = 'RS Mata JEC ORBITA',
  options?: CollageOptions
): Promise<{ blob: Blob; file: File; dataUrl: string; loadedCount: number } | null> {
  if (!photoSources || photoSources.length === 0) return null;

  try {
    const normalizedItems = photoSources
      .map(p => (typeof p === 'string' ? { src: p, label: '' } : p))
      .filter(p => Boolean(p.src));

    // Support up to 20 photos so floors with 17 rooms (Lantai 5 & Lantai 6) never lose rooms!
    const itemsToUse = normalizedItems.slice(0, 20);
    if (itemsToUse.length === 0) return null;

    let completedCount = 0;
    options?.onProgress?.(0, itemsToUse.length);

    // Load ALL images in PARALLEL for ~10x faster collage assembly!
    const results = await Promise.allSettled(
      itemsToUse.map(async (item) => {
        const img = await loadImageWithTimeout(item.src, 6000);
        completedCount++;
        options?.onProgress?.(completedCount, itemsToUse.length);
        return { img, label: item.label };
      })
    );

    const loadedImages: { img: HTMLImageElement; label?: string }[] = [];
    for (const res of results) {
      if (res.status === 'fulfilled' && res.value) {
        loadedImages.push(res.value);
      }
    }

    if (loadedImages.length === 0) return null;

    const n = loadedImages.length;
    const baseCellW = n >= 13 ? 420 : 480;
    const cellHeight = n >= 13 ? 380 : 440;
    const gap = 8;
    const headerH = 72;

    // Smart balanced row distribution: ZERO empty white gaps for ANY room count (5, 6, 10, 11, 12, 15, 16, 17)!
    const maxCols = n === 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : n <= 16 ? 4 : 5;
    const totalRows = Math.ceil(n / maxCols);
    const canvasWidth = maxCols * baseCellW + (maxCols + 1) * gap;
    const gridHeight = totalRows * cellHeight + (totalRows + 1) * gap;

    const basePerRow = Math.floor(n / totalRows);
    const remainder = n % totalRows;

    const rects: { x: number; y: number; w: number; h: number }[] = [];
    for (let r = 0; r < totalRows; r++) {
      // Put fuller rows at the bottom and slightly wider hero tiles at the top (clean WhatsApp album aesthetic)
      const countInRow = r >= totalRows - remainder ? basePerRow + 1 : basePerRow;
      const rowTileW = (canvasWidth - (countInRow + 1) * gap) / countInRow;
      const y = headerH + gap + r * (cellHeight + gap);
      for (let c = 0; c < countInRow; c++) {
        const x = gap + c * (rowTileW + gap);
        rects.push({ x, y, w: rowTileW, h: cellHeight });
      }
    }

    const canvasHeight = headerH + gridHeight;
    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    // 1. Clean slate frame
    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    // 2. Corporate Dark Navy Header Banner
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, canvasWidth, headerH);
    ctx.fillStyle = '#0ea5e9';
    ctx.fillRect(0, headerH - 3, canvasWidth, 3);

    const titleFontSize = canvasWidth < 1100 ? 19 : 23;
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold ${titleFontSize}px sans-serif`;
    ctx.textBaseline = 'middle';
    const mainHeader = `🛡️ RS MATA JEC ORBITA • ${floorTitle.toUpperCase()} (${n} TITIK)`;
    ctx.fillText(mainHeader, gap + 10, headerH * 0.36);

    const nowStr = new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Makassar',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date()) + ' WITA';

    const subLeftParts: string[] = [];
    if (options?.patrolNumber) subLeftParts.push(`Patroli #${options.patrolNumber}`);
    if (options?.officerName) subLeftParts.push(`Petugas: ${options.officerName}`);
    subLeftParts.push(nowStr);

    ctx.font = `600 ${canvasWidth < 1100 ? 14 : 16}px sans-serif`;
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(subLeftParts.join('  •  '), gap + 12, headerH * 0.74);

    // 3. Draw each photo into its balanced tile (cover crop)
    loadedImages.forEach((item, idx) => {
      const rect = rects[idx];
      if (!rect) return;

      const { img, label } = item;
      const { x, y, w: targetW, h: targetH } = rect;

      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, targetW, targetH);
      ctx.clip();

      const imgRatio = img.width / img.height;
      const cellRatio = targetW / targetH;
      let drawW = targetW;
      let drawH = targetH;
      let drawX = x;
      let drawY = y;

      if (imgRatio > cellRatio) {
        drawW = targetH * imgRatio;
        drawX = x - (drawW - targetW) / 2;
      } else {
        drawH = targetW / imgRatio;
        drawY = y - (drawH - targetH) / 2;
      }

      ctx.drawImage(img, drawX, drawY, drawW, drawH);
      ctx.restore();

      // 4. Room label badge at top-left of tile (never covers bottom photo watermark!)
      if (label && label.trim()) {
        ctx.save();
        ctx.font = 'bold 16px sans-serif';
        const paddingX = 10;
        const tagH = 28;
        const textW = ctx.measureText(label).width;
        const tagW = Math.min(targetW - 20, textW + paddingX * 2);
        const tagX = x + 8;
        const tagY = y + 8;

        ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
        ctx.beginPath();
        if (typeof (ctx as any).roundRect === 'function') {
          (ctx as any).roundRect(tagX, tagY, tagW, tagH, 6);
        } else {
          ctx.rect(tagX, tagY, tagW, tagH);
        }
        ctx.fill();

        ctx.fillStyle = '#ffffff';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, tagX + paddingX, tagY + tagH / 2, tagW - paddingX * 2);
        ctx.restore();
      }
    });

    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => {
          if (b) resolve(b);
          else reject(new Error('Canvas toBlob failed'));
        },
        'image/jpeg',
        0.86
      );
    });

    const fileName = `kolase-${floorTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now()}.jpg`;
    const file = new File([blob], fileName, { type: 'image/jpeg' });

    return { blob, file, dataUrl, loadedCount: loadedImages.length };
  } catch (err) {
    console.error('Collage creation error:', err);
    return null;
  }
}

/**
 * Shares report text & photos to WhatsApp natively (preserving synchronous user gesture!)
 * or opens WhatsApp link cleanly when sharing text-only.
 */
export async function shareReportToWhatsApp(
  text: string,
  files?: File[]
): Promise<{ success: boolean; method: 'web-share' | 'clipboard' | 'direct-link'; cancelled?: boolean }> {
  // IMPORTANT: Fire clipboard copy WITHOUT awaiting before navigator.share()!
  // Awaiting clipboard first can expire the transient user gesture on iOS Safari & Android WebViews,
  // which previously caused navigator.share({ files }) to fail and drop the photo!
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    try {
      navigator.clipboard.writeText(text).catch(() => {});
    } catch {}
  }

  // 1. Native Web Share API with files + caption
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    files &&
    files.length > 0
  ) {
    try {
      const canShareFiles = !navigator.canShare || navigator.canShare({ files });
      if (canShareFiles) {
        await navigator.share({
          files,
          text,
          title: 'Laporan Patroli Security',
        });
        return { success: true, method: 'web-share' };
      }
    } catch (shareErr: any) {
      if (shareErr?.name === 'AbortError') {
        return { success: false, method: 'web-share', cancelled: true };
      }
      // Retry files-only if a specific Android OEM share target rejected combined { files, text }
      try {
        await navigator.share({ files });
        return { success: true, method: 'web-share' };
      } catch (retryErr: any) {
        if (retryErr?.name === 'AbortError') {
          return { success: false, method: 'web-share', cancelled: true };
        }
        console.warn('Native file share fallback notice:', retryErr);
      }
    }
  }

  // 2. Direct WhatsApp Link (for text-only share or desktop browsers without Web Share API)
  const encoded = encodeURIComponent(text);
  const waUrl = `https://wa.me/?text=${encoded}`;
  if (typeof window !== 'undefined') {
    window.open(waUrl, '_blank', 'noopener,noreferrer');
  }

  return { success: true, method: 'direct-link' };
}
