import prisma from '@/lib/prisma';

export interface ReconcileResult {
  sessionId: string;
  sessionStatus: string;
  sessionCompleted: boolean;
  completedFloorsCount: number;
  totalActiveFloors: number;
  floorStatuses: Record<string, { status: string; checkedRooms: number; totalRooms: number; qrValidated: boolean }>;
}

/**
 * Permanent Operational Invariant:
 * 1. Security officers are free to scan the floor QR barcode at ANY time:
 *    at the start (0/N rooms), in the middle (k/N rooms), or at the end (N/N rooms).
 * 2. A floor automatically transitions to 'completed' whenever BOTH conditions are met:
 *    - All currently active rooms on that floor have been inspected in this session floor, AND
 *    - QR validation requirement is satisfied (per_floor or session mode).
 * 3. A patrol session automatically transitions to 'completed' ONLY when ALL active floors are 'completed'.
 */
export async function reconcileSessionAndFloorCompletion(
  sessionId: string,
  actorUserId?: string
): Promise<ReconcileResult | null> {
  const session = await prisma.patrolSession.findUnique({
    where: { id: sessionId },
    include: {
      sessionFloors: {
        include: {
          floor: { select: { id: true, code: true, isActive: true } },
          patrolChecks: {
            select: {
              id: true,
              roomId: true,
              roomCodeSnapshot: true,
              checkedAt: true,
            },
          },
        },
      },
    },
  });

  if (!session) return null;

  const [activeFloors, settingsRows] = await Promise.all([
    prisma.floor.findMany({
      where: { isActive: true },
      include: {
        rooms: {
          where: { isActive: true },
          select: { id: true, code: true },
        },
      },
      orderBy: { sortOrder: 'asc' },
    }),
    prisma.systemSetting.findMany({
      where: {
        key: { in: ['require_qr', 'qr_required', 'qr_scan_mode'] },
      },
    }),
  ]);

  const settingsMap: Record<string, string> = {};
  for (const s of settingsRows) {
    settingsMap[s.key] = s.value;
  }

  const requireQrVal = settingsMap['require_qr'] ?? settingsMap['qr_required'] ?? 'true';
  const isRequireQr = requireQrVal !== 'false';
  const qrScanMode = settingsMap['qr_scan_mode'] || 'per_floor';
  const anyFloorQrValidated = session.sessionFloors.some(sf => sf.qrValidated);

  const floorStatuses: ReconcileResult['floorStatuses'] = {};
  let latestTimestampMs = session.startedAt ? session.startedAt.getTime() : Date.now();
  const now = new Date();

  const activeFloorsById = new Map(activeFloors.map(f => [f.id, f]));
  const activeFloorsByCode = new Map(activeFloors.map(f => [f.code.toUpperCase(), f]));

  // Ensure every active floor has a corresponding PatrolSessionFloor row (in case PJ added a floor mid-day)
  for (const af of activeFloors) {
    const exists = session.sessionFloors.some(
      sf => sf.floorId === af.id || sf.floorCodeSnapshot.toUpperCase() === af.code.toUpperCase()
    );
    if (!exists && session.status === 'in_progress') {
      const createdSf = await prisma.patrolSessionFloor.create({
        data: {
          sessionId: session.id,
          floorId: af.id,
          floorNameSnapshot: af.name,
          floorCodeSnapshot: af.code,
          status: 'pending',
        },
        include: {
          floor: { select: { id: true, code: true, isActive: true } },
          patrolChecks: {
            select: { id: true, roomId: true, roomCodeSnapshot: true, checkedAt: true },
          },
        },
      });
      session.sessionFloors.push(createdSf);
    }
  }

  for (const sf of session.sessionFloors) {
    const floorDef =
      activeFloorsById.get(sf.floorId) ||
      activeFloorsByCode.get((sf.floorCodeSnapshot || sf.floor?.code || '').toUpperCase());

    const activeRooms = floorDef?.rooms || [];
    const totalRooms = activeRooms.length;

    const checkedIds = new Set<string>();
    const checkedCodes = new Set<string>();
    for (const c of sf.patrolChecks) {
      if (c.roomId) checkedIds.add(c.roomId);
      if (c.roomCodeSnapshot) checkedCodes.add(c.roomCodeSnapshot.toUpperCase());
      if (c.checkedAt && c.checkedAt.getTime() > latestTimestampMs) {
        latestTimestampMs = c.checkedAt.getTime();
      }
    }
    if (sf.qrScannedAt && sf.qrScannedAt.getTime() > latestTimestampMs) {
      latestTimestampMs = sf.qrScannedAt.getTime();
    }

    let checkedActiveCount = 0;
    for (const r of activeRooms) {
      if (checkedIds.has(r.id) || checkedCodes.has(r.code.toUpperCase())) {
        checkedActiveCount++;
      }
    }

    const allRoomsChecked = totalRooms > 0 ? checkedActiveCount >= totalRooms : sf.patrolChecks.length > 0;
    const isQrSatisfied = !isRequireQr || (qrScanMode === 'per_floor' ? sf.qrValidated : anyFloorQrValidated);

    let desiredStatus: 'pending' | 'in_progress' | 'completed' = sf.status;
    if (allRoomsChecked && isQrSatisfied) {
      desiredStatus = 'completed';
    } else if (checkedActiveCount > 0 || sf.patrolChecks.length > 0 || sf.qrValidated) {
      desiredStatus = 'in_progress';
    } else {
      desiredStatus = 'pending';
    }

    if (session.status === 'in_progress' && desiredStatus !== sf.status) {
      await prisma.patrolSessionFloor.update({
        where: { id: sf.id },
        data: {
          status: desiredStatus,
          startedAt: sf.startedAt || now,
          completedAt: desiredStatus === 'completed' ? (sf.completedAt || new Date(latestTimestampMs)) : null,
        },
      });
      sf.status = desiredStatus;
    }

    const codeKey = (floorDef?.code || sf.floorCodeSnapshot || sf.id).toUpperCase();
    floorStatuses[codeKey] = {
      status: sf.status,
      checkedRooms: checkedActiveCount,
      totalRooms,
      qrValidated: sf.qrValidated,
    };
  }

  let completedFloorsCount = 0;
  for (const af of activeFloors) {
    const fs = floorStatuses[af.code.toUpperCase()];
    if (fs && fs.status === 'completed') {
      completedFloorsCount++;
    }
  }

  const allActiveFloorsCompleted =
    activeFloors.length > 0 && completedFloorsCount >= activeFloors.length;

  let finalSessionStatus: string = session.status;
  let sessionCompleted = session.status === 'completed';

  if (session.status === 'in_progress' && allActiveFloorsCompleted) {
    const completionTime = new Date(Math.max(latestTimestampMs, session.startedAt?.getTime() || 0));
    await prisma.patrolSession.update({
      where: { id: session.id },
      data: {
        status: 'completed',
        completedAt: session.completedAt || completionTime,
      },
    });
    finalSessionStatus = 'completed';
    sessionCompleted = true;

    if (actorUserId) {
      await prisma.activityLog.create({
        data: {
          userId: actorUserId,
          action: 'complete_patrol',
          entityType: 'patrol_session',
          entityId: session.id,
          metadata: { autoReconciled: true, completedFloorsCount },
        },
      }).catch(() => {});
    }
  }

  return {
    sessionId: session.id,
    sessionStatus: finalSessionStatus,
    sessionCompleted,
    completedFloorsCount,
    totalActiveFloors: activeFloors.length,
    floorStatuses,
  };
}
