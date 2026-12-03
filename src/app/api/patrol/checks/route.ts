import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { rooms as mockRooms } from '@/lib/dummy-data';
import {
  resolveShiftForSchedule,
  resolvePatrolSlotFromTime,
  getTodayMakassar,
} from '@/lib/shifts';
import { reconcileSessionAndFloorCompletion } from '@/lib/patrol-completion';

// POST /api/patrol/checks - Submit a room check (idempotent per sessionFloor + room)
export async function POST(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'security' && auth.role !== 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const {
      sessionId,
      sessionFloorId,
      roomId,
      roomCode,
      acStatus,
      lightStatus,
      condition,
      remarks,
      photoBase64,
      checklistValues,
      checkedAt,
    } = body;

    let realRoomId = roomId;
    const isRoomDummy = !roomId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roomId) || String(roomId).startsWith('room-');

    if (isRoomDummy && roomId) {
      let mockRoom = mockRooms.find(r => r.id === roomId || r.code.toLowerCase() === String(roomId).toLowerCase());
      if (!mockRoom) {
        const match = String(roomId).match(/^room-([a-z0-9]+)-(\d+)$/i);
        if (match) {
          const floorPart = match[1].toLowerCase();
          const numPart = String(match[2]).padStart(2, '0');
          const normalizedId = `room-${floorPart}-${numPart}`;
          mockRoom = mockRooms.find(r => r.id === normalizedId);
        }
      }
      if (!mockRoom) {
        const matchL1 = String(roomId).match(/^room-(\d+)$/i);
        if (matchL1) {
          const numPart = String(matchL1[1]).padStart(2, '0');
          const normalizedId = `room-l1-${numPart}`;
          mockRoom = mockRooms.find(r => r.id === normalizedId);
        }
      }

      if (mockRoom) {
        const dbRoom = await prisma.room.findUnique({ where: { code: mockRoom.code } });
        if (dbRoom) {
          realRoomId = dbRoom.id;
        }
      }
    }

    let room = realRoomId ? await prisma.room.findUnique({ where: { id: realRoomId }, include: { floor: true } }) : null;
    if (!room && roomCode) {
      room = await prisma.room.findUnique({ where: { code: String(roomCode).trim().toUpperCase() }, include: { floor: true } });
    }
    if (!room && roomId) {
      const cleanCode = String(roomId).replace(/^room-/, '').toUpperCase();
      room = await prisma.room.findUnique({ where: { code: cleanCode }, include: { floor: true } });
    }
    if (!room) {
      return NextResponse.json({ error: `Ruangan '${roomCode || roomId}' tidak ditemukan` }, { status: 404 });
    }
    realRoomId = room.id;

    let realSessionFloorId = sessionFloorId;
    let targetSessionId = '';
    const isDummy = !sessionFloorId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionFloorId) || String(sessionFloorId).startsWith('sf-');

    const todayStr = getTodayMakassar();
    const patrolDate = new Date(todayStr);

    if (isDummy) {
      let session = null;

      // 1. If explicit real sessionId was sent, prefer it
      if (sessionId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
        const found = await prisma.patrolSession.findUnique({
          where: { id: sessionId },
          include: { sessionFloors: { include: { floor: true } } },
        });
        if (found && (auth.role === 'admin' || found.userId === auth.id)) {
          session = found;
        }
      }

      // 2. Find current in_progress session for this officer
      if (!session) {
        session = await prisma.patrolSession.findFirst({
          where: {
            userId: auth.id,
            status: 'in_progress',
          },
          include: { sessionFloors: { include: { floor: true } } },
          orderBy: { startedAt: 'desc' },
        });
      }

      // 3. Anti-Ghost-Session Guard: if check arrived as a delayed retry right after session finished (< 45 mins ago),
      // attach to that recently finished session instead of spawning a phantom session!
      if (!session) {
        const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000);
        const recentFinished = await prisma.patrolSession.findFirst({
          where: {
            userId: auth.id,
            patrolDate,
            completedAt: { gte: fortyFiveMinsAgo },
          },
          include: { sessionFloors: { include: { floor: true } } },
          orderBy: { completedAt: 'desc' },
        });
        if (recentFinished) {
          const checkTimeMs = checkedAt ? new Date(checkedAt).getTime() : Date.now();
          const compTimeMs = recentFinished.completedAt ? recentFinished.completedAt.getTime() : Date.now();
          if (checkTimeMs <= compTimeMs + 5 * 60 * 1000) {
            session = recentFinished;
          }
        }
      }

      // 4. Create new session mapped by 3-hour slot from 00:00 WITA if genuinely starting offline
      if (!session) {
        const now = checkedAt ? new Date(checkedAt) : new Date();
        const allSchedules = await prisma.patrolSchedule.findMany({
          where: { isActive: true },
          orderBy: { patrolNumber: 'asc' },
        });
        const slotInfo = resolvePatrolSlotFromTime(now, allSchedules);
        const matchingSchedule = slotInfo.schedule;

        let sessionShiftId = auth.shiftId || '';
        try {
          const activeShifts = await prisma.shift.findMany({ where: { isActive: true } });
          const resolved = resolveShiftForSchedule(matchingSchedule, activeShifts, now);
          if (resolved && 'id' in resolved && resolved.id) {
            sessionShiftId = resolved.id;
          }
        } catch {
          if (!sessionShiftId) {
            const defaultShift = await prisma.shift.findFirst({ where: { isActive: true } });
            sessionShiftId = defaultShift?.id || '';
          }
        }

        const floors = await prisma.floor.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });

        session = await prisma.patrolSession.create({
          data: {
            userId: auth.id,
            scheduleId: matchingSchedule?.id || null,
            shiftId: sessionShiftId,
            patrolDate,
            patrolNumber: slotInfo.patrolNumber,
            status: 'in_progress',
            startedAt: now,
            sessionFloors: {
              create: floors.map(f => ({
                floorId: f.id,
                floorNameSnapshot: f.name,
                floorCodeSnapshot: f.code,
              })),
            },
          },
          include: { sessionFloors: { include: { floor: true } } },
        });
      }

      let sessionFloor = session.sessionFloors.find(sf =>
        sf.floorId === room!.floorId ||
        sf.floorCodeSnapshot?.toUpperCase() === room!.floor.code?.toUpperCase() ||
        (sf.floor && sf.floor.code.toUpperCase() === room!.floor.code.toUpperCase())
      );

      if (!sessionFloor) {
        const createdSf = await prisma.patrolSessionFloor.create({
          data: {
            sessionId: session.id,
            floorId: room.floorId,
            floorNameSnapshot: room.floor.name,
            floorCodeSnapshot: room.floor.code,
            status: 'in_progress',
            startedAt: new Date(),
          },
          include: { floor: true },
        });
        sessionFloor = createdSf;
      }

      realSessionFloorId = sessionFloor.id;
      targetSessionId = session.id;
    } else {
      const sessionFloor = await prisma.patrolSessionFloor.findUnique({
        where: { id: realSessionFloorId },
        include: { session: { select: { id: true, userId: true, notes: true } } },
      });
      if (!sessionFloor) {
        return NextResponse.json({ error: 'Session floor tidak ditemukan' }, { status: 404 });
      }

      targetSessionId = sessionFloor.session.id;

      // If session floor belongs to another officer (and is not a joined collaborative session), route to officer's own active session
      const isCollab = Boolean(sessionFloor.session.notes?.includes('[BERGABUNG:'));
      if (auth.role === 'security' && sessionFloor.session.userId !== auth.id && !isCollab) {
        const userSession = await prisma.patrolSession.findFirst({
          where: {
            userId: auth.id,
            status: 'in_progress',
          },
          include: { sessionFloors: true },
          orderBy: { startedAt: 'desc' },
        });

        if (userSession) {
          const matchingSf = userSession.sessionFloors.find(sf => sf.floorId === room!.floorId);
          if (matchingSf) {
            realSessionFloorId = matchingSf.id;
            targetSessionId = userSession.id;
          }
        }
      }
    }

    let resolvedAcStatus = acStatus;
    if (!resolvedAcStatus && checklistValues && typeof checklistValues === 'object') {
      const acVal = checklistValues['AC'] || checklistValues['ac'];
      if (acVal === 'on' || acVal === 'off' || acVal === 'not_available') {
        resolvedAcStatus = acVal;
      }
    }
    if (!resolvedAcStatus) resolvedAcStatus = 'not_available';

    let resolvedLightStatus = lightStatus;
    if (!resolvedLightStatus && checklistValues && typeof checklistValues === 'object') {
      const lightVal = checklistValues['Lampu'] || checklistValues['lampu'];
      if (lightVal === 'on' || lightVal === 'off') {
        resolvedLightStatus = lightVal;
      }
    }
    if (!resolvedLightStatus) resolvedLightStatus = 'off';

    const checkTimestamp = checkedAt ? new Date(checkedAt) : new Date();

    // Idempotent check upsert per (sessionFloorId, roomId) to prevent duplicate rows on network retry
    const existingCheck = await prisma.patrolCheck.findFirst({
      where: {
        sessionFloorId: realSessionFloorId,
        roomId: realRoomId,
      },
    });

    const check = existingCheck
      ? await prisma.patrolCheck.update({
          where: { id: existingCheck.id },
          data: {
            userId: auth.id,
            roomNameSnapshot: room.name,
            roomCodeSnapshot: room.code,
            floorNameSnapshot: room.floor.name,
            roomOrderSnapshot: room.patrolOrder,
            acStatus: resolvedAcStatus,
            lightStatus: resolvedLightStatus,
            checklistValues: checklistValues ? checklistValues : undefined,
            condition: condition || 'normal',
            remarks,
            checkedAt: checkTimestamp,
          },
        })
      : await prisma.patrolCheck.create({
          data: {
            sessionFloorId: realSessionFloorId,
            roomId: realRoomId,
            userId: auth.id,
            roomNameSnapshot: room.name,
            roomCodeSnapshot: room.code,
            floorNameSnapshot: room.floor.name,
            roomOrderSnapshot: room.patrolOrder,
            acStatus: resolvedAcStatus,
            lightStatus: resolvedLightStatus,
            checklistValues: checklistValues ? checklistValues : undefined,
            condition: condition || 'normal',
            remarks,
            checkedAt: checkTimestamp,
          },
        });

    // Save photo if provided
    let savedPhotoPath: string | null = null;
    if (photoBase64 && typeof photoBase64 === 'string' && photoBase64.length > 100) {
      try {
        const fs = await import('fs/promises');
        const path = await import('path');

        const base64Data = photoBase64.replace(/^data:image\/\w+;base64,/, '');
        const buffer = Buffer.from(base64Data, 'base64');
        const fileName = `patrol-${check.id}-${Date.now()}.jpg`;
        const baseDir = process.env.APP_DIR || (process as any)['cwd']();
        const publicUploadDir = path.join(/*turbopackIgnore: true*/ baseDir, 'public', 'uploads', 'patrol');

        await fs.mkdir(publicUploadDir, { recursive: true }).catch(() => {});
        await fs.writeFile(path.join(/*turbopackIgnore: true*/ publicUploadDir, fileName), buffer);
        savedPhotoPath = `/uploads/patrol/${fileName}`;

        const existingPhoto = await prisma.patrolPhoto.findFirst({
          where: { checkId: check.id },
        });

        if (existingPhoto) {
          // Remove old replaced file if re-inspecting room
          if (existingPhoto.filePath) {
            const oldName = path.basename(existingPhoto.filePath);
            if (oldName && oldName !== fileName) {
              await fs.unlink(path.join(/*turbopackIgnore: true*/ publicUploadDir, oldName)).catch(() => {});
            }
          }
          await prisma.patrolPhoto.update({
            where: { id: existingPhoto.id },
            data: {
              filePath: `/uploads/patrol/${fileName}`,
              originalFilename: fileName,
              fileSize: buffer.length,
              takenAt: checkTimestamp,
            },
          });
        } else {
          await prisma.patrolPhoto.create({
            data: {
              checkId: check.id,
              userId: auth.id,
              filePath: `/uploads/patrol/${fileName}`,
              originalFilename: fileName,
              fileSize: buffer.length,
              mimeType: 'image/jpeg',
              isPrimary: true,
              hasWatermark: true,
              takenAt: checkTimestamp,
            },
          });
        }
      } catch (photoErr) {
        console.error('Photo save error (non-fatal):', photoErr);
      }
    }

    // Reconcile floor & session completion!
    // Supports QR scanned at start, middle, OR end: if QR was already scanned earlier on this floor
    // and this was the final active room on the floor, the floor (and session if 12/12) promotes to 'completed'!
    const reconciled = targetSessionId
      ? await reconcileSessionAndFloorCompletion(targetSessionId, auth.id)
      : null;

    const floorSummary = reconciled?.floorStatuses[room.floor.code.toUpperCase()] || null;

    await prisma.activityLog.create({
      data: { userId: auth.id, action: 'check_room', entityType: 'patrol_check', entityId: check.id },
    }).catch(() => {});

    return NextResponse.json(
      {
        ...check,
        photoUrl: savedPhotoPath,
        sessionId: targetSessionId,
        floorStatus: floorSummary?.status || 'in_progress',
        floorCompleted: floorSummary?.status === 'completed',
        sessionCompleted: reconciled?.sessionCompleted || false,
      },
      { status: 201 }
    );
  } catch (error: any) {
    if (error?.code === 'ECONNRESET' || error?.name === 'AbortError' || String(error?.message || '').toLowerCase() === 'aborted' || request.signal?.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    console.error('Check submission error:', error);
    const msg = error instanceof Error ? error.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
