import { NextRequest, NextResponse } from 'next/server';
import ExcelJS from 'exceljs';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { resolveEffectivePatrolNumber, getMakassarTimeParts } from '@/lib/shifts';

// ============================================================================
// CORPORATE STYLING CONSTANTS — RS MATA JEC ORBITA @ MAKASSAR
// ============================================================================
const COLORS = {
  navyDark: 'FF0F172A',
  navyPrimary: 'FF1E3A8A',
  navySub: 'FF1E40AF',
  skyAccent: 'FF0284C7',
  infoBg: 'FFEFF6FF',
  infoText: 'FF1E3A8A',
  zebraOdd: 'FFF8FAFC',
  white: 'FFFFFFFF',
  borderLight: 'FFCBD5E1',
  borderMedium: 'FF94A3B8',
  borderDark: 'FF475569',
  textPrimary: 'FF0F172A',
  textMuted: 'FF64748B',
  successBg: 'FFDCFCE7',
  successText: 'FF166534',
  warnBg: 'FFFEF3C7',
  warnText: 'FF92400E',
  dangerBg: 'FFFEE2E2',
  dangerText: 'FF991B1B',
  neutralBg: 'FFF1F5F9',
  neutralText: 'FF475569',
  floorGroupBg: 'FFE0F2FE',
  floorGroupText: 'FF0C4A6E',
  goldBg: 'FFFEF9C3',
  silverBg: 'FFF1F5F9',
  bronzeBg: 'FFFFEDD5',
};

const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: COLORS.borderLight } },
  left: { style: 'thin', color: { argb: COLORS.borderLight } },
  bottom: { style: 'thin', color: { argb: COLORS.borderLight } },
  right: { style: 'thin', color: { argb: COLORS.borderLight } },
};

const HEADER_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: COLORS.navyDark } },
  left: { style: 'thin', color: { argb: COLORS.borderMedium } },
  bottom: { style: 'medium', color: { argb: COLORS.navyDark } },
  right: { style: 'thin', color: { argb: COLORS.borderMedium } },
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

function formatWitaTime(dt?: Date | string | null, withSeconds = false): string {
  if (!dt) return '—';
  const d = dt instanceof Date ? dt : new Date(dt);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Makassar',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
    hour12: false,
  }).replace(/\./g, ':');
}

function formatWitaDateIndo(dt?: Date | string | null): string {
  if (!dt) return '—';
  const d = dt instanceof Date ? dt : new Date(dt);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('id-ID', {
    timeZone: 'Asia/Makassar',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatDurationMinutes(start?: Date | null, end?: Date | null): string {
  if (!start || !end) return '—';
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
  return 'Shift Reguler';
}

function cleanSessionNotes(raw?: string | null, status?: string): string {
  if (!raw || !raw.trim()) {
    return status === 'completed' ? 'Aman terkendali' : status === 'in_progress' ? 'Sedang berjalan' : '—';
  }
  let text = raw.trim();

  if (/\[OTOMATIS DITUTUP SISTEM/i.test(text)) {
    return 'Ditutup otomatis (>12 jam belum selesai penuh)';
  }

  const earlyMatch = text.match(/\[ALASAN BERAKHIR LEBIH AWAL:\s*([^\]]+)\]/i);
  if (earlyMatch) {
    const reason = earlyMatch[1].trim();
    const rest = text
      .replace(/\[ALASAN BERAKHIR LEBIH AWAL:[^\]]+\]/gi, '')
      .replace(/Putaran ronda baru/gi, '')
      .trim();
    if (reason.toLowerCase() === 'lainnya' && rest) {
      return `Selesai sebagian: ${rest}`;
    }
    return rest ? `Selesai sebagian (${reason}: ${rest})` : `Selesai sebagian (${reason})`;
  }

  text = text.replace(/Putaran ronda baru/gi, '').trim();
  text = text.replace(/\[E2E_AUTO_TEST\]/gi, '').trim();
  if (!text) {
    return status === 'completed' ? 'Aman terkendali' : '—';
  }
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

function applyCorporateBanner(
  ws: ExcelJS.Worksheet,
  totalCols: number,
  reportTitle: string,
  subtitleMeta: string,
  orientation: 'landscape' | 'portrait' = 'landscape'
): number {
  const lastCol = colLetter(totalCols);

  ws.pageSetup = {
    paperSize: 9, // A4
    orientation,
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    horizontalCentered: true,
    margins: {
      left: 0.3,
      right: 0.3,
      top: 0.35,
      bottom: 0.35,
      header: 0.2,
      footer: 0.2,
    },
  };

  // Row 1: Hospital Name
  ws.mergeCells(`A1:${lastCol}1`);
  const r1 = ws.getCell('A1');
  r1.value = 'RS MATA JEC ORBITA @ MAKASSAR';
  r1.font = { name: 'Calibri', size: 14, bold: true, color: { argb: COLORS.white } };
  r1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.navyDark } };
  r1.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(1).height = 26;

  // Row 2: Report Title
  ws.mergeCells(`A2:${lastCol}2`);
  const r2 = ws.getCell('A2');
  r2.value = reportTitle.toUpperCase();
  r2.font = { name: 'Calibri', size: 11.5, bold: true, color: { argb: COLORS.white } };
  r2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.navyPrimary } };
  r2.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(2).height = 22;

  // Row 3: Metadata Bar
  ws.mergeCells(`A3:${lastCol}3`);
  const r3 = ws.getCell('A3');
  r3.value = subtitleMeta;
  r3.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.infoText } };
  r3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.infoBg } };
  r3.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  r3.border = {
    bottom: { style: 'thin', color: { argb: COLORS.skyAccent } },
  };
  ws.getRow(3).height = 19;

  // Row 4: Clean spacer
  ws.getRow(4).height = 10;
  return 5;
}

function styleSectionTitleRow(ws: ExcelJS.Worksheet, rowNum: number, totalCols: number, title: string) {
  const lastCol = colLetter(totalCols);
  ws.mergeCells(`A${rowNum}:${lastCol}${rowNum}`);
  const cell = ws.getCell(`A${rowNum}`);
  cell.value = title;
  cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: COLORS.navyPrimary } };
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.infoBg } };
  cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  cell.border = {
    top: { style: 'thin', color: { argb: COLORS.borderMedium } },
    bottom: { style: 'thin', color: { argb: COLORS.navyPrimary } },
    left: { style: 'medium', color: { argb: COLORS.navyPrimary } },
    right: { style: 'thin', color: { argb: COLORS.borderMedium } },
  };
  ws.getRow(rowNum).height = 22;
}

function styleTableHeaderRow(ws: ExcelJS.Worksheet, rowNum: number, headers: string[], rowHeight = 26) {
  const row = ws.getRow(rowNum);
  row.height = rowHeight;
  headers.forEach((h, idx) => {
    const cell = row.getCell(idx + 1);
    cell.value = h;
    cell.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.white } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.navyPrimary } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = HEADER_BORDER;
  });
}

function applyBadgeCellStyle(cell: ExcelJS.Cell, tone: 'success' | 'warn' | 'danger' | 'neutral') {
  const map = {
    success: { bg: COLORS.successBg, fg: COLORS.successText, bold: true },
    warn: { bg: COLORS.warnBg, fg: COLORS.warnText, bold: true },
    danger: { bg: COLORS.dangerBg, fg: COLORS.dangerText, bold: true },
    neutral: { bg: COLORS.neutralBg, fg: COLORS.neutralText, bold: false },
  }[tone];

  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: map.bg } };
  cell.font = { name: 'Calibri', size: 9.5, bold: map.bold, color: { argb: map.fg } };
}

function styleDataRow(
  ws: ExcelJS.Worksheet,
  rowNum: number,
  values: any[],
  isOddRow: boolean,
  alignments?: ('left' | 'center' | 'right')[]
): ExcelJS.Row {
  const row = ws.getRow(rowNum);
  const bgArgb = isOddRow ? COLORS.zebraOdd : COLORS.white;
  let maxLines = 1;

  values.forEach((val, idx) => {
    const cell = row.getCell(idx + 1);
    cell.value = val;
    cell.font = { name: 'Calibri', size: 9.5, color: { argb: COLORS.textPrimary } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgArgb } };
    cell.border = THIN_BORDER;
    const horiz = alignments?.[idx] || 'left';
    cell.alignment = {
      vertical: 'middle',
      horizontal: horiz,
      wrapText: horiz === 'left',
    };

    if (typeof val === 'string' && val.length > 38 && horiz === 'left') {
      maxLines = Math.max(maxLines, Math.ceil(val.length / 42));
    }
  });

  row.height = Math.min(54, Math.max(20, maxLines * 15 + 5));
  return row;
}

