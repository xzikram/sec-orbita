import { NextRequest, NextResponse } from 'next/server';
import ExcelJS from 'exceljs';
import path from 'path';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { resolveEffectivePatrolNumber, getMakassarTimeParts } from '@/lib/shifts';

// ============================================================================
// FORMAL HOSPITAL LOGBOOK PALETTE — MATCHING "CETAK BUKU PATROLI"
// ============================================================================
const PALETTE = {
  black: 'FF000000',
  textDark: 'FF111827',
  textMuted: 'FF4B5563',
  brandGreen: 'FF0B6623', // Official JEC ORBITA Dark Green
  white: 'FFFFFFFF',
  headerGray: 'FFF0F0F0', // Classic Cetak Buku table header (#f0f0f0)
  subHeaderGray: 'FFF7F7F7',
  floorCellGray: 'FFEAEAEA', // Classic Cetak Buku merged floor column (#eaeaea)
  disabledCell: 'FFF8FAFC',
  zebraRow: 'FFFAFAFA',
  borderBlack: 'FF000000',
  borderGray: 'FF64748B',
  successBg: 'FFDCFCE7',
  successText: 'FF166534',
  warnBg: 'FFFEF3C7',
  warnText: 'FF92400E',
  dangerBg: 'FFFEE2E2',
  dangerText: 'FF991B1B',
  goldBg: 'FFFEF9C3',
  silverBg: 'FFF1F5F9',
  bronzeBg: 'FFFFEDD5',
};

const BLACK_THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: PALETTE.borderBlack } },
  left: { style: 'thin', color: { argb: PALETTE.borderBlack } },
  bottom: { style: 'thin', color: { argb: PALETTE.borderBlack } },
  right: { style: 'thin', color: { argb: PALETTE.borderBlack } },
};

const STANDARD_SLOTS = [
  { patrolNumber: 1, name: 'Patroli 1', startTime: '00:00', endTime: '03:00' },
  { patrolNumber: 2, name: 'Patroli 2', startTime: '03:00', endTime: '06:00' },
  { patrolNumber: 3, name: 'Patroli 3', startTime: '06:00', endTime: '09:00' },
  { patrolNumber: 4, name: 'Patroli 4', startTime: '09:00', endTime: '12:00' },
  { patrolNumber: 5, name: 'Patroli 5', startTime: '12:00', endTime: '15:00' },
  { patrolNumber: 6, name: 'Patroli 6', startTime: '15:00', endTime: '18:00' },
  { patrolNumber: 7, name: 'Patroli 7', startTime: '18:00', endTime: '21:00' },
  { patrolNumber: 8, name: 'Patroli 8', startTime: '21:00', endTime: '00:00' },
];

function colLetter(colNumber: number): string {
  let temp = colNumber;
  let letter = '';
  while (temp > 0) {
    const mod = (temp - 1) % 26;
    letter = String.fromCharCode(65 + mod) + letter;
    temp = Math.floor((temp - mod) / 26);
  }
  return letter;
}

async function loadHospitalLogoBuffer(): Promise<Buffer | null> {
  try {
    const dynFs = await import(/*turbopackIgnore: true*/ 'fs/promises');
    const rootDir = process.env.APP_DIR || (process as any)['cwd']();
    const candidates = [
      path.join(/*turbopackIgnore: true*/ rootDir, 'public', 'Logo RS JEC ORBITA.png'),
      path.join(/*turbopackIgnore: true*/ rootDir, 'public', 'logo-jec.png'),
    ];
    for (const p of candidates) {
      try {
        const buf = await dynFs.readFile(p);
        if (buf && buf.length > 100) return buf;
      } catch {}
    }
  } catch {}
  return null;
}

function formatWitaTime(dt?: Date | string | null, withSeconds = false): string {
  if (!dt) return '';
  const d = dt instanceof Date ? dt : new Date(dt);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Makassar',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
    hour12: false,
  }).replace(/\./g, ':');
}

function formatFullDayDateIndo(dt?: Date | string | null): string {
  if (!dt) return '—';
  const d = dt instanceof Date ? dt : new Date(dt);
  if (isNaN(d.getTime())) return String(dt);
  return d.toLocaleDateString('id-ID', {
    timeZone: 'Asia/Makassar',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

function formatShortDateIndo(dt?: Date | string | null): string {
  if (!dt) return '—';
  const d = dt instanceof Date ? dt : new Date(dt);
  if (isNaN(d.getTime())) return String(dt);
  return d.toLocaleDateString('id-ID', {
    timeZone: 'Asia/Makassar',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatDurationMinutes(start?: Date | null, end?: Date | null): string {
  if (!start || !end) return '';
  const diffMin = Math.max(1, Math.round((end.getTime() - start.getTime()) / 60000));
  if (diffMin >= 60) {
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    return m > 0 ? `${h}j ${m}m` : `${h}j`;
  }
  return `${diffMin} mnt`;
}

function resolveHospitalShiftLabel(startedAt?: Date | null, fallbackShiftName?: string | null): string {
  if (startedAt) {
    const { hour } = getMakassarTimeParts(startedAt);
    return hour >= 7 && hour < 19 ? 'Shift Pagi' : 'Shift Malam';
  }
  if (fallbackShiftName) {
    return fallbackShiftName.toLowerCase().includes('pagi') ? 'Shift Pagi' : 'Shift Malam';
  }
  return 'Shift Patroli';
}

function cleanSessionNotes(raw?: string | null, status?: string): string {
  if (!raw || !raw.trim()) {
    return status === 'completed' ? 'Aman terkendali' : status === 'in_progress' ? 'Sedang berjalan' : '—';
  }
  let text = raw.trim();
  if (/\[OTOMATIS DITUTUP SISTEM/i.test(text)) {
    return 'Melewati batas 12 jam';
  }
  const earlyMatch = text.match(/\[ALASAN BERAKHIR LEBIH AWAL:\s*([^\]]+)\]/i);
  if (earlyMatch) {
    const reason = earlyMatch[1].trim();
    const rest = text
      .replace(/\[ALASAN BERAKHIR LEBIH AWAL:[^\]]+\]/gi, '')
      .replace(/Putaran ronda baru/gi, '')
      .trim();
    if (reason.toLowerCase() === 'lainnya' && rest) return `Selesai sebagian: ${rest}`;
    return rest ? `Selesai sebagian (${reason}: ${rest})` : `Selesai sebagian (${reason})`;
  }
  text = text.replace(/Putaran ronda baru/gi, '').replace(/\[E2E_AUTO_TEST\]/gi, '').trim();
  if (!text) return status === 'completed' ? 'Aman terkendali' : '—';
  return text;
}

function getFloorSortRank(floorNameOrCode?: string | null, floorMap?: Map<string, number>): number {
  const key = String(floorNameOrCode || '').toUpperCase().trim();
  if (floorMap && floorMap.has(key)) return floorMap.get(key)!;
  if (key.includes('SEMI') || key === 'SB') return 0;
  if (key === 'L1' || key === 'LANTAI 1') return 1;
  if (key.includes('P2')) return 2;
  if (key.includes('P3')) return 3;
  if (key.includes('P4')) return 4;
  const numMatch = key.match(/(\d+)/);
  if (numMatch) return parseInt(numMatch[1], 10);
  return 999;
}

/**
 * Renders the exact formal white Hospital Kop Surat + 2-column dotted metadata block
 * matching `/supervisor/reports/print` ("Cetak Buku"), complete with embedded JEC ORBITA PNG logo!
 */
function renderCetakBukuHeader(
  ws: ExcelJS.Worksheet,
  logoImageId: number | null,
  totalCols: number,
  documentTitle: string,
  metaLeft: [string, string][],
  metaRight: [string, string][],
  orientation: 'portrait' | 'landscape' = 'landscape'
): number {
  const lastCol = colLetter(totalCols);

  ws.views = [{ showGridLines: false }];
  ws.pageSetup = {
    paperSize: 9, // A4
    orientation,
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    horizontalCentered: true,
    margins: {
      left: 0.35,
      right: 0.35,
      top: 0.4,
      bottom: 0.4,
      header: 0.2,
      footer: 0.2,
    },
  };

  // Paint clean white paper background across header rows
  for (let r = 1; r <= 7; r++) {
    for (let c = 1; c <= totalCols; c++) {
      ws.getRow(r).getCell(c).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: PALETTE.white },
      };
    }
  }

  // Row 1 & Row 2: Formal Kop Surat (Logo on Left + Centered Underlined Title + Double Black Rule at Bottom)
  ws.getRow(1).height = 28;
  ws.getRow(2).height = 20;

  if (logoImageId !== null) {
    // Logo RS JEC ORBITA.png native ratio is 2844 x 430 (6.61 : 1) -> 205 x 31 px fits cleanly in top-left!
    ws.addImage(logoImageId, {
      tl: { col: 0.12, row: 0.25 } as any,
      ext: { width: 205, height: 31 },
    });
  } else {
    const fallbackLogo = ws.getCell('A1');
    fallbackLogo.value = 'JEC ORBITA @ Makassar';
    fallbackLogo.font = { name: 'Arial', size: 12, bold: true, color: { argb: PALETTE.brandGreen } };
  }

  // Center Document Title across full sheet width so it's perfectly centered on A4 printout
  ws.mergeCells(`A1:${lastCol}1`);
  const titleCell = ws.getCell('A1');
  titleCell.value = documentTitle.toUpperCase();
  titleCell.font = {
    name: 'Arial',
    size: documentTitle.length > 34 ? 12.5 : 15,
    bold: true,
    underline: true,
    color: { argb: PALETTE.black },
  };
  titleCell.alignment = { vertical: 'bottom', horizontal: 'center' };

  ws.mergeCells(`A2:${lastCol}2`);
  const subCell = ws.getCell('A2');
  subCell.value = 'RS MATA JEC ORBITA @ MAKASSAR  •  UNIT KEAMANAN (SECURITY PATROL)';
  subCell.font = {
    name: 'Arial',
    size: 9,
    bold: true,
    color: { argb: PALETTE.textMuted },
  };
  subCell.alignment = { vertical: 'middle', horizontal: 'center' };

  // Classic Cetak Buku bottom border across Row 2
  for (let c = 1; c <= totalCols; c++) {
    ws.getRow(2).getCell(c).border = {
      bottom: { style: 'double', color: { argb: PALETTE.black } },
    };
  }

  // Row 3: Breathing spacer
  ws.getRow(3).height = 10;

  // Rows 4..N: 2-Column Metadata Block with dotted underline on values (exact Cetak Buku layout!)
  const maxMetaRows = Math.max(metaLeft.length, metaRight.length);
  const leftLabelEndCol = Math.max(1, Math.min(2, Math.floor(totalCols * 0.18)));
  const leftValStartCol = leftLabelEndCol + 1;
  const leftValEndCol = Math.max(leftValStartCol, Math.floor(totalCols * 0.48));

  const rightLabelStartCol = Math.min(totalCols - 1, Math.max(leftValEndCol + 2, Math.ceil(totalCols * 0.58)));
  const rightLabelEndCol = Math.min(totalCols - 1, rightLabelStartCol + (totalCols >= 11 ? 1 : 0));
  const rightValStartCol = rightLabelEndCol + 1;

  let curRow = 4;
  for (let i = 0; i < maxMetaRows; i++) {
    const rNum = curRow++;
    const row = ws.getRow(rNum);
    row.height = 19;

    for (let c = 1; c <= totalCols; c++) {
      row.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.white } };
    }

    const leftItem = metaLeft[i];
    if (leftItem) {
      if (leftLabelEndCol > 1) {
        ws.mergeCells(`${colLetter(1)}${rNum}:${colLetter(leftLabelEndCol)}${rNum}`);
      }
      if (leftValEndCol > leftValStartCol) {
        ws.mergeCells(`${colLetter(leftValStartCol)}${rNum}:${colLetter(leftValEndCol)}${rNum}`);
      }
      const lbl = ws.getCell(`${colLetter(1)}${rNum}`);
      lbl.value = leftItem[0];
      lbl.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: PALETTE.black } };
      lbl.alignment = { vertical: 'bottom', horizontal: 'left' };

      const val = ws.getCell(`${colLetter(leftValStartCol)}${rNum}`);
      val.value = leftItem[1];
      val.font = { name: 'Arial', size: 9.5, bold: false, color: { argb: PALETTE.black } };
      val.alignment = { vertical: 'bottom', horizontal: 'left' };
      for (let c = leftValStartCol; c <= leftValEndCol; c++) {
        row.getCell(c).border = { bottom: { style: 'dotted', color: { argb: PALETTE.black } } };
      }
    }

    const rightItem = metaRight[i];
    if (rightItem && rightValStartCol <= totalCols) {
      if (rightLabelEndCol > rightLabelStartCol) {
        ws.mergeCells(`${colLetter(rightLabelStartCol)}${rNum}:${colLetter(rightLabelEndCol)}${rNum}`);
      }
      if (totalCols > rightValStartCol) {
        ws.mergeCells(`${colLetter(rightValStartCol)}${rNum}:${colLetter(totalCols)}${rNum}`);
      }
      const rLbl = ws.getCell(`${colLetter(rightLabelStartCol)}${rNum}`);
      rLbl.value = rightItem[0];
      rLbl.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: PALETTE.black } };
      rLbl.alignment = { vertical: 'bottom', horizontal: 'left' };

      const rVal = ws.getCell(`${colLetter(rightValStartCol)}${rNum}`);
      rVal.value = rightItem[1];
      rVal.font = { name: 'Arial', size: 9.5, bold: false, color: { argb: PALETTE.black } };
      rVal.alignment = { vertical: 'bottom', horizontal: 'left' };
      for (let c = rightValStartCol; c <= totalCols; c++) {
        row.getCell(c).border = { bottom: { style: 'dotted', color: { argb: PALETTE.black } } };
      }
    }
  }

  const spacerRow = curRow++;
  ws.getRow(spacerRow).height = 10;
  return curRow;
}

