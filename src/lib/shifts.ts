// Utility for dynamic real-time shift & 3-hour patrol slot detection (WITA / Asia/Makassar)

export interface ShiftInfo {
  id?: string;
  name: string;
  code?: string;
  startTime: string; // "07:00"
  endTime: string;   // "19:00"
}

export interface ScheduleSlotInfo {
  id?: string;
  patrolNumber: number;
  name?: string;
  startTime: string; // "00:00"
  endTime: string;   // "03:00"
  isActive?: boolean;
}

export function getMakassarTimeParts(date: Date = new Date()): { hour: number; minute: number; timeStr: string } {
  const timeFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Makassar',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const raw = timeFormatter.format(date).replace('.', ':');
  const [hRaw, mRaw] = raw.split(':').map(Number);
  const hour = hRaw === 24 ? 0 : (isNaN(hRaw) ? 0 : hRaw);
  const minute = isNaN(mRaw) ? 0 : mRaw;
  const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return { hour, minute, timeStr };
}

export function getCurrentTimeMakassar(): { hour: number; minute: number; timeStr: string } {
  return getMakassarTimeParts(new Date());
}

export function isTimeInShift(timeStr: string, startTime: string, endTime: string): boolean {
  // Handle 00:00 as end-of-day midnight (24:00) for daytime/evening slots like 21:00 - 00:00
  if (endTime === '00:00' && startTime > '00:00') {
    return timeStr >= startTime;
  }
  if (startTime < endTime) {
    return timeStr >= startTime && timeStr < endTime;
  }
  // Overnight shift crossing midnight: e.g. 19:00 - 07:00
  return timeStr >= startTime || timeStr < endTime;
}

export function getShiftByTime<T extends ShiftInfo>(timeStr: string, shifts?: T[] | null): T | ShiftInfo {
  if (shifts && shifts.length > 0) {
    const matched = shifts.find(s => isTimeInShift(timeStr, s.startTime, s.endTime));
    if (matched) return matched;
  }

  const hour = parseInt(timeStr.split(':')[0] || '0', 10);
  if (hour >= 7 && hour < 19) {
    const dbPagi = shifts?.find(s => s.code?.toUpperCase() === 'PAGI' || s.name.toLowerCase().includes('pagi'));
    if (dbPagi) return dbPagi;
    return {
      name: 'Shift Pagi',
      code: 'PAGI',
      startTime: '07:00',
      endTime: '19:00',
    };
  }

  const dbMalam = shifts?.find(s => s.code?.toUpperCase() === 'MALAM' || s.name.toLowerCase().includes('malam'));
  if (dbMalam) return dbMalam;
  return {
    name: 'Shift Malam',
    code: 'MALAM',
    startTime: '19:00',
    endTime: '07:00',
  };
}

export function getRealtimeShift<T extends ShiftInfo>(shifts?: T[] | null): T | ShiftInfo {
  const { timeStr } = getCurrentTimeMakassar();
  return getShiftByTime(timeStr, shifts);
}

export function getOppositeShift<T extends ShiftInfo>(currentShift: ShiftInfo | null | undefined, shifts: T[]): T | null {
  if (!shifts || shifts.length === 0) return null;
  if (!currentShift) return shifts[0];

  const other = shifts.find(s => {
    if (currentShift.id && s.id) return s.id !== currentShift.id;
    if (currentShift.code && s.code) return s.code.toUpperCase() !== currentShift.code.toUpperCase();
    return s.name.toLowerCase() !== currentShift.name.toLowerCase();
  });

  return other || shifts[0];
}

/**
 * Permanent Rule: Patrol numbering starts at Patroli #1 from 00:00 in 3-hour intervals (1..8):
 * #1: 00:00-03:00 | #2: 03:00-06:00 | #3: 06:00-09:00 | #4: 09:00-12:00
 * #5: 12:00-15:00 | #6: 15:00-18:00 | #7: 18:00-21:00 | #8: 21:00-00:00
 * Security guards may patrol at ANY time (never blocked); Dashboard maps timestamp to the corresponding patrol slot.
 */
export function getStandard3HourSlot(date: Date = new Date()): number {
  const { hour } = getMakassarTimeParts(date);
  return Math.min(8, Math.max(1, Math.floor(hour / 3) + 1));
}