// ============================================================================
// MAIN EXCEL EXPORT ROUTE HANDLER
// ============================================================================
export async function GET(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'supervisor' && auth.role !== 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const sessionId = searchParams.get('sessionId');
    const printedAtStr = new Date().toLocaleString('id-ID', {
      timeZone: 'Asia/Makassar',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }) + ' WITA';

    // Load physical floors & schedules once for canonical ordering & 3h slot mapping
    const [allFloorsWithRooms, dbSchedules] = await Promise.all([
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
      const slotMeta = schedulesForSlots.find(s => s.patrolNumber === effectiveSlot) || STANDARD_SLOTS[effectiveSlot - 1];
      const sortedSessionFloors = [...session.sessionFloors].sort(
        (a, b) =>
          getFloorSortRank(a.floor?.code || a.floorNameSnapshot, floorSortMap) -
          getFloorSortRank(b.floor?.code || b.floorNameSnapshot, floorSortMap)
      );

      // Deduplicate & physically sort all checks in session
      const uniqueRoomChecksMap = new Map<string, any>();
      sortedSessionFloors.forEach(sf => {
        sf.patrolChecks.forEach(c => {
          const key = c.roomId || c.roomCodeSnapshot || c.id;
          uniqueRoomChecksMap.set(key, {
            ...c,
            floorCode: sf.floor?.code || sf.floorCodeSnapshot || '',
            floorSort: getFloorSortRank(sf.floor?.code || c.floorNameSnapshot, floorSortMap),
          });
        });
      });

      const allChecks = Array.from(uniqueRoomChecksMap.values()).sort((a, b) => {
        if (a.floorSort !== b.floorSort) return a.floorSort - b.floorSort;
        const ordA = a.room?.patrolOrder ?? a.roomOrderSnapshot ?? 999;
        const ordB = b.room?.patrolOrder ?? b.roomOrderSnapshot ?? 999;
        if (ordA !== ordB) return ordA - ordB;
        return String(a.roomCodeSnapshot || '').localeCompare(String(b.roomCodeSnapshot || ''), undefined, { numeric: true });
      });

      const checkedCount = allChecks.length;
      const qrVerifiedCount = sortedSessionFloors.filter(sf => sf.qrValidated).length;
      const doneFloorsCount = sortedSessionFloors.filter(sf => sf.status === 'completed').length;
      let complianceRate = totalActiveRooms > 0 ? Math.min(100, Math.round((checkedCount / totalActiveRooms) * 100)) : 100;
      if (session.status === 'completed' && checkedCount >= totalActiveRooms) complianceRate = 100;

      const sessionDateIso = session.startedAt
        ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(session.startedAt)
        : session.patrolDate.toISOString().split('T')[0];
      const startWita = formatWitaTime(session.startedAt);
      const endWita = session.completedAt ? formatWitaTime(session.completedAt) : (session.status === 'in_progress' ? 'Sedang Berjalan' : '—');
      const durationStr = formatDurationMinutes(session.startedAt, session.completedAt);
      const shiftLabel = resolveHospitalShiftLabel(session.startedAt, session.shift?.name);
      const statusDisplay =
        session.status === 'completed'
          ? 'SELESAI LENGKAP (100%)'
          : session.status === 'in_progress'
            ? 'SEDANG BERJALAN'
            : 'SELESAI SEBAGIAN (TIDAK LENGKAP)';

      const wb = new ExcelJS.Workbook();
      wb.creator = 'Security Patrol System - RS Mata JEC ORBITA';
      wb.created = new Date();

      // Sheet 1: Buku Mutasi Sesi
      const ws = wb.addWorksheet(`Patroli #${effectiveSlot} (${sessionDateIso})`);
      ws.columns = [
        { width: 6 },  // A: No
        { width: 17 }, // B: Lantai
        { width: 12 }, // C: Kode
        { width: 28 }, // D: Nama Ruangan
        { width: 11 }, // E: AC
        { width: 11 }, // F: Lampu
        { width: 11 }, // G: Musik
        { width: 18 }, // H: Kondisi
        { width: 32 }, // I: Catatan
        { width: 14 }, // J: Waktu WITA
        { width: 20 }, // K: Petugas
      ];

      let curRow = applyCorporateBanner(
        ws,
        11,
        `BUKU MUTASI PATROLI KEAMANAN — PATROLI #${effectiveSlot} (${slotMeta.startTime}–${slotMeta.endTime} WITA)`,
        `Tanggal: ${formatWitaDateIndo(session.startedAt || session.patrolDate)}  •  ${shiftLabel}  •  Petugas: ${session.user?.name || 'Petugas'} (${session.user?.employeeId || '-'})  •  Dicetak: ${printedAtStr}`,
        'landscape'
      );

      // Session Summary Info Card (2 side-by-side key-value blocks)
      styleSectionTitleRow(ws, curRow++, 11, 'I. RINGKASAN EKSEKUTIF SESI PATROLI');

      const infoPairs: [string, string, string, string, ('success' | 'warn' | 'danger' | 'neutral')?][] = [
        ['Nomor Sesi & Slot Waktu', `Patroli #${effectiveSlot} (${slotMeta.startTime} – ${slotMeta.endTime} WITA)`, 'Status Sesi Patroli', statusDisplay, session.status === 'completed' ? 'success' : session.status === 'in_progress' ? 'warn' : 'danger'],
        ['Tanggal & Shift RS', `${formatWitaDateIndo(session.startedAt || session.patrolDate)} • ${shiftLabel}`, 'Tingkat Kepatuhan Ruangan', `${complianceRate}% (${checkedCount}/${totalActiveRooms} Ruangan)`, complianceRate >= 100 ? 'success' : complianceRate >= 75 ? 'warn' : 'danger'],
        ['Waktu Mulai – Selesai', `${startWita} s/d ${endWita} WITA (${durationStr})`, 'Cakupan Lantai & Barcode QR', `${doneFloorsCount}/${totalActiveFloors} Lantai Selesai • ${qrVerifiedCount}/${totalActiveFloors} QR Valid`, qrVerifiedCount >= totalActiveFloors ? 'success' : 'warn'],
        ['Petugas Pelaksana', `${session.user?.name || 'Petugas'} (NIK: ${session.user?.employeeId || '-'})`, 'Temuan & Catatan Sesi', `${session.findings.length} Temuan • ${cleanSessionNotes(session.notes, session.status)}`, session.findings.length > 0 ? 'warn' : 'neutral'],
      ];

      infoPairs.forEach((pair) => {
        const rowNum = curRow++;
        ws.mergeCells(`A${rowNum}:C${rowNum}`);
        ws.mergeCells(`D${rowNum}:F${rowNum}`);
        ws.mergeCells(`G${rowNum}:H${rowNum}`);
        ws.mergeCells(`I${rowNum}:K${rowNum}`);

        const cLabel1 = ws.getCell(`A${rowNum}`);
        const cVal1 = ws.getCell(`D${rowNum}`);
        const cLabel2 = ws.getCell(`G${rowNum}`);
        const cVal2 = ws.getCell(`I${rowNum}`);

        cLabel1.value = pair[0];
        cVal1.value = pair[1];
        cLabel2.value = pair[2];
        cVal2.value = pair[3];

        [cLabel1, cLabel2].forEach(c => {
          c.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.textMuted } };
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.zebraOdd } };
          c.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        });
        [cVal1, cVal2].forEach(c => {
          c.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.textPrimary } };
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.white } };
          c.alignment = { vertical: 'middle', horizontal: 'left', indent: 1, wrapText: true };
        });

        if (pair[4] && pair[4] !== 'neutral') {
          applyBadgeCellStyle(cVal2, pair[4]);
          cVal2.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        }

        for (let col = 1; col <= 11; col++) {
          ws.getRow(rowNum).getCell(col).border = THIN_BORDER;
        }
        ws.getRow(rowNum).height = 21;
      });

      curRow++; // Blank spacer row

      // Section II: Detailed Room Checks Table
      styleSectionTitleRow(ws, curRow++, 11, 'II. LOG RINCIAN PEMERIKSAAN RUANGAN PER LANTAI (URUTAN FISIK GEDUNG)');
      const tableHeaderRow = curRow++;
      styleTableHeaderRow(ws, tableHeaderRow, [
        'No',
        'Lantai',
        'Kode',
        'Nama Ruangan',
        'AC',
        'Lampu',
        'Musik',
        'Kondisi Ruangan',
        'Catatan Pemeriksaan',
        'Jam Cek (WITA)',
        'Petugas Pemeriksa',
      ]);

      ws.views = [{ state: 'frozen', ySplit: tableHeaderRow }];
      ws.autoFilter = {
        from: { row: tableHeaderRow, column: 1 },
        to: { row: tableHeaderRow + Math.max(1, allChecks.length), column: 11 },
      };

      if (allChecks.length === 0) {
        const emptyRow = styleDataRow(ws, curRow++, ['—', 'Belum ada data pemeriksaan ruangan pada sesi ini', '', '', '', '', '', '', '', '', ''], false);
        ws.mergeCells(`B${emptyRow.number}:K${emptyRow.number}`);
      } else {
        allChecks.forEach((c, idx) => {
          const acLabel = c.acStatus === 'on' ? 'ON' : c.acStatus === 'off' ? 'OFF' : 'T/A';
          const lightLabel = c.lightStatus === 'on' ? 'ON' : 'OFF';
          const rawMusic = (c.checklistValues as any)?.['Music'] || (c.checklistValues as any)?.['music'];
          const musicLabel = rawMusic === 'on' ? 'ON' : rawMusic === 'off' ? 'OFF' : (c.room?.hasMusic ? '—' : 'T/A');
          const isFinding = c.condition === 'finding';
          const condLabel = isFinding ? '! Ada Temuan' : '✓ Normal / Aman';

          const r = styleDataRow(
            ws,
            curRow++,
            [
              idx + 1,
              c.floorNameSnapshot,
              c.roomCodeSnapshot,
              c.roomNameSnapshot,
              acLabel,
              lightLabel,
              musicLabel,
              condLabel,
              c.remarks && c.remarks.trim() ? c.remarks.trim() : '—',
              formatWitaTime(c.checkedAt, true),
              c.user?.name || session.user?.name || 'Petugas',
            ],
            idx % 2 === 1,
            ['center', 'left', 'center', 'left', 'center', 'center', 'center', 'center', 'left', 'center', 'left']
          );

          applyBadgeCellStyle(r.getCell(8), isFinding ? 'warn' : 'success');
          if (acLabel === 'T/A') r.getCell(5).font = { name: 'Calibri', size: 9, color: { argb: COLORS.textMuted } };
          if (musicLabel === 'T/A') r.getCell(7).font = { name: 'Calibri', size: 9, color: { argb: COLORS.textMuted } };
        });
      }

      // Signature Footer Block
      curRow += 2;
      ws.mergeCells(`B${curRow}:D${curRow}`);
      ws.mergeCells(`I${curRow}:K${curRow}`);
      ws.getCell(`B${curRow}`).value = 'Dilaporkan Oleh (Petugas Security),';
      ws.getCell(`I${curRow}`).value = 'Diperiksa & Disetujui Oleh (Security PJ / Supervisor),';
      [ws.getCell(`B${curRow}`), ws.getCell(`I${curRow}`)].forEach(c => {
        c.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.textPrimary } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
      });
      curRow += 4;
      ws.mergeCells(`B${curRow}:D${curRow}`);
      ws.mergeCells(`I${curRow}:K${curRow}`);
      ws.getCell(`B${curRow}`).value = `( ${session.user?.name || 'Petugas Security'} )`;
      ws.getCell(`I${curRow}`).value = '( ............................................ )';
      [ws.getCell(`B${curRow}`), ws.getCell(`I${curRow}`)].forEach(c => {
        c.font = { name: 'Calibri', size: 9.5, bold: true, underline: true, color: { argb: COLORS.textPrimary } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
      });

      // Sheet 2: Temuan Sesi
      const wsFind = wb.addWorksheet('Temuan Kendala');
      wsFind.columns = [
        { width: 16 },
        { width: 16 },
        { width: 18 },
        { width: 26 },
        { width: 16 },
        { width: 42 },
        { width: 20 },
        { width: 22 },
      ];
      let fRow = applyCorporateBanner(
        wsFind,
        8,
        `DAFTAR TEMUAN KENDALA LAPANGAN — PATROLI #${effectiveSlot}`,
        `Tanggal: ${formatWitaDateIndo(session.startedAt || session.patrolDate)}  •  Petugas: ${session.user?.name || 'Petugas'}  •  Total Temuan: ${session.findings.length}`,
        'landscape'
      );
      const fHeaderRow = fRow++;
      styleTableHeaderRow(wsFind, fHeaderRow, [
        'No Tiket',
        'Jam Lapor (WITA)',
        'Lantai',
        'Ruangan',
        'Kategori',
        'Deskripsi Kendala',
        'Status Penanganan',
        'Petugas Pelapor',
      ]);
      wsFind.views = [{ state: 'frozen', ySplit: fHeaderRow }];

      if (session.findings.length === 0) {
        const r = styleDataRow(wsFind, fRow++, ['NIHIL', 'Tidak ditemukan kendala fasilitas/keamanan pada sesi patroli ini (Situasi Aman Terkendali).', '', '', '', '', '', ''], false, ['center', 'left']);
        wsFind.mergeCells(`B${r.number}:H${r.number}`);
        applyBadgeCellStyle(r.getCell(1), 'success');
      } else {
        session.findings.forEach((f, idx) => {
          const statusLabel = f.status === 'resolved' ? 'SELESAI' : f.status === 'in_progress' ? 'DALAM PROSES' : 'BARU (OPEN)';
          const r = styleDataRow(
            wsFind,
            fRow++,
            [
              f.findingNumber,
              formatWitaTime(f.createdAt),
              f.floorNameSnapshot || '—',
              f.roomNameSnapshot || f.room?.name || '—',
              String(f.category || '').toUpperCase(),
              f.description,
              statusLabel,
              f.user?.name || session.user?.name || 'Petugas',
            ],
            idx % 2 === 1,
            ['center', 'center', 'left', 'left', 'center', 'left', 'center', 'left']
          );
          applyBadgeCellStyle(r.getCell(7), f.status === 'resolved' ? 'success' : f.status === 'in_progress' ? 'warn' : 'danger');
        });
      }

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
      periodLabel = `Harian (${dateParam})`;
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
      periodLabel = `Bulanan — ${targetMonthName} ${year}`;
      filenameSuffix = `Kepatuhan_Bulanan_${year}_${String(month).padStart(2, '0')}`;
    } else if (type === 'ranking') {
      startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
      endDate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      periodLabel = `Bulanan — ${targetMonthName} ${year}`;
      filenameSuffix = `Peringkat_Kinerja_${year}_${String(month).padStart(2, '0')}`;
    } else {
      startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
      endDate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      periodLabel = `Bulanan — ${targetMonthName} ${year}`;
      filenameSuffix = `Bulanan_${year}_${String(month).padStart(2, '0')}`;
    }

    // WITA UTC+8 exact timestamp bounds corresponding to [startDate 00:00 WITA .. endDate 23:59:59 WITA]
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
                  room: { select: { hasMusic: true, patrolOrder: true } },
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
                select: {
                  _count: { select: { patrolChecks: true } },
                },
              },
            },
          },
          findings: {
            where: {
              createdAt: { gte: monthWitaStartUtc, lte: monthWitaEndUtc },
            },
            select: { id: true },
          },
          achievements: { select: { badge: true } },
        },
      }),
    ]);

    // Filter sessions by 2-shift model (Shift Pagi 07:00-19:00, Shift Malam 19:00-07:00)
    const sessions = rawSessions.filter(s => {
      if (shiftParam === 'all') return true;
      const shiftLabel = resolveHospitalShiftLabel(s.startedAt, s.shift?.name).toLowerCase();
      if (shiftParam === 'pagi') return shiftLabel.includes('pagi');
      if (shiftParam === 'malam') return shiftLabel.includes('malam');
      return true;
    });

    const shiftDisplayLabel =
      shiftParam === 'pagi'
        ? 'Shift Pagi (07:00–19:00 WITA)'
        : shiftParam === 'malam'
          ? 'Shift Malam (19:00–07:00 WITA)'
          : 'Semua Shift (Pagi & Malam)';

    // Flatten & deduplicate checks per session + sort physically by (date, slot, floorSortOrder, roomOrder)
    interface FlatCheckRow {
      dateWita: string;
      slotNum: number;
      shiftName: string;
      officer: string;
      officerId: string;
      floorName: string;
      floorSort: number;
      roomOrder: number;
      roomCode: string;
      roomName: string;
      acLabel: string;
      lightLabel: string;
      musicLabel: string;
      isFinding: boolean;
      conditionLabel: string;
      remarks: string;
      timeWita: string;
    }

    const flatChecks: FlatCheckRow[] = [];
    for (const s of sessions) {
      const dateWita = s.startedAt
        ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(s.startedAt)
        : s.patrolDate.toISOString().split('T')[0];
      const slotNum = resolveEffectivePatrolNumber(s, schedulesForSlots);
      const shiftName = resolveHospitalShiftLabel(s.startedAt, s.shift?.name);

      const seenInSess = new Set<string>();
      for (const sf of s.sessionFloors) {
        const floorSort = getFloorSortRank(sf.floor?.code || sf.floor?.name, floorSortMap);
        for (const c of sf.patrolChecks) {
          const uniqKey = c.roomId || c.roomCodeSnapshot || c.id;
          if (seenInSess.has(uniqKey)) continue;
          seenInSess.add(uniqKey);

          const acLabel = c.acStatus === 'on' ? 'ON' : c.acStatus === 'off' ? 'OFF' : 'T/A';
          const lightLabel = c.lightStatus === 'on' ? 'ON' : 'OFF';
          const rawMusic = (c.checklistValues as any)?.['Music'] || (c.checklistValues as any)?.['music'];
          const musicLabel = rawMusic === 'on' ? 'ON' : rawMusic === 'off' ? 'OFF' : (c.room?.hasMusic ? '—' : 'T/A');
          const isFinding = c.condition === 'finding';

          flatChecks.push({
            dateWita,
            slotNum,
            shiftName,
            officer: c.user?.name || s.user?.name || 'Petugas',
            officerId: c.user?.employeeId || s.user?.employeeId || '-',
            floorName: c.floorNameSnapshot,
            floorSort,
            roomOrder: c.room?.patrolOrder ?? c.roomOrderSnapshot ?? 999,
            roomCode: c.roomCodeSnapshot,
            roomName: c.roomNameSnapshot,
            acLabel,
            lightLabel,
            musicLabel,
            isFinding,
            conditionLabel: isFinding ? '! Ada Temuan' : '✓ Normal / Aman',
            remarks: c.remarks && c.remarks.trim() ? c.remarks.trim() : '—',
            timeWita: formatWitaTime(c.checkedAt, true),
          });
        }
      }
    }

    flatChecks.sort((a, b) => {
      if (a.dateWita !== b.dateWita) return a.dateWita.localeCompare(b.dateWita);
      if (a.slotNum !== b.slotNum) return a.slotNum - b.slotNum;
      if (a.floorSort !== b.floorSort) return a.floorSort - b.floorSort;
      if (a.roomOrder !== b.roomOrder) return a.roomOrder - b.roomOrder;
      return a.roomCode.localeCompare(b.roomCode, undefined, { numeric: true });
    });

    // ========================================================================
    // BUILD WORKBOOK & SHEETS IN PRIORITY ORDER
    // ========================================================================
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Security Patrol System - RS Mata JEC ORBITA';
    wb.created = new Date();

    const buildSummarySheet = () => {
      const ws = wb.addWorksheet('Ringkasan & Sesi');
      ws.columns = [
        { width: 6 },  // A: No
        { width: 13 }, // B: Tanggal
        { width: 22 }, // C: Slot Patroli
        { width: 13 }, // D: Shift
        { width: 20 }, // E: Jam Mulai-Selesai
        { width: 22 }, // F: Petugas
        { width: 13 }, // G: NIK
        { width: 13 }, // H: Lantai Selesai
        { width: 12 }, // I: QR Valid
        { width: 14 }, // J: Ruangan Cek
        { width: 13 }, // K: Kepatuhan
        { width: 15 }, // L: Status
        { width: 28 }, // M: Keterangan
      ];

      let rIdx = applyCorporateBanner(
        ws,
        13,
        'LAPORAN REKAPITULASI PATROLI & PEMERIKSAAN FASILITAS KEAMANAN',
        `Periode: ${periodLabel}  •  Filter: ${shiftDisplayLabel}  •  Dicetak: ${printedAtStr}`,
        'landscape'
      );

      // KPI Summary Block
      styleSectionTitleRow(ws, rIdx++, 13, 'I. RINGKASAN INDIKATOR KINERJA PATROLI (KPI)');

      const totalSessions = sessions.length;
      const completedSessions = sessions.filter(s => s.status === 'completed').length;
      const partialSessions = sessions.filter(s => s.status === 'incomplete').length;
      const completionRate = totalSessions > 0 ? Math.round((completedSessions / totalSessions) * 100) : 0;
      const totalChecksCount = flatChecks.length;
      const totalFindingChecks = flatChecks.filter(c => c.isFinding).length;
      const resolvedFindings = findings.filter(f => f.status === 'resolved').length;

      const kpiRows: [string, string | number, string, string | number, ('success' | 'warn' | 'danger' | 'neutral')?][] = [
        ['Total Sesi Patroli Tercatat', `${totalSessions} Sesi`, 'Total Titik Ruangan Diperiksa', `${totalChecksCount} Pemeriksaan`, 'neutral'],
        ['Sesi Selesai Penuh (100%)', `${completedSessions} Sesi`, 'Kondisi Ruangan Normal / Aman', `${totalChecksCount - totalFindingChecks} Titik`, 'success'],
        ['Sesi Selesai Sebagian / Berjalan', `${partialSessions} Sebagian • ${totalSessions - completedSessions - partialSessions} Berjalan`, 'Titik dengan Catatan Temuan', `${totalFindingChecks} Titik`, totalFindingChecks > 0 ? 'warn' : 'neutral'],
        ['Persentase Ketuntasan Sesi', `${completionRate}%`, 'Tiket Temuan & Penyelesaian', `${findings.length} Masuk • ${resolvedFindings} Selesai`, completionRate >= 85 ? 'success' : 'warn'],
      ];

      kpiRows.forEach(kpi => {
        const rowNum = rIdx++;
        ws.mergeCells(`A${rowNum}:D${rowNum}`);
        ws.mergeCells(`E${rowNum}:F${rowNum}`);
        ws.mergeCells(`G${rowNum}:J${rowNum}`);
        ws.mergeCells(`K${rowNum}:M${rowNum}`);

        const l1 = ws.getCell(`A${rowNum}`);
        const v1 = ws.getCell(`E${rowNum}`);
        const l2 = ws.getCell(`G${rowNum}`);
        const v2 = ws.getCell(`K${rowNum}`);

        l1.value = kpi[0];
        v1.value = kpi[1];
        l2.value = kpi[2];
        v2.value = kpi[3];

        [l1, l2].forEach(c => {
          c.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.textMuted } };
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.zebraOdd } };
          c.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        });
        [v1, v2].forEach(c => {
          c.font = { name: 'Calibri', size: 10, bold: true, color: { argb: COLORS.navyPrimary } };
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.white } };
          c.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        });

        if (kpi[4] && kpi[4] !== 'neutral') {
          applyBadgeCellStyle(v1, kpi[4]);
          v1.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        }

        for (let col = 1; col <= 13; col++) {
          ws.getRow(rowNum).getCell(col).border = THIN_BORDER;
        }
        ws.getRow(rowNum).height = 21;
      });

      rIdx++;

      // Session Table
      styleSectionTitleRow(ws, rIdx++, 13, 'II. DAFTAR PELAKSANAAN SESI PATROLI OPERASIONAL');
      const hdrRow = rIdx++;
      styleTableHeaderRow(ws, hdrRow, [
        'No',
        'Tanggal (WITA)',
        'Slot Patroli (3 Jam)',
        'Shift RS',
        'Mulai – Selesai (Durasi)',
        'Nama Petugas',
        'NIK',
        'Lantai Selesai',
        'QR Lantai',
        'Ruangan Cek',
        'Kepatuhan',
        'Status Sesi',
        'Keterangan',
      ]);

      ws.views = [{ state: 'frozen', ySplit: hdrRow }];
      ws.autoFilter = {
        from: { row: hdrRow, column: 1 },
        to: { row: hdrRow + Math.max(1, sessions.length), column: 13 },
      };

      if (sessions.length === 0) {
        const r = styleDataRow(ws, rIdx++, ['—', 'Tidak ada data sesi patroli pada periode & filter ini.', '', '', '', '', '', '', '', '', '', '', ''], false);
        ws.mergeCells(`B${r.number}:M${r.number}`);
      } else {
        sessions.forEach((s, idx) => {
          const slotNum = resolveEffectivePatrolNumber(s, schedulesForSlots);
          const slotObj = schedulesForSlots.find(sc => sc.patrolNumber === slotNum) || STANDARD_SLOTS[slotNum - 1];
          const dateWita = s.startedAt
            ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(s.startedAt)
            : s.patrolDate.toISOString().split('T')[0];

          const uniqRooms = new Set<string>();
          let findInSess = 0;
          s.sessionFloors.forEach(sf => {
            sf.patrolChecks.forEach(c => {
              const k = c.roomId || c.roomCodeSnapshot || c.id;
              if (!uniqRooms.has(k)) {
                uniqRooms.add(k);
                if (c.condition === 'finding') findInSess++;
              }
            });
          });

          const checkedRooms = uniqRooms.size;
          const doneFloors = s.sessionFloors.filter(sf => sf.status === 'completed').length;
          const qrFloors = s.sessionFloors.filter(sf => sf.qrValidated).length;
          let rate = totalActiveRooms > 0 ? Math.min(100, Math.round((checkedRooms / totalActiveRooms) * 100)) : 100;
          if (s.status === 'completed' && checkedRooms >= totalActiveRooms) rate = 100;

          const startStr = formatWitaTime(s.startedAt);
          const endStr = s.completedAt ? formatWitaTime(s.completedAt) : (s.status === 'in_progress' ? '...' : '—');
          const durStr = formatDurationMinutes(s.startedAt, s.completedAt);
          const timeCol = s.startedAt ? `${startStr} – ${endStr}${durStr !== '—' ? ` (${durStr})` : ''}` : '—';

          const statusLabel =
            s.status === 'completed'
              ? '✓ SELESAI'
              : s.status === 'in_progress'
                ? '⏳ BERJALAN'
                : 'SEBAGIAN';

          const noteBase = cleanSessionNotes(s.notes, s.status);
          const noteFinal = findInSess > 0 ? `${findInSess} Temuan • ${noteBase}` : noteBase;

          const r = styleDataRow(
            ws,
            rIdx++,
            [
              idx + 1,
              dateWita,
              `Patroli #${slotNum} (${slotObj.startTime}–${slotObj.endTime})`,
              resolveHospitalShiftLabel(s.startedAt, s.shift?.name),
              timeCol,
              s.user?.name || 'Petugas',
              s.user?.employeeId || '-',
              `${doneFloors}/${totalActiveFloors}`,
              `${qrFloors}/${totalActiveFloors}`,
              `${checkedRooms}/${totalActiveRooms}`,
              `${rate}%`,
              statusLabel,
              noteFinal,
            ],
            idx % 2 === 1,
            ['center', 'center', 'left', 'center', 'center', 'left', 'center', 'center', 'center', 'center', 'center', 'center', 'left']
          );

          applyBadgeCellStyle(
            r.getCell(12),
            s.status === 'completed' ? 'success' : s.status === 'in_progress' ? 'warn' : 'danger'
          );
          applyBadgeCellStyle(
            r.getCell(11),
            rate >= 100 ? 'success' : rate >= 75 ? 'warn' : 'danger'
          );
        });
      }
    };

    const buildMatrixSheet = () => {
      const ws = wb.addWorksheet('Matriks 8 Patroli');

      if (type === 'daily') {
        // Daily Mode: 134 Rooms (grouped physically SB -> L11) x 8 Patrol Slots
        ws.columns = [
          { width: 6 },  // A: No
          { width: 16 }, // B: Lantai
          { width: 10 }, // C: Kode
          { width: 28 }, // D: Nama Ruangan
          { width: 15 }, // E: #1
          { width: 15 }, // F: #2
          { width: 15 }, // G: #3
          { width: 15 }, // H: #4
          { width: 15 }, // I: #5
          { width: 15 }, // J: #6
          { width: 15 }, // K: #7
          { width: 15 }, // L: #8
          { width: 13 }, // M: Total Cek
        ];

        let mRow = applyCorporateBanner(
          ws,
          13,
          `MATRIKS KONTROL 8 SESI PATROLI HARIAN (${totalActiveRooms} RUANGAN AKTIF)`,
          `Tanggal: ${dateParam}  •  Aturan Slot: Patroli #1 s/d #8 per 3 Jam mulai 00:00 WITA  •  Dicetak: ${printedAtStr}`,
          'landscape'
        );

        // Map sessions to slots 1..8 (handling adjacent empty spillover if 2 sessions fell in same 3h window)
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

        const matrixCheckMap = new Map<string, { condition: string }>();
        for (const [slotNum, sess] of slotSessionMap.entries()) {
          for (const sf of sess.sessionFloors) {
            for (const c of sf.patrolChecks) {
              matrixCheckMap.set(`${c.roomId}_p${slotNum}`, { condition: c.condition });
              if (c.roomCodeSnapshot) {
                matrixCheckMap.set(`${c.roomCodeSnapshot.toUpperCase()}_p${slotNum}`, { condition: c.condition });
              }
            }
          }
        }

        const headers = [
          'No',
          'Lantai',
          'Kode',
          'Nama Ruangan',
          ...STANDARD_SLOTS.map(sl => {
            const s = slotSessionMap.get(sl.patrolNumber);
            const actualStart = s?.startedAt ? formatWitaTime(s.startedAt) : `${sl.startTime}–${sl.endTime}`;
            return `Patroli #${sl.patrolNumber}\n(${actualStart})`;
          }),
          'Total Cek',
        ];

        const hdrRow = mRow++;
        styleTableHeaderRow(ws, hdrRow, headers, 32);
        ws.views = [{ state: 'frozen', ySplit: hdrRow, xSplit: 4 }];

        let roomNo = 1;
        for (const fl of allFloorsWithRooms) {
          // Floor Group Subheader Row
          const grpRowNum = mRow++;
          ws.mergeCells(`A${grpRowNum}:M${grpRowNum}`);
          const grpCell = ws.getCell(`A${grpRowNum}`);
          grpCell.value = `▸ ${fl.name.toUpperCase()} (${fl.code}) — ${fl.rooms.length} Ruangan Aktif`;
          grpCell.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.floorGroupText } };
          grpCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.floorGroupBg } };
          grpCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
          for (let c = 1; c <= 13; c++) ws.getRow(grpRowNum).getCell(c).border = THIN_BORDER;
          ws.getRow(grpRowNum).height = 20;

          for (const rm of fl.rooms) {
            const vals: any[] = [roomNo, fl.name, rm.code, rm.name];
            let doneInDay = 0;
            const slotStatuses: ('ok' | 'finding' | 'none')[] = [];

            for (let p = 1; p <= 8; p++) {
              const chk = matrixCheckMap.get(`${rm.id}_p${p}`) || matrixCheckMap.get(`${rm.code.toUpperCase()}_p${p}`);
              if (chk) {
                doneInDay++;
                if (chk.condition === 'finding') {
                  vals.push('! Temuan');
                  slotStatuses.push('finding');
                } else {
                  vals.push('✓');
                  slotStatuses.push('ok');
                }
              } else {
                vals.push('—');
                slotStatuses.push('none');
              }
            }
            vals.push(`${doneInDay}/8`);

            const r = styleDataRow(
              ws,
              mRow++,
              vals,
              roomNo % 2 === 0,
              ['center', 'left', 'center', 'left', 'center', 'center', 'center', 'center', 'center', 'center', 'center', 'center', 'center']
            );

            slotStatuses.forEach((st, i) => {
              const cell = r.getCell(5 + i);
              if (st === 'ok') applyBadgeCellStyle(cell, 'success');
              else if (st === 'finding') applyBadgeCellStyle(cell, 'warn');
              else cell.font = { name: 'Calibri', size: 9, color: { argb: COLORS.textMuted } };
            });

            r.getCell(13).font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.navyPrimary } };
            roomNo++;
          }
        }

        // Summary Footer Rows at bottom of Matrix
        mRow++;
        const footerDefs: { title: string; build: (p: number) => { text: string; tone?: 'success' | 'warn' | 'danger' | 'neutral' } }[] = [
          {
            title: 'TOTAL RUANGAN DIPERIKSA',
            build: (p) => {
              const s = slotSessionMap.get(p);
              if (!s) return { text: '0 Ruangan', tone: 'neutral' };
              const uniq = new Set(s.sessionFloors.flatMap(sf => sf.patrolChecks.map(c => c.roomId || c.roomCodeSnapshot)));
              return { text: `${uniq.size}/${totalActiveRooms}`, tone: uniq.size >= totalActiveRooms ? 'success' : 'warn' };
            },
          },
          {
            title: 'VERIFIKASI QR LANTAI',
            build: (p) => {
              const s = slotSessionMap.get(p);
              if (!s) return { text: '—', tone: 'neutral' };
              const qrs = s.sessionFloors.filter(sf => sf.qrValidated).length;
              return { text: `${qrs}/${totalActiveFloors} QR`, tone: qrs >= totalActiveFloors ? 'success' : 'warn' };
            },
          },
          {
            title: 'STATUS SESI PATROLI',
            build: (p) => {
              const s = slotSessionMap.get(p);
              if (!s) return { text: '✗ BELUM / TIDAK JALAN', tone: 'danger' };
              if (s.status === 'completed') return { text: '✓ SELESAI', tone: 'success' };
              return { text: '⏳ SEBAGIAN / BERJALAN', tone: 'warn' };
            },
          },
          {
            title: 'JAM REALISASI (WITA)',
            build: (p) => {
              const s = slotSessionMap.get(p);
              if (!s?.startedAt) return { text: '—', tone: 'neutral' };
              const st = formatWitaTime(s.startedAt);
              const en = s.completedAt ? formatWitaTime(s.completedAt) : '...';
              return { text: `${st} – ${en}` };
            },
          },
          {
            title: 'PETUGAS SECURITY',
            build: (p) => {
              const s = slotSessionMap.get(p);
              return { text: s?.user?.name || '—' };
            },
          },
        ];

        footerDefs.forEach(fd => {
          const rNum = mRow++;
          ws.mergeCells(`A${rNum}:D${rNum}`);
          const titleCell = ws.getCell(`A${rNum}`);
          titleCell.value = fd.title;
          titleCell.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.navyPrimary } };
          titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.infoBg } };
          titleCell.alignment = { vertical: 'middle', horizontal: 'right' };

          for (let p = 1; p <= 8; p++) {
            const cell = ws.getRow(rNum).getCell(4 + p);
            const res = fd.build(p);
            cell.value = res.text;
            cell.font = { name: 'Calibri', size: 9, bold: true, color: { argb: COLORS.textPrimary } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.zebraOdd } };
            cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
            if (res.tone) applyBadgeCellStyle(cell, res.tone);
          }

          ws.getRow(rNum).getCell(13).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.infoBg } };
          for (let c = 1; c <= 13; c++) ws.getRow(rNum).getCell(c).border = THIN_BORDER;
          ws.getRow(rNum).height = 22;
        });
      } else {
        // Weekly / Monthly Mode: Accurate Date x 8 Patrol Slots Matrix!
        ws.columns = [
          { width: 14 }, // A: Tanggal
          { width: 10 }, // B: Hari
          { width: 19 }, // C: #1
          { width: 19 }, // D: #2
          { width: 19 }, // E: #3
          { width: 19 }, // F: #4
          { width: 19 }, // G: #5
          { width: 19 }, // H: #6
          { width: 19 }, // I: #7
          { width: 19 }, // J: #8
          { width: 14 }, // K: Sesi Jalan
        ];

        let mRow = applyCorporateBanner(
          ws,
          11,
          'MATRIKS PELAKSANAAN 8 SLOT PATROLI PER TANGGAL',
          `Periode: ${periodLabel}  •  Slot 3 Jam mulai 00:00 WITA  •  Dicetak: ${printedAtStr}`,
          'landscape'
        );

        const headers = [
          'Tanggal',
          'Hari',
          ...STANDARD_SLOTS.map(sl => `Patroli #${sl.patrolNumber}\n(${sl.startTime}–${sl.endTime})`),
          'Total Sesi',
        ];
        const hdrRow = mRow++;
        styleTableHeaderRow(ws, hdrRow, headers, 30);
        ws.views = [{ state: 'frozen', ySplit: hdrRow, xSplit: 2 }];

        const daySessMap = new Map<string, typeof sessions[0]>();
        sessions.forEach(s => {
          const dStr = s.startedAt
            ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(s.startedAt)
            : s.patrolDate.toISOString().split('T')[0];
          const slot = resolveEffectivePatrolNumber(s, schedulesForSlots);
          const key = `${dStr}_${slot}`;
          if (!daySessMap.has(key)) {
            daySessMap.set(key, s);
          } else if (slot < 8 && !daySessMap.has(`${dStr}_${slot + 1}`)) {
            daySessMap.set(`${dStr}_${slot + 1}`, s);
          }
        });

        const dayNames = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
        const cur = new Date(startDate);
        let dIdx = 0;
        while (cur <= endDate) {
          const dStr = cur.toISOString().split('T')[0];
          const dayName = dayNames[cur.getUTCDay()];
          const vals: any[] = [dStr, dayName];
          const tones: ('success' | 'warn' | 'danger' | 'neutral')[] = [];
          let runCount = 0;

          for (let p = 1; p <= 8; p++) {
            const sess = daySessMap.get(`${dStr}_${p}`);
            if (sess) {
              runCount++;
              const uniq = new Set(sess.sessionFloors.flatMap(sf => sf.patrolChecks.map(c => c.roomId || c.roomCodeSnapshot))).size;
              const shortOfficer = (sess.user?.name || 'Petugas').split(' ').slice(0, 2).join(' ');
              const st = formatWitaTime(sess.startedAt);
              vals.push(`${sess.status === 'completed' ? '✓' : '⏳'} ${uniq}/${totalActiveRooms}\n${shortOfficer} (${st})`);
              tones.push(sess.status === 'completed' ? 'success' : 'warn');
            } else {
              vals.push('—');
              tones.push('neutral');
            }
          }
          vals.push(`${runCount}/8 Sesi`);

          const r = styleDataRow(
            ws,
            mRow++,
            vals,
            dIdx % 2 === 1,
            ['center', 'center', 'center', 'center', 'center', 'center', 'center', 'center', 'center', 'center', 'center']
          );
          r.height = 28;
          tones.forEach((t, idx) => {
            const cell = r.getCell(3 + idx);
            cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
            if (t !== 'neutral') applyBadgeCellStyle(cell, t);
            else cell.font = { name: 'Calibri', size: 9, color: { argb: COLORS.textMuted } };
          });
          r.getCell(11).font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: COLORS.navyPrimary } };

          cur.setUTCDate(cur.getUTCDate() + 1);
          dIdx++;
        }
      }
    };

    const buildRoomChecksLogSheet = () => {
      const ws = wb.addWorksheet('Rincian Cek Ruangan');
      ws.columns = [
        { width: 7 },  // A: No
        { width: 13 }, // B: Tanggal
        { width: 12 }, // C: Patroli
        { width: 13 }, // D: Shift
        { width: 16 }, // E: Lantai
        { width: 11 }, // F: Kode
        { width: 28 }, // G: Nama Ruangan
        { width: 10 }, // H: AC
        { width: 10 }, // I: Lampu
        { width: 10 }, // J: Musik
        { width: 18 }, // K: Kondisi
        { width: 30 }, // L: Catatan
        { width: 14 }, // M: Waktu WITA
        { width: 20 }, // N: Petugas
      ];

      let cRow = applyCorporateBanner(
        ws,
        14,
        'LOG DETAIL PEMERIKSAAN TITIK RUANGAN & UTILITAS',
        `Periode: ${periodLabel}  •  Total Pemeriksaan: ${flatChecks.length} Titik  •  Dicetak: ${printedAtStr}`,
        'landscape'
      );

      const hdrRow = cRow++;
      styleTableHeaderRow(ws, hdrRow, [
        'No',
        'Tanggal',
        'Sesi Patroli',
        'Shift RS',
        'Lantai',
        'Kode',
        'Nama Ruangan',
        'AC',
        'Lampu',
        'Musik',
        'Kondisi Ruangan',
        'Catatan Pemeriksaan',
        'Jam Cek (WITA)',
        'Petugas Pemeriksa',
      ]);
      ws.views = [{ state: 'frozen', ySplit: hdrRow }];

      const maxRowsToRender = 8000;
      const sliceChecks = flatChecks.slice(0, maxRowsToRender);

      ws.autoFilter = {
        from: { row: hdrRow, column: 1 },
        to: { row: hdrRow + Math.max(1, sliceChecks.length), column: 14 },
      };

      if (sliceChecks.length === 0) {
        const r = styleDataRow(ws, cRow++, ['—', 'Belum ada log pemeriksaan ruangan pada periode ini.', '', '', '', '', '', '', '', '', '', '', '', ''], false);
        ws.mergeCells(`B${r.number}:N${r.number}`);
      } else {
        sliceChecks.forEach((chk, idx) => {
          const r = styleDataRow(
            ws,
            cRow++,
            [
              idx + 1,
              chk.dateWita,
              `Patroli #${chk.slotNum}`,
              chk.shiftName,
              chk.floorName,
              chk.roomCode,
              chk.roomName,
              chk.acLabel,
              chk.lightLabel,
              chk.musicLabel,
              chk.conditionLabel,
              chk.remarks,
              chk.timeWita,
              chk.officer,
            ],
            idx % 2 === 1,
            ['center', 'center', 'center', 'center', 'left', 'center', 'left', 'center', 'center', 'center', 'center', 'left', 'center', 'left']
          );
          applyBadgeCellStyle(r.getCell(11), chk.isFinding ? 'warn' : 'success');
        });
      }
    };

    const buildFindingsSheet = () => {
      const ws = wb.addWorksheet('Temuan Kendala');
      ws.columns = [
        { width: 6 },  // A: No
        { width: 16 }, // B: No Tiket
        { width: 20 }, // C: Waktu Lapor
        { width: 16 }, // D: Lantai
        { width: 25 }, // E: Ruangan
        { width: 15 }, // F: Kategori
        { width: 42 }, // G: Deskripsi
        { width: 18 }, // H: Status
        { width: 20 }, // I: Petugas
      ];

      let fRow = applyCorporateBanner(
        ws,
        9,
        'BUKU REGISTER TEMUAN KENDALA FASILITAS & KEAMANAN',
        `Periode: ${periodLabel}  •  Total Temuan: ${findings.length} Laporan  •  Dicetak: ${printedAtStr}`,
        'landscape'
      );

      const hdrRow = fRow++;
      styleTableHeaderRow(ws, hdrRow, [
        'No',
        'No. Tiket',
        'Waktu Lapor (WITA)',
        'Lantai',
        'Ruangan',
        'Kategori',
        'Deskripsi Kendala',
        'Status Penanganan',
        'Petugas Pelapor',
      ]);
      ws.views = [{ state: 'frozen', ySplit: hdrRow }];
      ws.autoFilter = {
        from: { row: hdrRow, column: 1 },
        to: { row: hdrRow + Math.max(1, findings.length), column: 9 },
      };

      if (findings.length === 0) {
        const r = styleDataRow(ws, fRow++, ['✓', 'NIHIL', 'Tidak ada laporan temuan kendala dalam rentang periode ini (Situasi Aman Terkendali).', '', '', '', '', '', ''], false, ['center', 'center', 'left']);
        ws.mergeCells(`C${r.number}:I${r.number}`);
        applyBadgeCellStyle(r.getCell(2), 'success');
      } else {
        findings.forEach((f, idx) => {
          const dtStr = `${formatWitaDateIndo(f.createdAt)} ${formatWitaTime(f.createdAt)}`;
          const statusLabel = f.status === 'resolved' ? 'SELESAI (RESOLVED)' : f.status === 'in_progress' ? 'SEDANG DIKERJAKAN' : 'BARU (OPEN)';
          const r = styleDataRow(
            ws,
            fRow++,
            [
              idx + 1,
              f.findingNumber,
              dtStr,
              f.floorNameSnapshot || 'Umum',
              f.roomNameSnapshot || f.room?.name || 'Umum',
              String(f.category || '').toUpperCase(),
              f.description,
              statusLabel,
              f.user?.name || 'Petugas',
            ],
            idx % 2 === 1,
            ['center', 'center', 'center', 'left', 'left', 'center', 'left', 'center', 'left']
          );
          applyBadgeCellStyle(r.getCell(8), f.status === 'resolved' ? 'success' : f.status === 'in_progress' ? 'warn' : 'danger');
        });
      }
    };

    const buildComplianceMonthlySheet = () => {
      const ws = wb.addWorksheet('Form Kepatuhan Bulanan');
      const daysInTargetMonth = new Date(year, month, 0).getDate();

      ws.columns = [
        { width: 7 },  // A: Tgl (1-16)
        { width: 14 }, // B: Slot Jadwal
        { width: 19 }, // C: Jam Realisasi
        { width: 11 }, // D: %
        { width: 12 }, // E: Cek
        { width: 19 }, // F: Petugas
        { width: 22 }, // G: Keterangan
        { width: 3 },  // H: Gutter
        { width: 7 },  // I: Tgl (17-31)
        { width: 14 }, // J: Slot Jadwal
        { width: 19 }, // K: Jam Realisasi
        { width: 11 }, // L: %
        { width: 12 }, // M: Cek
        { width: 19 }, // N: Petugas
        { width: 22 }, // O: Keterangan
      ];

      let cRow = applyCorporateBanner(
        ws,
        15,
        `FORM KEPATUHAN PATROLI KEAMANAN BULAN ${targetMonthName.toUpperCase()} ${year}`,
        `Periode: 01 s/d ${daysInTargetMonth} ${targetMonthName} ${year}  •  Target per Sesi: ${totalActiveRooms} Ruangan (8 Sesi / Hari mulai 00:00 WITA)  •  Dicetak: ${printedAtStr}`,
        'landscape'
      );

      // Map sessions to (dateStr_slot) with smart adjacent spillover so 2 patrols in same 3h window never overwrite each other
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

      const hdrRow = cRow++;
      const hdr = ws.getRow(hdrRow);
      hdr.height = 26;
      const sideHeaders = ['Tgl', 'Slot Jadwal', 'Jam Realisasi (WITA)', 'Kepatuhan', 'Ruangan', 'Petugas Security', 'Keterangan'];

      sideHeaders.forEach((h, i) => {
        // Left block (cols 1..7)
        const cl = hdr.getCell(1 + i);
        cl.value = h;
        cl.font = { name: 'Calibri', size: 9, bold: true, color: { argb: COLORS.white } };
        cl.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.navyPrimary } };
        cl.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cl.border = HEADER_BORDER;

        // Right block (cols 9..15)
        const cr = hdr.getCell(9 + i);
        cr.value = h;
        cr.font = { name: 'Calibri', size: 9, bold: true, color: { argb: COLORS.white } };
        cr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.navyPrimary } };
        cr.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cr.border = HEADER_BORDER;
      });
      hdr.getCell(8).value = '';
      ws.views = [{ state: 'frozen', ySplit: hdrRow }];

      const renderSlotSide = (
        row: ExcelJS.Row,
        colOffset: number,
        dayNum: number,
        slotIdx: number,
        isValidDay: boolean
      ) => {
        if (!isValidDay) {
          for (let i = 0; i < 7; i++) {
            const c = row.getCell(colOffset + i);
            c.value = '';
          }
          return;
        }

        const sch = STANDARD_SLOTS[slotIdx];
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
        const isFutureDay = dateStr > todayWitaStr;
        const sess = complianceMap.get(`${dateStr}_${sch.patrolNumber}`);
        const bgArgb = dayNum % 2 === 0 ? COLORS.zebraOdd : COLORS.white;

        const schedRange = `${sch.startTime} – ${sch.endTime}`;
        let timeStr = '—';
        let rateStr = isFutureDay ? '—' : '0%';
        let roomsStr = isFutureDay ? '—' : `0/${totalActiveRooms}`;
        let officerStr = '—';
        let ketStr = isFutureDay ? 'Terjadwal' : 'Belum Berjalan';
        let tone: 'success' | 'warn' | 'danger' | 'neutral' = 'neutral';

        if (sess) {
          const allChecks = sess.sessionFloors.flatMap(sf => sf.patrolChecks);
          const uniqCount = new Set(allChecks.map(c => c.roomId || c.id)).size;
          let rate = totalActiveRooms > 0 ? Math.min(100, Math.round((uniqCount / totalActiveRooms) * 100)) : 100;
          if (sess.status === 'completed' && uniqCount >= totalActiveRooms) rate = 100;
          const findingsCnt = allChecks.filter(c => c.condition === 'finding').length;

          if (sess.startedAt) {
            const st = formatWitaTime(sess.startedAt);
            if (sess.completedAt) {
              const en = formatWitaTime(sess.completedAt);
              const dur = Math.max(1, Math.round((sess.completedAt.getTime() - sess.startedAt.getTime()) / 60000));
              timeStr = `${st}–${en} (${dur}m)`;
            } else {
              timeStr = `${st} (Berjalan)`;
            }
          }

          rateStr = `${rate}%`;
          roomsStr = `${uniqCount}/${totalActiveRooms}`;
          officerStr = sess.user?.name || 'Petugas';
          ketStr = findingsCnt > 0 ? `${findingsCnt} Temuan` : cleanSessionNotes(sess.notes, sess.status);
          tone = rate >= 100 && sess.status === 'completed' ? 'success' : rate >= 50 ? 'warn' : 'danger';
        }

        const vals = [slotIdx === 0 ? dayNum : '', schedRange, timeStr, rateStr, roomsStr, officerStr, ketStr];
        const aligns: ('center' | 'left')[] = ['center', 'center', 'center', 'center', 'center', 'left', 'left'];
        const isLastSlotOfDay = slotIdx === 7;

        vals.forEach((v, idx) => {
          const cell = row.getCell(colOffset + idx);
          if (idx > 0 || slotIdx === 0) cell.value = v;
          cell.font = {
            name: 'Calibri',
            size: 8.5,
            bold: idx === 0,
            color: { argb: sess ? COLORS.textPrimary : COLORS.textMuted },
          };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: idx === 0 ? COLORS.infoBg : bgArgb } };
          cell.alignment = { vertical: 'middle', horizontal: aligns[idx], wrapText: idx >= 5 };
          cell.border = {
            top: slotIdx === 0 ? { style: 'medium', color: { argb: COLORS.borderDark } } : { style: 'thin', color: { argb: COLORS.borderLight } },
            bottom: isLastSlotOfDay ? { style: 'medium', color: { argb: COLORS.borderDark } } : { style: 'thin', color: { argb: COLORS.borderLight } },
            left: idx === 0 ? { style: 'medium', color: { argb: COLORS.borderDark } } : { style: 'thin', color: { argb: COLORS.borderLight } },
            right: idx === 6 ? { style: 'medium', color: { argb: COLORS.borderDark } } : { style: 'thin', color: { argb: COLORS.borderLight } },
          };
        });

        if (sess && tone !== 'neutral') {
          applyBadgeCellStyle(row.getCell(colOffset + 3), tone);
        }
      };

      const firstDataRow = cRow;
      for (let i = 0; i < 128; i++) {
        const leftDay = Math.floor(i / 8) + 1;
        const rightDay = leftDay + 16;
        const slotIdx = i % 8;

        const rowNum = cRow++;
        const row = ws.getRow(rowNum);
        row.height = 18;

        renderSlotSide(row, 1, leftDay, slotIdx, leftDay <= 16);
        row.getCell(8).value = '';
        renderSlotSide(row, 9, rightDay, slotIdx, rightDay <= daysInTargetMonth);
      }

      // Merge vertical Date cells (8 rows per day) for crystal-clear day grouping!
      for (let dBlock = 0; dBlock < 16; dBlock++) {
        const startR = firstDataRow + dBlock * 8;
        const endR = startR + 7;
        ws.mergeCells(`A${startR}:A${endR}`);
        const leftDateCell = ws.getCell(`A${startR}`);
        leftDateCell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: COLORS.navyPrimary } };
        leftDateCell.alignment = { vertical: 'middle', horizontal: 'center' };

        const rightDay = dBlock + 17;
        if (rightDay <= daysInTargetMonth) {
          ws.mergeCells(`I${startR}:I${endR}`);
          const rightDateCell = ws.getCell(`I${startR}`);
          rightDateCell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: COLORS.navyPrimary } };
          rightDateCell.alignment = { vertical: 'middle', horizontal: 'center' };
        }
      }
    };

    const buildRankingSheet = () => {
      const ws = wb.addWorksheet('Peringkat Security');
      ws.columns = [
        { width: 16 }, // A: Peringkat
        { width: 14 }, // B: NIK
        { width: 26 }, // C: Nama Petugas
        { width: 16 }, // D: Sesi Selesai
        { width: 16 }, // E: Sesi Sebagian
        { width: 18 }, // F: Total Ruangan Cek
        { width: 16 }, // G: Kepatuhan (%)
        { width: 16 }, // H: Laporan Temuan
        { width: 15 }, // I: Skor Disiplin
        { width: 28 }, // J: Penghargaan / Badge
      ];

      let rRow = applyCorporateBanner(
        ws,
        10,
        `LAPORAN PERINGKAT & EVALUASI DISIPLIN PETUGAS SECURITY — ${targetMonthName.toUpperCase()} ${year}`,
        `Periode Evaluasi: ${targetMonthName} ${year}  •  Total Personel Aktif: ${securityUsersForRanking.length} Petugas  •  Dicetak: ${printedAtStr}`,
        'landscape'
      );

      const hdrRow = rRow++;
      styleTableHeaderRow(ws, hdrRow, [
        'Peringkat',
        'NIK',
        'Nama Petugas Security',
        'Sesi Selesai',
        'Sesi Sebagian',
        'Total Ruangan Cek',
        'Ketuntasan (%)',
        'Temuan Dilaporkan',
        'Skor Disiplin',
        'Penghargaan / Badge',
      ]);
      ws.views = [{ state: 'frozen', ySplit: hdrRow }];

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
        const rankLabel =
          idx === 0
            ? '🥇 Juara 1'
            : idx === 1
              ? '🥈 Juara 2'
              : idx === 2
                ? '🥉 Juara 3'
                : `Peringkat #${idx + 1}`;

        const r = styleDataRow(
          ws,
          rRow++,
          [
            rankLabel,
            u.employeeId,
            u.name,
            `${u.completed} Sesi`,
            `${u.incomplete} Sesi`,
            `${u.totalRoomsChecked} Ruangan`,
            `${u.onTimeRate}%`,
            `${u.findingsCount} Temuan`,
            u.score,
            u.badges,
          ],
          idx % 2 === 1,
          ['center', 'center', 'left', 'center', 'center', 'center', 'center', 'center', 'center', 'left']
        );

        if (idx < 3) {
          const medalBg = idx === 0 ? COLORS.goldBg : idx === 1 ? COLORS.silverBg : COLORS.bronzeBg;
          for (let c = 1; c <= 10; c++) {
            r.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: medalBg } };
            if (c <= 3 || c === 9) {
              r.getCell(c).font = { name: 'Calibri', size: 10, bold: true, color: { argb: COLORS.navyDark } };
            }
          }
        }

        if (u.completed > 0 || u.incomplete > 0) {
          applyBadgeCellStyle(r.getCell(7), u.onTimeRate >= 90 ? 'success' : u.onTimeRate >= 70 ? 'warn' : 'danger');
        }
      });
    };

    // Assemble sheets putting the primary requested view FIRST as the active tab!
    if (type === 'compliance') {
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
      buildSummarySheet();
      buildMatrixSheet();
      buildRankingSheet();
      buildFindingsSheet();
      buildRoomChecksLogSheet();
    } else {
      // daily & weekly
      buildSummarySheet();
      buildMatrixSheet();
      buildRoomChecksLogSheet();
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