/**
 * Renders the classic 2-column Cetak Buku signature footer at the bottom of a worksheet.
 */
function renderCetakBukuSignatures(
  ws: ExcelJS.Worksheet,
  startRow: number,
  totalCols: number,
  leftTitle: string,
  leftRoleOrName: string,
  rightTitle: string,
  rightRoleOrName: string
): number {
  let r = startRow + 1;
  ws.getRow(r++).height = 12;

  const leftStart = 1;
  const leftEnd = Math.min(3, Math.max(2, Math.floor(totalCols * 0.28)));
  const rightStart = Math.max(leftEnd + 2, totalCols - 2);
  const rightEnd = totalCols;

  // Top label row ("Petugas patroli" | "Mengetahui")
  ws.mergeCells(`${colLetter(leftStart)}${r}:${colLetter(leftEnd)}${r}`);
  ws.mergeCells(`${colLetter(rightStart)}${r}:${colLetter(rightEnd)}${r}`);
  const lTop = ws.getCell(`${colLetter(leftStart)}${r}`);
  const rTop = ws.getCell(`${colLetter(rightStart)}${r}`);
  lTop.value = leftTitle;
  rTop.value = rightTitle;
  [lTop, rTop].forEach(c => {
    c.font = { name: 'Arial', size: 10, bold: true, color: { argb: PALETTE.black } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  ws.getRow(r).height = 18;

  // 3 blank rows for wet signature
  for (let s = 0; s < 3; s++) {
    r++;
    ws.getRow(r).height = 16;
  }

  // Signature line row ("SECURITY" | "PJ. SECURITY")
  r++;
  ws.mergeCells(`${colLetter(leftStart)}${r}:${colLetter(leftEnd)}${r}`);
  ws.mergeCells(`${colLetter(rightStart)}${r}:${colLetter(rightEnd)}${r}`);
  const lBot = ws.getCell(`${colLetter(leftStart)}${r}`);
  const rBot = ws.getCell(`${colLetter(rightStart)}${r}`);
  lBot.value = leftRoleOrName;
  rBot.value = rightRoleOrName;
  [lBot, rBot].forEach(c => {
    c.font = { name: 'Arial', size: 10, bold: true, color: { argb: PALETTE.black } };
    c.alignment = { horizontal: 'center', vertical: 'top' };
  });
  for (let c = leftStart; c <= leftEnd; c++) {
    ws.getRow(r).getCell(c).border = { top: { style: 'thin', color: { argb: PALETTE.black } } };
  }
  for (let c = rightStart; c <= rightEnd; c++) {
    ws.getRow(r).getCell(c).border = { top: { style: 'thin', color: { argb: PALETTE.black } } };
  }
  ws.getRow(r).height = 20;

  return r + 1;
}

function styleFormalHeaderCell(cell: ExcelJS.Cell, text: string) {
  cell.value = text;
  cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: PALETTE.black } };
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.headerGray } };
  cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  cell.border = BLACK_THIN_BORDER;
}

function applyToneFill(cell: ExcelJS.Cell, tone: 'success' | 'warn' | 'danger') {
  const map = {
    success: { bg: PALETTE.successBg, fg: PALETTE.successText },
    warn: { bg: PALETTE.warnBg, fg: PALETTE.warnText },
    danger: { bg: PALETTE.dangerBg, fg: PALETTE.dangerText },
  }[tone];
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: map.bg } };
  cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: map.fg } };
}

/**
 * Renders the exact 11-column "BUKU PATROLI" table (matching `/supervisor/reports/print` 1:1!)
 * onto a worksheet for a given session!
 */