export function resolvePatrolSlotFromTime<T extends ScheduleSlotInfo>(
  date: Date = new Date(),
  schedules?: T[] | null
): { patrolNumber: number; schedule: T | null; timeStr: string } {
  const { hour, timeStr } = getMakassarTimeParts(date);
  const slotBy3Hour = Math.min(8, Math.max(1, Math.floor(hour / 3) + 1));

  const activeScheds = (schedules || []).filter(s => s.isActive !== false);
  if (activeScheds.length > 0) {
    // 1. Prefer exact 3-hour slot number if schedule exists for it and time matches or is standard
    const byTime = activeScheds.find(s => isTimeInShift(timeStr, s.startTime, s.endTime));
    if (byTime && byTime.patrolNumber >= 1 && byTime.patrolNumber <= 8) {
      return { patrolNumber: byTime.patrolNumber, schedule: byTime, timeStr };
    }
    const bySlotNum = activeScheds.find(s => s.patrolNumber === slotBy3Hour);
    if (bySlotNum) {
      return { patrolNumber: slotBy3Hour, schedule: bySlotNum, timeStr };
    }
  }

  return { patrolNumber: slotBy3Hour, schedule: null, timeStr };
}

/**
 * Resolves effective patrol slot (1..8) for any historical or active session on Dashboard/Reports.
 * If session.patrolNumber is already 1..8 and startedAt is missing, uses patrolNumber.
 * If startedAt is present and patrolNumber is out-of-range (>8) or mismatched from sequential legacy numbering,
 * maps cleanly by startedAt WITA 3-hour window.
 */
export function resolveEffectivePatrolNumber<T extends ScheduleSlotInfo>(
  session: { patrolNumber?: number | null; startedAt?: Date | string | null },
  schedules?: T[] | null
): number {
  if (session.startedAt) {
    const dt = session.startedAt instanceof Date ? session.startedAt : new Date(session.startedAt);
    if (!isNaN(dt.getTime())) {
      return resolvePatrolSlotFromTime(dt, schedules).patrolNumber;
    }
  }
  const raw = session.patrolNumber || 1;
  if (raw >= 1 && raw <= 8) return raw;
  return ((raw - 1) % 8) + 1;
}

export function resolveShiftForSchedule<T extends ShiftInfo>(
  schedule?: { patrolNumber?: number; startTime?: string; endTime?: string } | null,
  shifts?: T[] | null,
  referenceDate?: Date | null
): T | ShiftInfo {
  if (referenceDate && !isNaN(referenceDate.getTime())) {
    const { timeStr } = getMakassarTimeParts(referenceDate);
    return getShiftByTime(timeStr, shifts);
  }
  if (schedule?.startTime) {
    return getShiftByTime(schedule.startTime, shifts);
  }
  if (schedule?.patrolNumber !== undefined && schedule.patrolNumber !== null) {
    // 3-hour slots from 00:00:
    // #1 (00-03), #2 (03-06) -> Malam; #3 (06-09) -> Pagi/Malam transition (07:00+ Pagi); #4 (09-12), #5 (12-15), #6 (15-18) -> Pagi; #7 (18-21), #8 (21-00) -> Malam
    const approxHour = ((schedule.patrolNumber - 1) * 3 + 1) % 24;
    const approxTime = `${String(approxHour).padStart(2, '0')}:30`;
    return getShiftByTime(approxTime, shifts);
  }
  return getRealtimeShift(shifts);
}

export function getTodayMakassar(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(new Date());
}

export function formatDateMakassar(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar' }).format(date);
}

/**
 * Returns exact UTC boundaries corresponding to 00:00:00.000 - 23:59:59.999 WITA (UTC+8)
 * so server-side queries work identically regardless of whether OS timezone is UTC or Asia/Makassar.
 */
export function getMakassarDayBoundsUtc(dateStr?: string): {
  dateStr: string;
  patrolDateUtc: Date;
  startUtc: Date;
  endUtc: Date;
} {
  const targetStr = dateStr || getTodayMakassar();
  const [y, m, d] = targetStr.split('-').map(Number);
  const patrolDateUtc = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
  // 00:00 WITA == previous day 16:00 UTC (UTC - 8 hours)
  const startUtc = new Date(patrolDateUtc.getTime() - 8 * 3600 * 1000);
  const endUtc = new Date(startUtc.getTime() + 24 * 3600 * 1000 - 1);
  return { dateStr: targetStr, patrolDateUtc, startUtc, endUtc };
}