function populateBukuPatroliSessionSheet(
  ws: ExcelJS.Worksheet,
  logoImageId: number | null,
  session: any,
  allFloorsWithRooms: any[],
  schedulesForSlots: any[],
  totalActiveRooms: number
) {
  ws.columns = [
    { width: 17 },  // A: LOKASI LANTAI (merged per floor!)
    { width: 32 },  // B: NAMA RUANGAN
    { width: 9.5 }, // C: JAM
    { width: 6.5 }, // D: AC ON
    { width: 6.5 }, // E: AC OFF
    { width: 6.5 }, // F: LAMPU ON
    { width: 6.5 }, // G: LAMPU OFF
    { width: 6.5 }, // H: MUSIC ON
    { width: 6.5 }, // I: MUSIC OFF
    { width: 34 },  // J: KETERANGAN (situasi ruangan)
    { width: 15 },  // K: PARAF PJ. RUANGAN
  ];

  const effectiveSlot = resolveEffectivePatrolNumber(session, schedulesForSlots);
  const slotMeta = schedulesForSlots.find((s: any) => s.patrolNumber === effectiveSlot) || STANDARD_SLOTS[effectiveSlot - 1];
  const shiftLabel = resolveHospitalShiftLabel(session.startedAt, session.shift?.name);

  // Map checks by roomId and roomCodeSnapshot
  const checksByRoom = new Map<string, any>();
  const sfByFloor = new Map<string, any>();
  (session.sessionFloors || []).forEach((sf: any) => {
    if (sf.floorId) sfByFloor.set(sf.floorId, sf);
    if (sf.floorCodeSnapshot) sfByFloor.set(String(sf.floorCodeSnapshot).toUpperCase(), sf);
    if (sf.floor?.code) sfByFloor.set(String(sf.floor.code).toUpperCase(), sf);

    (sf.patrolChecks || []).forEach((chk: any) => {
      if (chk.roomId) checksByRoom.set(chk.roomId, chk);
      if (chk.roomCodeSnapshot) checksByRoom.set(String(chk.roomCodeSnapshot).toUpperCase(), chk);
    });
  });

  let checkedTotal = 0;
  allFloorsWithRooms.forEach(fl => {
    fl.rooms.forEach((rm: any) => {
      if (checksByRoom.has(rm.id) || checksByRoom.has(String(rm.code).toUpperCase())) {
        checkedTotal++;
      }
    });
  });

  const qrCount = (session.sessionFloors || []).filter((sf: any) => sf.qrValidated).length;
  const startTimeStr = formatWitaTime(session.startedAt) || slotMeta.startTime;
  const endTimeStr = session.completedAt ? formatWitaTime(session.completedAt) : (session.status === 'in_progress' ? 'Berjalan' : '—');
  const statusSuffix =
    session.status === 'completed'
      ? `Selesai Lengkap (${checkedTotal}/${totalActiveRooms} Ruang • ${qrCount}/${allFloorsWithRooms.length} QR)`
      : session.status === 'in_progress'
        ? `Sedang Berjalan (${checkedTotal}/${totalActiveRooms} Ruang)`
        : `Selesai Sebagian (${checkedTotal}/${totalActiveRooms} Ruang)`;

  let curRow = renderCetakBukuHeader(
    ws,
    logoImageId,
    11,
    'BUKU PATROLI',
    [
      ['Nama Petugas :', `${session.user?.name || 'Petugas Security'}${session.user?.employeeId ? ` (${session.user.employeeId})` : ''}`],
      ['Hari / Tanggal :', formatFullDayDateIndo(session.startedAt || session.patrolDate)],
    ],
    [
      ['PERIODE :', `${shiftLabel} (${slotMeta.startTime} - ${slotMeta.endTime} WITA) • Aktual: ${startTimeStr} - ${endTimeStr}`],
      ['Patroli ke :', `${effectiveSlot} — ${statusSuffix}`],
    ],
    'portrait'
  );

  // 2-Row Merged Header (exact Cetak Buku structure!)
  const hdrTop = curRow++;
  const hdrSub = curRow++;
  ws.getRow(hdrTop).height = 20;
  ws.getRow(hdrSub).height = 18;

  ws.mergeCells(`A${hdrTop}:A${hdrSub}`);
  ws.mergeCells(`B${hdrTop}:B${hdrSub}`);
  ws.mergeCells(`C${hdrTop}:C${hdrSub}`);
  ws.mergeCells(`D${hdrTop}:E${hdrTop}`);
  ws.mergeCells(`F${hdrTop}:G${hdrTop}`);
  ws.mergeCells(`H${hdrTop}:I${hdrTop}`);
  ws.mergeCells(`J${hdrTop}:J${hdrSub}`);
  ws.mergeCells(`K${hdrTop}:K${hdrSub}`);

  styleFormalHeaderCell(ws.getCell(`A${hdrTop}`), 'LOKASI LANTAI');
  styleFormalHeaderCell(ws.getCell(`B${hdrTop}`), 'NAMA RUANGAN');
  styleFormalHeaderCell(ws.getCell(`C${hdrTop}`), 'JAM');
  styleFormalHeaderCell(ws.getCell(`D${hdrTop}`), 'AC');
  styleFormalHeaderCell(ws.getCell(`F${hdrTop}`), 'LAMPU');
  styleFormalHeaderCell(ws.getCell(`H${hdrTop}`), 'MUSIC');
  styleFormalHeaderCell(ws.getCell(`J${hdrTop}`), 'KETERANGAN (situasi ruangan)');
  styleFormalHeaderCell(ws.getCell(`K${hdrTop}`), 'PARAF PJ. RUANGAN');

  styleFormalHeaderCell(ws.getCell(`D${hdrSub}`), 'ON');
  styleFormalHeaderCell(ws.getCell(`E${hdrSub}`), 'OFF');
  styleFormalHeaderCell(ws.getCell(`F${hdrSub}`), 'ON');
  styleFormalHeaderCell(ws.getCell(`G${hdrSub}`), 'OFF');
  styleFormalHeaderCell(ws.getCell(`H${hdrSub}`), 'ON');
  styleFormalHeaderCell(ws.getCell(`I${hdrSub}`), 'OFF');

  // Ensure all merged border cells in header have crisp black borders
  for (let r = hdrTop; r <= hdrSub; r++) {
    for (let c = 1; c <= 11; c++) {
      ws.getRow(r).getCell(c).border = BLACK_THIN_BORDER;
      ws.getRow(r).getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.headerGray } };
    }
  }

  ws.views = [{ state: 'frozen', ySplit: hdrSub, showGridLines: false }];
  ws.pageSetup.printTitlesRow = `${hdrTop}:${hdrSub}`;

  // Render all 12 floors & 134 rooms (ordered Lantai 11 -> SB or SB -> Lantai 11; physical SB -> Lantai 11)
  for (const fl of allFloorsWithRooms) {
    if (!fl.rooms || fl.rooms.length === 0) continue;
    const sf = sfByFloor.get(fl.id) || sfByFloor.get(String(fl.code).toUpperCase());
    const floorStartRow = curRow;

    fl.rooms.forEach((rm: any, idx: number) => {
      const rNum = curRow++;
      const row = ws.getRow(rNum);
      const chk = checksByRoom.get(rm.id) || checksByRoom.get(String(rm.code).toUpperCase());

      const acOn = rm.hasAc && chk?.acStatus === 'on' ? '✓' : '';
      const acOff = rm.hasAc && chk?.acStatus === 'off' ? '✓' : '';
      const lightOn = chk?.lightStatus === 'on' ? '✓' : '';
      const lightOff = chk?.lightStatus === 'off' ? '✓' : '';
      const rawMusic = (chk?.checklistValues as any)?.['Music'] || (chk?.checklistValues as any)?.['music'];
      const musicOn = rm.hasMusic && rawMusic === 'on' ? '✓' : '';
      const musicOff = rm.hasMusic && rawMusic === 'off' ? '✓' : '';

      const remarkText = chk?.remarks && chk.remarks.trim() && chk.remarks.trim() !== '-'
        ? chk.remarks.trim()
        : (chk?.condition === 'finding' ? 'Ada temuan kendala' : '');

      const values = [
        idx === 0 ? `${fl.name}${sf?.qrValidated ? '\n(QR ✓)' : ''}` : '',
        rm.name,
        chk ? formatWitaTime(chk.checkedAt) : '',
        acOn,
        acOff,
        lightOn,
        lightOff,
        musicOn,
        musicOff,
        remarkText,
        '',
      ];

      values.forEach((val, cIdx) => {
        const cell = row.getCell(cIdx + 1);
        cell.value = val;
        cell.font = {
          name: 'Arial',
          size: cIdx >= 3 && cIdx <= 8 ? 11 : 9.5,
          bold: cIdx === 0 || (cIdx >= 3 && cIdx <= 8),
          color: { argb: PALETTE.black },
        };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: {
            argb:
              cIdx === 0
                ? PALETTE.floorCellGray
                : (!rm.hasAc && (cIdx === 3 || cIdx === 4)) || (!rm.hasMusic && (cIdx === 7 || cIdx === 8))
                  ? PALETTE.disabledCell
                  : PALETTE.white,
          },
        };
        cell.alignment = {
          vertical: 'middle',
          horizontal: cIdx === 1 || cIdx === 9 ? 'left' : 'center',
          wrapText: cIdx === 0 || cIdx === 1 || cIdx === 9,
        };
        cell.border = BLACK_THIN_BORDER;
      });

      if (chk?.condition === 'finding') {
        applyToneFill(row.getCell(10), 'warn');
        row.getCell(10).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      }

      row.height = remarkText.length > 36 ? 26 : 18.5;
    });

    const floorEndRow = curRow - 1;
    if (floorEndRow > floorStartRow) {
      ws.mergeCells(`A${floorStartRow}:A${floorEndRow}`);
      const mergedFloorCell = ws.getCell(`A${floorStartRow}`);
      mergedFloorCell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      mergedFloorCell.font = { name: 'Arial', size: 10, bold: true, color: { argb: PALETTE.black } };
      mergedFloorCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.floorCellGray } };
    }
  }

  // Optional Session Notes Box
  const cleanedNotes = cleanSessionNotes(session.notes, session.status);
  if (cleanedNotes && cleanedNotes !== 'Aman terkendali' && cleanedNotes !== '—') {
    curRow++;
    ws.mergeCells(`A${curRow}:K${curRow}`);
    const noteCell = ws.getCell(`A${curRow}`);
    noteCell.value = `Catatan Sesi Patroli: ${cleanedNotes}`;
    noteCell.font = { name: 'Arial', size: 9.5, italic: true, color: { argb: PALETTE.textDark } };
    noteCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.subHeaderGray } };
    noteCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    for (let c = 1; c <= 11; c++) ws.getRow(curRow).getCell(c).border = BLACK_THIN_BORDER;
    ws.getRow(curRow).height = 20;
  }

  // Official Cetak Buku Signatures
  renderCetakBukuSignatures(
    ws,
    curRow,
    11,
    'Petugas patroli',
    session.user?.name ? `${session.user.name.toUpperCase()} (SECURITY)` : 'SECURITY',
    'Mengetahui',
    'PJ. SECURITY'
  );
}

// ============================================================================
// MAIN GET HANDLER
// ============================================================================
export async function GET(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'supervisor' && auth.role !== 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const sessionId = searchParams.get('sessionId');
    const printedAtStr =
      new Date().toLocaleString('id-ID', {
        timeZone: 'Asia/Makassar',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }) + ' WITA';

    const [allFloorsWithRooms, dbSchedules, logoBuf] = await Promise.all([
      prisma.floor.findMany({
        where: { isActive: true },
        include: {
          rooms: {
            where: { isActive: true },
            orderBy: { patrolOrder: 'asc' },
          },
        },
        orderBy: { sortOrder: 'asc' },
      }),
      prisma.patrolSchedule.findMany({
        where: { isActive: true },
        orderBy: { patrolNumber: 'asc' },
      }),
      loadHospitalLogoBuffer(),
    ]);

    const schedulesForSlots = dbSchedules.length >= 8 ? dbSchedules : STANDARD_SLOTS;
    const totalActiveRooms = allFloorsWithRooms.reduce((sum, fl) => sum + fl.rooms.length, 0) || 134;
    const totalActiveFloors = allFloorsWithRooms.length || 12;

    const floorSortMap = new Map<string, number>();
    allFloorsWithRooms.forEach((fl, idx) => {
      const rank = typeof fl.sortOrder === 'number' ? fl.sortOrder : idx;
      floorSortMap.set(fl.id.toUpperCase(), rank);
      floorSortMap.set(fl.code.toUpperCase(), rank);
      floorSortMap.set(fl.name.toUpperCase(), rank);
    });

    const wb = new ExcelJS.Workbook();
    wb.creator = 'RS Mata JEC ORBITA - Security Patrol';
    wb.created = new Date();

    const logoImageId = logoBuf
      ? wb.addImage({ buffer: logoBuf as any, extension: 'png' })
      : null;

    // ========================================================================
    // MODE A: SINGLE SESSION PATROL LOGBOOK (?sessionId=...)
    // ========================================================================
    if (sessionId) {
      const session = await prisma.patrolSession.findUnique({
        where: { id: sessionId },
        include: {
          user: { select: { name: true, employeeId: true } },
          schedule: true,
          shift: true,
          sessionFloors: {
            include: {
              floor: true,
              patrolChecks: {
                include: {
                  user: { select: { name: true, employeeId: true } },
                  room: { select: { name: true, code: true, patrolOrder: true, hasAc: true, hasLight: true, hasMusic: true } },
                },
              },
            },
          },
          findings: {
            include: {
              user: { select: { name: true } },
              room: { select: { name: true, code: true } },
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      if (!session) {
        return NextResponse.json({ error: 'Sesi patroli tidak ditemukan' }, { status: 404 });
      }

      const effectiveSlot = resolveEffectivePatrolNumber(session, schedulesForSlots);
      const sessionDateIso = session.startedAt
        ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(session.startedAt)
        : session.patrolDate.toISOString().split('T')[0];

      // Sheet 1: Exact Cetak Buku Patroli
      const wsBuku = wb.addWorksheet(`Buku Patroli #${effectiveSlot}`);
      populateBukuPatroliSessionSheet(wsBuku, logoImageId, session, allFloorsWithRooms, schedulesForSlots, totalActiveRooms);

      // Sheet 2: Temuan Kendala (jika ada atau ringkas Nihil)
      const wsFind = wb.addWorksheet('Temuan Kendala');
      wsFind.columns = [
        { width: 6 },
        { width: 16 },
        { width: 14 },
        { width: 18 },
        { width: 26 },
        { width: 16 },
        { width: 42 },
        { width: 18 },
        { width: 20 },
      ];
      let fRow = renderCetakBukuHeader(
        wsFind,
        logoImageId,
        9,
        'DAFTAR TEMUAN KENDALA PATROLI',
        [
          ['Nama Petugas :', session.user?.name || 'Petugas Security'],
          ['Hari / Tanggal :', formatFullDayDateIndo(session.startedAt || session.patrolDate)],
        ],
        [
          ['Patroli ke :', `${effectiveSlot}`],
          ['Total Temuan :', `${session.findings.length} Laporan`],
        ],
        'landscape'
      );

      const fHdr = fRow++;
      wsFind.getRow(fHdr).height = 24;
      ['NO', 'NO. TIKET', 'JAM (WITA)', 'LANTAI', 'RUANGAN', 'KATEGORI', 'DESKRIPSI KENDALA', 'STATUS', 'PELAPOR'].forEach((h, i) => {
        styleFormalHeaderCell(wsFind.getRow(fHdr).getCell(i + 1), h);
      });
      wsFind.views = [{ state: 'frozen', ySplit: fHdr, showGridLines: false }];

      if (session.findings.length === 0) {
        const r = wsFind.getRow(fRow++);
        r.height = 22;
        wsFind.mergeCells(`B${r.number}:I${r.number}`);
        r.getCell(1).value = '—';
        r.getCell(2).value = 'NIHIL — Tidak ditemukan kendala fasilitas/keamanan pada sesi patroli ini (Situasi Aman Terkendali).';
        for (let c = 1; c <= 9; c++) {
          r.getCell(c).border = BLACK_THIN_BORDER;
          r.getCell(c).font = { name: 'Arial', size: 9.5, color: { argb: PALETTE.textDark } };
          r.getCell(c).alignment = { vertical: 'middle', horizontal: c === 1 ? 'center' : 'left' };
        }
      } else {
        session.findings.forEach((f, idx) => {
          const r = wsFind.getRow(fRow++);
          r.height = 21;
          const stLabel = f.status === 'resolved' ? 'SELESAI' : f.status === 'in_progress' ? 'PROSES' : 'BARU';
          const vals = [
            idx + 1,
            f.findingNumber,
            formatWitaTime(f.createdAt),
            f.floorNameSnapshot || '—',
            f.roomNameSnapshot || f.room?.name || '—',
            String(f.category || '').toUpperCase(),
            f.description,
            stLabel,
            f.user?.name || session.user?.name || 'Petugas',
          ];
          vals.forEach((v, i) => {
            const cell = r.getCell(i + 1);
            cell.value = v;
            cell.font = { name: 'Arial', size: 9.5, color: { argb: PALETTE.black } };
            cell.border = BLACK_THIN_BORDER;
            cell.alignment = {
              vertical: 'middle',
              horizontal: [0, 1, 2, 5, 7].includes(i) ? 'center' : 'left',
              wrapText: i === 6,
            };
          });
          applyToneFill(r.getCell(8), f.status === 'resolved' ? 'success' : f.status === 'in_progress' ? 'warn' : 'danger');
        });
      }

      renderCetakBukuSignatures(
        wsFind,
        fRow,
        9,
        'Petugas patroli',
        session.user?.name ? `${session.user.name.toUpperCase()} (SECURITY)` : 'SECURITY',
        'Mengetahui',
        'PJ. SECURITY'
      );

      const buffer = await wb.xlsx.writeBuffer();
      const filenameSession = `Buku_Patroli_${effectiveSlot}_${sessionDateIso}.xlsx`;

      return new NextResponse(Buffer.from(buffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${filenameSession}"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    // ========================================================================
    // MODE B: PERIODIC REPORTS (daily, weekly, monthly, compliance, ranking)
    // ========================================================================
    const type = searchParams.get('type') || 'daily';
    const shiftParam = (searchParams.get('shift') || 'all').toLowerCase();
    const todayWitaStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(new Date());
    const dateParam = searchParams.get('date') || searchParams.get('endDate') || todayWitaStr;

    const parsedParts = dateParam.split('-').map(Number);
    const year = Number(searchParams.get('year')) || parsedParts[0] || new Date().getFullYear();
    const month = Number(searchParams.get('month')) || parsedParts[1] || new Date().getMonth() + 1;
    const day = parsedParts[2] || 1;

    const monthNamesIndo = [
      'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
      'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
    ];
    const targetMonthName = monthNamesIndo[month - 1] || `Bulan ${month}`;

    let startDate: Date;
    let endDate: Date;
    let periodLabel = '';
    let filenameSuffix = '';

    if (type === 'daily') {
      startDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
      endDate = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
      periodLabel = formatFullDayDateIndo(new Date(Date.UTC(year, month - 1, day, 4, 0, 0)));
      filenameSuffix = `Harian_${dateParam}`;
    } else if (type === 'weekly') {
      const target = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
      const dayOfWeek = target.getUTCDay();
      startDate = new Date(target);
      startDate.setUTCDate(target.getUTCDate() - dayOfWeek);
      startDate.setUTCHours(0, 0, 0, 0);

      endDate = new Date(startDate);
      endDate.setUTCDate(startDate.getUTCDate() + 6);
      endDate.setUTCHours(23, 59, 59, 999);

      const startStr = startDate.toISOString().split('T')[0];
      const endStr = endDate.toISOString().split('T')[0];
      periodLabel = `Mingguan (${startStr} s/d ${endStr})`;
      filenameSuffix = `Mingguan_${startStr}_sd_${endStr}`;
    } else if (type === 'compliance') {
      startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
      endDate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      periodLabel = `01 s/d ${new Date(year, month, 0).getDate()} ${targetMonthName} ${year}`;
      filenameSuffix = `Kepatuhan_Bulanan_${year}_${String(month).padStart(2, '0')}`;
    } else if (type === 'ranking') {
      startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
      endDate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      periodLabel = `Bulan ${targetMonthName} ${year}`;
      filenameSuffix = `Peringkat_Kinerja_${year}_${String(month).padStart(2, '0')}`;
    } else {
      startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
      endDate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      periodLabel = `Bulan ${targetMonthName} ${year}`;
      filenameSuffix = `Bulanan_${year}_${String(month).padStart(2, '0')}`;
    }

    const witaRangeStartUtc = new Date(startDate.getTime() - 8 * 3600 * 1000);
    const witaRangeEndUtc = new Date(endDate.getTime() - 8 * 3600 * 1000);

    const monthStart = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
    const monthEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
    const monthWitaStartUtc = new Date(monthStart.getTime() - 8 * 3600 * 1000);
    const monthWitaEndUtc = new Date(monthEnd.getTime() - 8 * 3600 * 1000);

    const [rawSessions, findings, monthlySessions, securityUsersForRanking] = await Promise.all([
      prisma.patrolSession.findMany({
        where: {
          OR: [
            { startedAt: { gte: witaRangeStartUtc, lte: witaRangeEndUtc } },
            { startedAt: null, patrolDate: { gte: startDate, lte: endDate } },
          ],
        },
        include: {
          user: { select: { name: true, employeeId: true } },
          schedule: { select: { name: true, startTime: true, endTime: true } },
          shift: { select: { name: true } },
          sessionFloors: {
            include: {
              floor: { select: { id: true, code: true, name: true, sortOrder: true } },
              patrolChecks: {
                include: {
                  user: { select: { name: true, employeeId: true } },
                  room: { select: { hasAc: true, hasLight: true, hasMusic: true, patrolOrder: true } },
                },
              },
            },
          },
        },
        orderBy: [{ startedAt: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.finding.findMany({
        where: {
          createdAt: { gte: witaRangeStartUtc, lte: witaRangeEndUtc },
        },
        include: {
          user: { select: { name: true, employeeId: true } },
          room: { select: { name: true, code: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.patrolSession.findMany({
        where: {
          OR: [
            { startedAt: { gte: monthWitaStartUtc, lte: monthWitaEndUtc } },
            { startedAt: null, patrolDate: { gte: monthStart, lte: monthEnd } },
          ],
        },
        include: {
          user: { select: { name: true, employeeId: true } },
          schedule: { select: { name: true, startTime: true, endTime: true } },
          sessionFloors: {
            include: {
              patrolChecks: {
                select: { id: true, roomId: true, condition: true, checkedAt: true },
              },
            },
          },
        },
        orderBy: [{ startedAt: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.user.findMany({
        where: { role: 'security', isActive: true },
        select: {
          id: true,
          name: true,
          employeeId: true,
          patrolSessions: {
            where: {
              OR: [
                { startedAt: { gte: monthWitaStartUtc, lte: monthWitaEndUtc } },
                { startedAt: null, patrolDate: { gte: monthStart, lte: monthEnd } },
              ],
            },
            select: {
              id: true,
              status: true,
              sessionFloors: {
                select: { _count: { select: { patrolChecks: true } } },
              },
            },
          },
          findings: {
            where: { createdAt: { gte: monthWitaStartUtc, lte: monthWitaEndUtc } },
            select: { id: true },
          },
          achievements: { select: { badge: true } },
        },
      }),
    ]);

    const sessions = rawSessions.filter(s => {
      if (shiftParam === 'all') return true;
      const shiftLabel = resolveHospitalShiftLabel(s.startedAt, s.shift?.name).toLowerCase();
      if (shiftParam === 'pagi') return shiftLabel.includes('pagi');
      if (shiftParam === 'malam') return shiftLabel.includes('malam');
      return true;
    });

    const shiftDisplayLabel =
      shiftParam === 'pagi'
        ? 'Shift Pagi (07:00 – 19:00 WITA)'
        : shiftParam === 'malam'
          ? 'Shift Malam (19:00 – 07:00 WITA)'
          : 'Semua Shift (Pagi & Malam)';

    // ========================================================================
    // SHEET BUILDER 1: MATRIKS KONTROL 8 SESI PATROLI (CETAK BUKU STYLE)
    // ========================================================================
    const buildMatrixSheet = () => {
      const ws = wb.addWorksheet('Matriks 8 Patroli');

      if (type === 'daily') {
        ws.columns = [
          { width: 17 }, // A: LOKASI LANTAI (Merged per floor!)
          { width: 30 }, // B: NAMA RUANGAN
          { width: 12 }, // C: P1
          { width: 12 }, // D: P2
          { width: 12 }, // E: P3
          { width: 12 }, // F: P4
          { width: 12 }, // G: P5
          { width: 12 }, // H: P6
          { width: 12 }, // I: P7
          { width: 12 }, // J: P8
          { width: 11 }, // K: TOTAL CEK
        ];

        const slotSessionMap = new Map<number, typeof sessions[0]>();
        sessions.forEach(s => {
          const primarySlot = resolveEffectivePatrolNumber(s, schedulesForSlots);
          if (!slotSessionMap.has(primarySlot)) {
            slotSessionMap.set(primarySlot, s);
          } else {
            const existing = slotSessionMap.get(primarySlot)!;
            const sChecks = s.sessionFloors.reduce((acc, sf) => acc + sf.patrolChecks.length, 0);
            const eChecks = existing.sessionFloors.reduce((acc, sf) => acc + sf.patrolChecks.length, 0);
            if (primarySlot < 8 && !slotSessionMap.has(primarySlot + 1) && sChecks >= 50) {
              slotSessionMap.set(primarySlot + 1, s);
            } else if (sChecks > eChecks) {
              slotSessionMap.set(primarySlot, s);
            }
          }
        });

        const matrixCheckMap = new Map<string, { condition: string; timeStr: string }>();
        for (const [slotNum, sess] of slotSessionMap.entries()) {
          for (const sf of sess.sessionFloors) {
            for (const c of sf.patrolChecks) {
              const tStr = formatWitaTime(c.checkedAt);
              matrixCheckMap.set(`${c.roomId}_p${slotNum}`, { condition: c.condition, timeStr: tStr });
              if (c.roomCodeSnapshot) {
                matrixCheckMap.set(`${c.roomCodeSnapshot.toUpperCase()}_p${slotNum}`, { condition: c.condition, timeStr: tStr });
              }
            }
          }
        }

        let mRow = renderCetakBukuHeader(
          ws,
          logoImageId,
          11,
          'MATRIKS KONTROL 8 SESI PATROLI HARIAN',
          [
            ['Hari / Tanggal :', periodLabel],
            ['Filter Shift :', shiftDisplayLabel],
          ],
          [
            ['Cakupan Standar :', `${totalActiveFloors} Lantai • ${totalActiveRooms} Ruangan Aktif`],
            ['Sesi Terlaksana :', `${slotSessionMap.size} dari 8 Slot Patroli`],
          ],
          'landscape'
        );

        // 2-Row Formal Header: Shift Malam / Shift Pagi grouping + Patroli #1..#8
        const hTop = mRow++;
        const hSub = mRow++;
        ws.getRow(hTop).height = 20;
        ws.getRow(hSub).height = 26;

        ws.mergeCells(`A${hTop}:A${hSub}`);
        ws.mergeCells(`B${hTop}:B${hSub}`);
        ws.mergeCells(`C${hTop}:E${hTop}`); // P1-P3 (00:00-09:00)
        ws.mergeCells(`F${hTop}:H${hTop}`); // P4-P6 (09:00-18:00)
        ws.mergeCells(`I${hTop}:J${hTop}`); // P7-P8 (18:00-00:00)
        ws.mergeCells(`K${hTop}:K${hSub}`);

        styleFormalHeaderCell(ws.getCell(`A${hTop}`), 'LOKASI LANTAI');
        styleFormalHeaderCell(ws.getCell(`B${hTop}`), 'NAMA RUANGAN');
        styleFormalHeaderCell(ws.getCell(`C${hTop}`), 'DINI HARI & PAGI AWAL (00:00 – 09:00)');
        styleFormalHeaderCell(ws.getCell(`F${hTop}`), 'SHIFT PAGI (09:00 – 18:00)');
        styleFormalHeaderCell(ws.getCell(`I${hTop}`), 'SHIFT MALAM (18:00 – 00:00)');
        styleFormalHeaderCell(ws.getCell(`K${hTop}`), 'TOTAL');

        STANDARD_SLOTS.forEach((sl, idx) => {
          const s = slotSessionMap.get(sl.patrolNumber);
          const actual = s?.startedAt ? formatWitaTime(s.startedAt) : `${sl.startTime}-${sl.endTime}`;
          styleFormalHeaderCell(ws.getRow(hSub).getCell(3 + idx), `PATROLI #${sl.patrolNumber}\n(${actual})`);
        });

        for (let r = hTop; r <= hSub; r++) {
          for (let c = 1; c <= 11; c++) {
            ws.getRow(r).getCell(c).border = BLACK_THIN_BORDER;
            ws.getRow(r).getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.headerGray } };
          }
        }

        ws.views = [{ state: 'frozen', ySplit: hSub, xSplit: 2, showGridLines: false }];
        ws.pageSetup.printTitlesRow = `${hTop}:${hSub}`;

        for (const fl of allFloorsWithRooms) {
          if (!fl.rooms || fl.rooms.length === 0) continue;
          const floorStart = mRow;

          fl.rooms.forEach((rm: any, idx: number) => {
            const rNum = mRow++;
            const row = ws.getRow(rNum);
            row.height = 18.5;

            row.getCell(1).value = idx === 0 ? fl.name : '';
            row.getCell(2).value = rm.name;

            let doneCnt = 0;
            for (let p = 1; p <= 8; p++) {
              const cell = row.getCell(2 + p);
              const chk = matrixCheckMap.get(`${rm.id}_p${p}`) || matrixCheckMap.get(`${rm.code.toUpperCase()}_p${p}`);
              if (chk) {
                doneCnt++;
                if (chk.condition === 'finding') {
                  cell.value = '! Temuan';
                  applyToneFill(cell, 'warn');
                } else {
                  cell.value = chk.timeStr ? `✓ ${chk.timeStr}` : '✓';
                  applyToneFill(cell, 'success');
                }
              } else {
                cell.value = '';
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.white } };
                cell.font = { name: 'Arial', size: 9, color: { argb: PALETTE.textMuted } };
              }
              cell.alignment = { vertical: 'middle', horizontal: 'center' };
              cell.border = BLACK_THIN_BORDER;
            }

            row.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.floorCellGray } };
            row.getCell(1).font = { name: 'Arial', size: 9.5, bold: true, color: { argb: PALETTE.black } };
            row.getCell(1).alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
            row.getCell(1).border = BLACK_THIN_BORDER;

            row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.white } };
            row.getCell(2).font = { name: 'Arial', size: 9.5, color: { argb: PALETTE.black } };
            row.getCell(2).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
            row.getCell(2).border = BLACK_THIN_BORDER;

            row.getCell(11).value = `${doneCnt}/8`;
            row.getCell(11).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.subHeaderGray } };
            row.getCell(11).font = { name: 'Arial', size: 9.5, bold: true, color: { argb: PALETTE.black } };
            row.getCell(11).alignment = { vertical: 'middle', horizontal: 'center' };
            row.getCell(11).border = BLACK_THIN_BORDER;
          });

          const floorEnd = mRow - 1;
          if (floorEnd > floorStart) {
            ws.mergeCells(`A${floorStart}:A${floorEnd}`);
          }
        }

        // Clean Summary Rows at Bottom of Matrix
        const summaryRowsSpec: { label: string; getVal: (p: number) => string }[] = [
          {
            label: 'JUMLAH RUANGAN DICEK',
            getVal: (p) => {
              const s = slotSessionMap.get(p);
              if (!s) return '—';
              const u = new Set(s.sessionFloors.flatMap(sf => sf.patrolChecks.map(c => c.roomId || c.roomCodeSnapshot))).size;
              return `${u}/${totalActiveRooms}`;
            },
          },
          {
            label: 'JAM MULAI – SELESAI',
            getVal: (p) => {
              const s = slotSessionMap.get(p);
              if (!s?.startedAt) return '—';
              return `${formatWitaTime(s.startedAt)}-${s.completedAt ? formatWitaTime(s.completedAt) : '...'}`;
            },
          },
          {
            label: 'PETUGAS PATROLI',
            getVal: (p) => slotSessionMap.get(p)?.user?.name || '—',
          },
        ];

        summaryRowsSpec.forEach(spec => {
          const rNum = mRow++;
          ws.mergeCells(`A${rNum}:B${rNum}`);
          const lbl = ws.getCell(`A${rNum}`);
          lbl.value = spec.label;
          lbl.font = { name: 'Arial', size: 9, bold: true, color: { argb: PALETTE.black } };
          lbl.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.headerGray } };
          lbl.alignment = { vertical: 'middle', horizontal: 'right' };

          for (let p = 1; p <= 8; p++) {
            const c = ws.getRow(rNum).getCell(2 + p);
            c.value = spec.getVal(p);
            c.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: PALETTE.black } };
            c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.subHeaderGray } };
            c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          }
          ws.getRow(rNum).getCell(11).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.headerGray } };
          for (let c = 1; c <= 11; c++) ws.getRow(rNum).getCell(c).border = BLACK_THIN_BORDER;
          ws.getRow(rNum).height = 21;
        });

        renderCetakBukuSignatures(ws, mRow, 11, 'Diverifikasi Oleh,', 'PJ. SECURITY / DANRU', 'Mengetahui,', 'KA. INSTALASI K3RS / SARPRAS');
      } else {
        // Weekly / Monthly Matrix: Date x 8 Patrol Slots
        ws.columns = [
          { width: 13 }, // A: TANGGAL
          { width: 10 }, // B: HARI
          { width: 17 }, // C..J: P1..P8
          { width: 17 },
          { width: 17 },
          { width: 17 },
          { width: 17 },
          { width: 17 },
          { width: 17 },
          { width: 17 },
          { width: 12 }, // K: TOTAL SESI
        ];

        let mRow = renderCetakBukuHeader(
          ws,
          logoImageId,
          11,
          'MATRIKS PELAKSANAAN 8 SESI PATROLI PER TANGGAL',
          [
            ['Periode Laporan :', periodLabel],
            ['Filter Shift :', shiftDisplayLabel],
          ],
          [
            ['Target Harian :', '8 Sesi Patroli / Hari (Per 3 Jam mulai 00:00 WITA)'],
            ['Dicetak Pada :', printedAtStr],
          ],
          'landscape'
        );

        const hdr = mRow++;
        ws.getRow(hdr).height = 28;
        [
          'TANGGAL',
          'HARI',
          ...STANDARD_SLOTS.map(sl => `PATROLI #${sl.patrolNumber}\n(${sl.startTime}-${sl.endTime})`),
          'TOTAL SESI',
        ].forEach((h, i) => styleFormalHeaderCell(ws.getRow(hdr).getCell(i + 1), h));
        ws.views = [{ state: 'frozen', ySplit: hdr, xSplit: 2, showGridLines: false }];
        ws.pageSetup.printTitlesRow = `${hdr}:${hdr}`;

        const daySessMap = new Map<string, typeof sessions[0]>();
        sessions.forEach(s => {
          const dStr = s.startedAt
            ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(s.startedAt)
            : s.patrolDate.toISOString().split('T')[0];
          const slot = resolveEffectivePatrolNumber(s, schedulesForSlots);
          const key = `${dStr}_${slot}`;
          if (!daySessMap.has(key)) daySessMap.set(key, s);
          else if (slot < 8 && !daySessMap.has(`${dStr}_${slot + 1}`)) daySessMap.set(`${dStr}_${slot + 1}`, s);
        });

        const dayNames = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
        const cur = new Date(startDate);
        while (cur <= endDate) {
          const dStr = cur.toISOString().split('T')[0];
          if (dStr > todayWitaStr && type === 'monthly') {
            cur.setUTCDate(cur.getUTCDate() + 1);
            continue;
          }
          const r = ws.getRow(mRow++);
          r.height = 26;
          r.getCell(1).value = dStr;
          r.getCell(2).value = dayNames[cur.getUTCDay()];
          [1, 2].forEach(c => {
            r.getCell(c).font = { name: 'Arial', size: 9, bold: c === 1, color: { argb: PALETTE.black } };
            r.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c === 1 ? PALETTE.floorCellGray : PALETTE.white } };
            r.getCell(c).alignment = { vertical: 'middle', horizontal: 'center' };
            r.getCell(c).border = BLACK_THIN_BORDER;
          });

          let runCnt = 0;
          for (let p = 1; p <= 8; p++) {
            const cell = r.getCell(2 + p);
            const sess = daySessMap.get(`${dStr}_${p}`);
            if (sess) {
              runCnt++;
              const uniq = new Set(sess.sessionFloors.flatMap(sf => sf.patrolChecks.map(c => c.roomId || c.roomCodeSnapshot))).size;
              const shortName = (sess.user?.name || 'Petugas').split(' ').slice(0, 2).join(' ');
              cell.value = `${sess.status === 'completed' ? '✓' : '⏳'} ${uniq}/${totalActiveRooms}\n${shortName}`;
              applyToneFill(cell, sess.status === 'completed' ? 'success' : 'warn');
            } else {
              cell.value = '—';
              cell.font = { name: 'Arial', size: 9, color: { argb: PALETTE.textMuted } };
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.white } };
            }
            cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
            cell.border = BLACK_THIN_BORDER;
          }

          r.getCell(11).value = `${runCnt}/8`;
          r.getCell(11).font = { name: 'Arial', size: 9.5, bold: true, color: { argb: PALETTE.black } };
          r.getCell(11).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.subHeaderGray } };
          r.getCell(11).alignment = { vertical: 'middle', horizontal: 'center' };
          r.getCell(11).border = BLACK_THIN_BORDER;

          cur.setUTCDate(cur.getUTCDate() + 1);
        }

        renderCetakBukuSignatures(ws, mRow, 11, 'Diverifikasi Oleh,', 'PJ. SECURITY / DANRU', 'Mengetahui,', 'KA. INSTALASI K3RS / SARPRAS');
      }
    };

    // ========================================================================
    // SHEET BUILDER 2: FORM KEPATUHAN BULANAN (2 SISI SEJAJAR: TGL 1-16 & 17-31)
    // ========================================================================
    const buildComplianceMonthlySheet = () => {
      const ws = wb.addWorksheet('Form Kepatuhan Bulanan');
      const daysInTargetMonth = new Date(year, month, 0).getDate();

      ws.columns = [
        { width: 6.5 }, // A: Tgl (1-16)
        { width: 13 },  // B: Jadwal
        { width: 17 },  // C: Realisasi
        { width: 11 },  // D: % Kepatuhan
        { width: 11 },  // E: Ruangan
        { width: 20 },  // F: Petugas
        { width: 20 },  // G: Keterangan
        { width: 2.5 }, // H: Gutter
        { width: 6.5 }, // I: Tgl (17-31)
        { width: 13 },  // J: Jadwal
        { width: 17 },  // K: Realisasi
        { width: 11 },  // L: % Kepatuhan
        { width: 11 },  // M: Ruangan
        { width: 20 },  // N: Petugas
        { width: 20 },  // O: Keterangan
      ];

      const complianceMap = new Map<string, typeof monthlySessions[0]>();
      monthlySessions.forEach(s => {
        const dStr = s.startedAt
          ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(s.startedAt)
          : s.patrolDate.toISOString().split('T')[0];
        const slot = resolveEffectivePatrolNumber(s, schedulesForSlots);
        const key = `${dStr}_${slot}`;
        const sCount = new Set(s.sessionFloors.flatMap(sf => sf.patrolChecks.map(c => c.roomId || c.id))).size;

        if (!complianceMap.has(key)) {
          complianceMap.set(key, s);
        } else {
          const existing = complianceMap.get(key)!;
          const eCount = new Set(existing.sessionFloors.flatMap(sf => sf.patrolChecks.map(c => c.roomId || c.id))).size;
          if (slot < 8 && !complianceMap.has(`${dStr}_${slot + 1}`) && sCount >= 50) {
            complianceMap.set(`${dStr}_${slot + 1}`, s);
          } else if (sCount > eCount) {
            complianceMap.set(key, s);
          }
        }
      });

      const completedMonthCount = monthlySessions.filter(s => s.status === 'completed').length;

      let cRow = renderCetakBukuHeader(
        ws,
        logoImageId,
        15,
        `FORM KEPATUHAN PATROLI KEAMANAN — ${targetMonthName.toUpperCase()} ${year}`,
        [
          ['Periode Bulan :', `01 s/d ${daysInTargetMonth} ${targetMonthName} ${year}`],
          ['Standar Patroli :', `8 Sesi / Hari (Per 3 Jam mulai 00:00 WITA) • ${totalActiveRooms} Ruangan`],
        ],
        [
          ['Total Sesi Tercatat :', `${monthlySessions.length} Sesi (${completedMonthCount} Selesai Penuh 100%)`],
          ['Dicetak Pada :', printedAtStr],
        ],
        'landscape'
      );

      const hdrRow = cRow++;
      ws.getRow(hdrRow).height = 24;
      const sideCols = ['TGL', 'JAM JADWAL', 'JAM AKTUAL', '% CAPAI', 'RUANGAN', 'PETUGAS SECURITY', 'KETERANGAN'];
      sideCols.forEach((h, i) => {
        styleFormalHeaderCell(ws.getRow(hdrRow).getCell(1 + i), h);
        styleFormalHeaderCell(ws.getRow(hdrRow).getCell(9 + i), h);
      });
      ws.getRow(hdrRow).getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.white } };

      ws.views = [{ state: 'frozen', ySplit: hdrRow, showGridLines: false }];
      ws.pageSetup.printTitlesRow = `${hdrRow}:${hdrRow}`;

      const fillComplianceSide = (row: ExcelJS.Row, colOffset: number, dayNum: number, slotIdx: number, validDay: boolean) => {
        if (!validDay) {
          for (let i = 0; i < 7; i++) {
            row.getCell(colOffset + i).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.white } };
          }
          return;
        }

        const sch = STANDARD_SLOTS[slotIdx];
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
        const isFuture = dateStr > todayWitaStr;
        const sess = complianceMap.get(`${dateStr}_${sch.patrolNumber}`);

        let actualStr = '';
        let rateStr = isFuture ? '' : '0%';
        let roomStr = isFuture ? '' : `0/${totalActiveRooms}`;
        let officerStr = '';
        let ketStr = isFuture ? '' : '—';
        let tone: 'success' | 'warn' | 'danger' | null = null;

        if (sess) {
          const allChk = sess.sessionFloors.flatMap(sf => sf.patrolChecks);
          const uniq = new Set(allChk.map(c => c.roomId || c.id)).size;
          let rate = totalActiveRooms > 0 ? Math.min(100, Math.round((uniq / totalActiveRooms) * 100)) : 100;
          if (sess.status === 'completed' && uniq >= totalActiveRooms) rate = 100;
          const fCnt = allChk.filter(c => c.condition === 'finding').length;

          if (sess.startedAt) {
            const st = formatWitaTime(sess.startedAt);
            const en = sess.completedAt ? formatWitaTime(sess.completedAt) : '...';
            actualStr = `${st} - ${en}`;
          }
          rateStr = `${rate}%`;
          roomStr = `${uniq}/${totalActiveRooms}`;
          officerStr = sess.user?.name || 'Petugas';
          ketStr = fCnt > 0 ? `${fCnt} Temuan` : (sess.status === 'completed' ? 'Lengkap' : 'Sebagian');
          tone = rate >= 100 && sess.status === 'completed' ? 'success' : rate >= 50 ? 'warn' : 'danger';
        }

        const vals = [
          slotIdx === 0 ? dayNum : '',
          `P${sch.patrolNumber} (${sch.startTime})`,
          actualStr,
          rateStr,
          roomStr,
          officerStr,
          ketStr,
        ];

        vals.forEach((v, idx) => {
          const cell = row.getCell(colOffset + idx);
          if (idx > 0 || slotIdx === 0) cell.value = v;
          cell.font = {
            name: 'Arial',
            size: 8.5,
            bold: idx === 0 || (idx === 5 && Boolean(sess)),
            color: { argb: sess || idx <= 1 ? PALETTE.black : PALETTE.textMuted },
          };
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: idx === 0 ? PALETTE.floorCellGray : PALETTE.white },
          };
          cell.alignment = {
            vertical: 'middle',
            horizontal: idx >= 5 ? 'left' : 'center',
            wrapText: idx >= 5,
          };
          cell.border = {
            top: slotIdx === 0 ? { style: 'medium', color: { argb: PALETTE.black } } : { style: 'thin', color: { argb: PALETTE.borderBlack } },
            bottom: slotIdx === 7 ? { style: 'medium', color: { argb: PALETTE.black } } : { style: 'thin', color: { argb: PALETTE.borderBlack } },
            left: idx === 0 ? { style: 'medium', color: { argb: PALETTE.black } } : { style: 'thin', color: { argb: PALETTE.borderBlack } },
            right: idx === 6 ? { style: 'medium', color: { argb: PALETTE.black } } : { style: 'thin', color: { argb: PALETTE.borderBlack } },
          };
        });

        if (tone) applyToneFill(row.getCell(colOffset + 3), tone);
      };

      const firstDataRow = cRow;
      for (let i = 0; i < 128; i++) {
        const leftDay = Math.floor(i / 8) + 1;
        const rightDay = leftDay + 16;
        const slotIdx = i % 8;

        const r = ws.getRow(cRow++);
        r.height = 17.5;
        fillComplianceSide(r, 1, leftDay, slotIdx, leftDay <= 16);
        r.getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PALETTE.white } };
        fillComplianceSide(r, 9, rightDay, slotIdx, rightDay <= daysInTargetMonth);
      }

      for (let dBlock = 0; dBlock < 16; dBlock++) {
        const startR = firstDataRow + dBlock * 8;
        const endR = startR + 7;
        ws.mergeCells(`A${startR}:A${endR}`);
        ws.getCell(`A${startR}`).font = { name: 'Arial', size: 11, bold: true, color: { argb: PALETTE.black } };
        ws.getCell(`A${startR}`).alignment = { vertical: 'middle', horizontal: 'center' };

        if (dBlock + 17 <= daysInTargetMonth) {
          ws.mergeCells(`I${startR}:I${endR}`);
          ws.getCell(`I${startR}`).font = { name: 'Arial', size: 11, bold: true, color: { argb: PALETTE.black } };
          ws.getCell(`I${startR}`).alignment = { vertical: 'middle', horizontal: 'center' };
        }
      }

      renderCetakBukuSignatures(ws, cRow, 15, 'Diverifikasi Oleh,', 'PJ. SECURITY / DANRU', 'Mengetahui,', 'KA. INSTALASI K3RS / SARPRAS');
    };

    // ========================================================================
    // SHEET BUILDER 3: REKAPITULASI SESI PATROLI
    // ========================================================================
    const buildSummarySheet = () => {
      const ws = wb.addWorksheet('Rekap Sesi Patroli');
      ws.columns = [
        { width: 6 },  // A: No
        { width: 13 }, // B: Tanggal
        { width: 21 }, // C: Slot Patroli
        { width: 13 }, // D: Shift
        { width: 19 }, // E: Jam Aktual
        { width: 22 }, // F: Nama Petugas
        { width: 13 }, // G: NIK
        { width: 12 }, // H: Lantai
        { width: 11 }, // I: QR Valid
        { width: 13 }, // J: Ruangan Cek
        { width: 12 }, // K: % Capai
        { width: 15 }, // L: Status
        { width: 28 }, // M: Keterangan
      ];

      const completedCount = sessions.filter(s => s.status === 'completed').length;
      const compPct = sessions.length > 0 ? Math.round((completedCount / sessions.length) * 100) : 0;

      let rIdx = renderCetakBukuHeader(
        ws,
        logoImageId,
        13,
        'LAPORAN REKAPITULASI PELAKSANAAN PATROLI SECURITY',
        [
          ['Periode Laporan :', periodLabel],
          ['Filter Shift :', shiftDisplayLabel],
        ],
        [
          ['Ringkasan Sesi :', `${sessions.length} Sesi (${completedCount} Selesai Penuh • ${compPct}%)`],
          ['Temuan Kendala :', `${findings.length} Laporan Masuk (${findings.filter(f => f.status === 'resolved').length} Selesai)`],
        ],
        'landscape'
      );

      const hdr = rIdx++;
      ws.getRow(hdr).height = 25;
      [
        'NO',
        'TANGGAL',
        'SESI PATROLI (3 JAM)',
        'SHIFT',
        'MULAI – SELESAI',
        'NAMA PETUGAS',
        'NIK',
        'LANTAI',
        'SCAN QR',
        'RUANGAN',
        'CAPAIAN',
        'STATUS SESI',
        'KETERANGAN',
      ].forEach((h, i) => styleFormalHeaderCell(ws.getRow(hdr).getCell(i + 1), h));

      ws.views = [{ state: 'frozen', ySplit: hdr, showGridLines: false }];
      ws.pageSetup.printTitlesRow = `${hdr}:${hdr}`;

      if (sessions.length === 0) {
        const r = ws.getRow(rIdx++);
        r.height = 22;
        ws.mergeCells(`B${r.number}:M${r.number}`);
        r.getCell(1).value = '—';
        r.getCell(2).value = 'Belum ada data sesi patroli pada rentang tanggal & shift ini.';
        for (let c = 1; c <= 13; c++) {
          r.getCell(c).border = BLACK_THIN_BORDER;
          r.getCell(c).font = { name: 'Arial', size: 9.5, color: { argb: PALETTE.textMuted } };
        }
      } else {
        sessions.forEach((s, idx) => {
          const slotNum = resolveEffectivePatrolNumber(s, schedulesForSlots);
          const slotObj = schedulesForSlots.find(sc => sc.patrolNumber === slotNum) || STANDARD_SLOTS[slotNum - 1];
          const dateWita = s.startedAt
            ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(s.startedAt)
            : s.patrolDate.toISOString().split('T')[0];

          const uniq = new Set<string>();
          let fCnt = 0;
          s.sessionFloors.forEach(sf => {
            sf.patrolChecks.forEach(c => {
              const k = c.roomId || c.roomCodeSnapshot || c.id;
              if (!uniq.has(k)) {
                uniq.add(k);
                if (c.condition === 'finding') fCnt++;
              }
            });
          });

          const checkedRooms = uniq.size;
          const doneFloors = s.sessionFloors.filter(sf => sf.status === 'completed').length;
          const qrFloors = s.sessionFloors.filter(sf => sf.qrValidated).length;
          let rate = totalActiveRooms > 0 ? Math.min(100, Math.round((checkedRooms / totalActiveRooms) * 100)) : 100;
          if (s.status === 'completed' && checkedRooms >= totalActiveRooms) rate = 100;

          const st = formatWitaTime(s.startedAt);
          const en = s.completedAt ? formatWitaTime(s.completedAt) : (s.status === 'in_progress' ? '...' : '—');
          const dur = formatDurationMinutes(s.startedAt, s.completedAt);
          const timeCol = st ? `${st} - ${en}${dur ? ` (${dur})` : ''}` : '—';
          const statusLabel = s.status === 'completed' ? 'SELESAI (100%)' : s.status === 'in_progress' ? 'BERJALAN' : 'SEBAGIAN';
          const noteClean = cleanSessionNotes(s.notes, s.status);

          const r = ws.getRow(rIdx++);
          r.height = 20;
          const vals = [
            idx + 1,
            dateWita,
            `Patroli #${slotNum} (${slotObj.startTime}-${slotObj.endTime})`,
            resolveHospitalShiftLabel(s.startedAt, s.shift?.name),
            timeCol,
            s.user?.name || 'Petugas',
            s.user?.employeeId || '-',
            `${doneFloors}/${totalActiveFloors}`,
            `${qrFloors}/${totalActiveFloors}`,
            `${checkedRooms}/${totalActiveRooms}`,
            `${rate}%`,
            statusLabel,
            fCnt > 0 ? `${fCnt} Temuan • ${noteClean}` : noteClean,
          ];

          vals.forEach((v, i) => {
            const cell = r.getCell(i + 1);
            cell.value = v;
            cell.font = { name: 'Arial', size: 9.5, bold: i === 5, color: { argb: PALETTE.black } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: idx % 2 === 1 ? PALETTE.zebraRow : PALETTE.white } };
            cell.alignment = {
              vertical: 'middle',
              horizontal: [2, 5, 12].includes(i) ? 'left' : 'center',
              wrapText: i === 12,
            };
            cell.border = BLACK_THIN_BORDER;
          });

          applyToneFill(r.getCell(12), s.status === 'completed' ? 'success' : s.status === 'in_progress' ? 'warn' : 'danger');
        });
      }

      renderCetakBukuSignatures(ws, rIdx, 13, 'Diverifikasi Oleh,', 'PJ. SECURITY / DANRU', 'Mengetahui,', 'KA. INSTALASI K3RS / SARPRAS');
    };

    // ========================================================================
    // SHEET BUILDER 4: PERINGKAT KINERJA SECURITY
    // ========================================================================
    const buildRankingSheet = () => {
      const ws = wb.addWorksheet('Peringkat Security');
      ws.columns = [
        { width: 15 }, // A: Peringkat
        { width: 14 }, // B: NIK
        { width: 28 }, // C: Nama Petugas
        { width: 15 }, // D: Sesi Selesai
        { width: 15 }, // E: Sesi Sebagian
        { width: 18 }, // F: Total Ruangan
        { width: 15 }, // G: Ketuntasan
        { width: 16 }, // H: Temuan
        { width: 15 }, // I: Skor Disiplin
        { width: 26 }, // J: Penghargaan
      ];

      let rRow = renderCetakBukuHeader(
        ws,
        logoImageId,
        10,
        `LAPORAN PERINGKAT & DISIPLIN PETUGAS SECURITY — ${targetMonthName.toUpperCase()} ${year}`,
        [
          ['Periode Evaluasi :', `Bulan ${targetMonthName} ${year}`],
          ['Personel Aktif :', `${securityUsersForRanking.length} Petugas Security`],
        ],
        [
          ['Dasar Penilaian :', 'Sesi Selesai (+10), Ketuntasan, Temuan (+15), Tidak Lengkap (-20)'],
          ['Dicetak Pada :', printedAtStr],
        ],
        'landscape'
      );

      const hdr = rRow++;
      ws.getRow(hdr).height = 25;
      [
        'PERINGKAT',
        'NIK',
        'NAMA PETUGAS SECURITY',
        'SESI SELESAI',
        'SESI SEBAGIAN',
        'TOTAL RUANGAN CEK',
        'KETUNTASAN',
        'TEMUAN DILAPORKAN',
        'SKOR DISIPLIN',
        'PENGHARGAAN / BADGE',
      ].forEach((h, i) => styleFormalHeaderCell(ws.getRow(hdr).getCell(i + 1), h));

      ws.views = [{ state: 'frozen', ySplit: hdr, showGridLines: false }];

      const leaderboard = securityUsersForRanking
        .map(u => {
          const completed = u.patrolSessions.filter(s => s.status === 'completed').length;
          const incomplete = u.patrolSessions.filter(s => s.status === 'incomplete').length;
          const totalFinished = completed + incomplete;
          const totalRoomsChecked = u.patrolSessions.reduce(
            (sum, ps) => sum + ps.sessionFloors.reduce((fSum, sf) => fSum + sf._count.patrolChecks, 0),
            0
          );
          const onTimeRate = totalFinished > 0 ? Math.round((completed / totalFinished) * 100) : 0;
          const findingsCount = u.findings.length;
          const score = Math.max(0, completed * 10 + Math.round(onTimeRate * 0.5) + findingsCount * 15 - incomplete * 20);
          return {
            name: u.name,
            employeeId: u.employeeId || '-',
            completed,
            incomplete,
            totalRoomsChecked,
            onTimeRate,
            findingsCount,
            score,
            badges: u.achievements.map(a => a.badge).join(', ') || '—',
          };
        })
        .sort((a, b) => b.score - a.score || b.completed - a.completed || b.totalRoomsChecked - a.totalRoomsChecked);

      leaderboard.forEach((u, idx) => {
        const r = ws.getRow(rRow++);
        r.height = 21;
        const rankLabel = idx === 0 ? 'Juara 1' : idx === 1 ? 'Juara 2' : idx === 2 ? 'Juara 3' : `#${idx + 1}`;
        const vals = [
          rankLabel,
          u.employeeId,
          u.name,
          `${u.completed} Sesi`,
          `${u.incomplete} Sesi`,
          `${u.totalRoomsChecked} Ruangan`,
          `${u.onTimeRate}%`,
          `${u.findingsCount} Laporan`,
          u.score,
          u.badges,
        ];

        const rowBg = idx === 0 ? PALETTE.goldBg : idx === 1 ? PALETTE.silverBg : idx === 2 ? PALETTE.bronzeBg : PALETTE.white;

        vals.forEach((v, i) => {
          const cell = r.getCell(i + 1);
          cell.value = v;
          cell.font = { name: 'Arial', size: 9.5, bold: idx < 3 && (i <= 2 || i === 8), color: { argb: PALETTE.black } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowBg } };
          cell.alignment = { vertical: 'middle', horizontal: i === 2 || i === 9 ? 'left' : 'center' };
          cell.border = BLACK_THIN_BORDER;
        });

        if (u.completed + u.incomplete > 0) {
          applyToneFill(r.getCell(7), u.onTimeRate >= 90 ? 'success' : u.onTimeRate >= 70 ? 'warn' : 'danger');
        }
      });

      renderCetakBukuSignatures(ws, rRow, 10, 'Diverifikasi Oleh,', 'PJ. SECURITY / DANRU', 'Mengetahui,', 'KA. INSTALASI K3RS / SARPRAS');
    };

    // ========================================================================
    // SHEET BUILDER 5: BUKU TEMUAN KENDALA
    // ========================================================================
    const buildFindingsSheet = () => {
      const ws = wb.addWorksheet('Temuan Kendala');
      ws.columns = [
        { width: 6 },
        { width: 16 },
        { width: 20 },
        { width: 17 },
        { width: 26 },
        { width: 15 },
        { width: 42 },
        { width: 18 },
        { width: 20 },
      ];

      let fRow = renderCetakBukuHeader(
        ws,
        logoImageId,
        9,
        'BUKU REGISTER TEMUAN KENDALA FASILITAS & KEAMANAN',
        [
          ['Periode Laporan :', periodLabel],
          ['Total Laporan :', `${findings.length} Temuan`],
        ],
        [
          ['Tindak Lanjut :', `${findings.filter(f => f.status === 'resolved').length} Selesai • ${findings.filter(f => f.status !== 'resolved').length} Aktif`],
          ['Dicetak Pada :', printedAtStr],
        ],
        'landscape'
      );

      const hdr = fRow++;
      ws.getRow(hdr).height = 24;
      ['NO', 'NO. TIKET', 'TANGGAL & JAM', 'LANTAI', 'RUANGAN', 'KATEGORI', 'DESKRIPSI KENDALA', 'STATUS', 'PELAPOR'].forEach((h, i) =>
        styleFormalHeaderCell(ws.getRow(hdr).getCell(i + 1), h)
      );
      ws.views = [{ state: 'frozen', ySplit: hdr, showGridLines: false }];

      if (findings.length === 0) {
        const r = ws.getRow(fRow++);
        r.height = 22;
        ws.mergeCells(`B${r.number}:I${r.number}`);
        r.getCell(1).value = '—';
        r.getCell(2).value = 'NIHIL — Tidak ada laporan temuan kendala dalam rentang periode ini (Situasi Aman Terkendali).';
        for (let c = 1; c <= 9; c++) {
          r.getCell(c).border = BLACK_THIN_BORDER;
          r.getCell(c).font = { name: 'Arial', size: 9.5, color: { argb: PALETTE.textDark } };
        }
      } else {
        findings.forEach((f, idx) => {
          const r = ws.getRow(fRow++);
          r.height = 21;
          const stLabel = f.status === 'resolved' ? 'SELESAI' : f.status === 'in_progress' ? 'PROSES' : 'BARU';
          const vals = [
            idx + 1,
            f.findingNumber,
            `${formatShortDateIndo(f.createdAt)} ${formatWitaTime(f.createdAt)}`,
            f.floorNameSnapshot || 'Umum',
            f.roomNameSnapshot || f.room?.name || 'Umum',
            String(f.category || '').toUpperCase(),
            f.description,
            stLabel,
            f.user?.name || 'Petugas',
          ];
          vals.forEach((v, i) => {
            const cell = r.getCell(i + 1);
            cell.value = v;
            cell.font = { name: 'Arial', size: 9.5, color: { argb: PALETTE.black } };
            cell.border = BLACK_THIN_BORDER;
            cell.alignment = {
              vertical: 'middle',
              horizontal: [0, 1, 2, 5, 7].includes(i) ? 'center' : 'left',
              wrapText: i === 6,
            };
          });
          applyToneFill(r.getCell(8), f.status === 'resolved' ? 'success' : f.status === 'in_progress' ? 'warn' : 'danger');
        });
      }

      renderCetakBukuSignatures(ws, fRow, 9, 'Diverifikasi Oleh,', 'PJ. SECURITY / DANRU', 'Mengetahui,', 'KA. INSTALASI K3RS / SARPRAS');
    };

    // ========================================================================
    // ASSEMBLE SHEETS BY EXPORT TYPE (INCLUDING INDIVIDUAL BUKU PATROLI FOR DAILY!)
    // ========================================================================
    if (type === 'daily') {
      buildMatrixSheet();
      buildSummarySheet();
      // For Daily Export, ALSO include each completed/active session's exact "Buku Patroli #X" sheet (persis Cetak Buku!)
      const usedNames = new Set<string>(wb.worksheets.map(w => w.name));
      sessions.forEach((sess, idx) => {
        const slot = resolveEffectivePatrolNumber(sess, schedulesForSlots);
        let sheetName = `Buku Patroli #${slot}`;
        if (usedNames.has(sheetName)) sheetName = `Buku Patroli #${slot} (${idx + 1})`;
        usedNames.add(sheetName);
        const wsSess = wb.addWorksheet(sheetName);
        populateBukuPatroliSessionSheet(wsSess, logoImageId, sess, allFloorsWithRooms, schedulesForSlots, totalActiveRooms);
      });
      buildFindingsSheet();
    } else if (type === 'compliance') {
      buildComplianceMonthlySheet();
      buildRankingSheet();
      buildSummarySheet();
      buildFindingsSheet();
    } else if (type === 'ranking') {
      buildRankingSheet();
      buildComplianceMonthlySheet();
      buildSummarySheet();
    } else if (type === 'monthly') {
      buildComplianceMonthlySheet();
      buildMatrixSheet();
      buildSummarySheet();
      buildRankingSheet();
      buildFindingsSheet();
    } else {
      // weekly
      buildSummarySheet();
      buildMatrixSheet();
      buildFindingsSheet();
    }

    const buffer = await wb.xlsx.writeBuffer();
    const filename = `Laporan_Patroli_JEC_ORBITA_${filenameSuffix}.xlsx`;

    return new NextResponse(Buffer.from(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    console.error('Failed to export excel report:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
