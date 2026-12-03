import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { rooms as mockRooms } from '@/lib/dummy-data';
import { isOfficialQrValidForFloor, OFFICIAL_QR_MAP, validateAnyOfficialFloorQr } from '@/lib/qr-constants';
import {
  resolvePatrolSlotFromTime,
  resolveShiftForSchedule,
  getTodayMakassar,
} from '@/lib/shifts';
import { reconcileSessionAndFloorCompletion } from '@/lib/patrol-completion';
import fs from 'fs/promises';
import path from 'path';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'security' && auth.role !== 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const checks: any[] = Array.isArray(body.checks) ? body.checks : [];
    const findings: any[] = Array.isArray(body.findings) ? body.findings : [];
    const qrScans: any[] = Array.isArray(body.qrScans) ? body.qrScans : [];

    // Anti-Ghost-Session Guard: do nothing if sync bundle is completely empty
    if (checks.length === 0 && findings.length === 0 && qrScans.length === 0 && !body.status) {
      return NextResponse.json({
        success: true,
        session: null,
        syncedCheckIds: [],
        syncedFindingIds: [],
        syncedQrScanIds: [],
        totalSynced: 0,
      });
    }

    const syncedCheckIds: string[] = [];
    const syncedFindingIds: string[] = [];
    const syncedQrScanIds: string[] = [];
    const checkIdMap: Record<string, string> = {};

    const todayStr = getTodayMakassar();
    const patrolDate = new Date(todayStr);

    // 1. Resolve target session without spawning ghost sessions
    let activeSession = null;
    if (body.sessionId && !String(body.sessionId).startsWith('offline-') && body.sessionId !== 'session-active') {
      activeSession = await prisma.patrolSession.findUnique({
        where: { id: body.sessionId },
        include: {
          sessionFloors: {
            include: { floor: { include: { qrCode: true } } },
          },
        },
      });
      if (activeSession && auth.role === 'security' && activeSession.userId !== auth.id && !activeSession.notes?.includes('[BERGABUNG:')) {
        activeSession = null;
      }
    }

    if (!activeSession) {
      activeSession = await prisma.patrolSession.findFirst({
        where: {
          userId: auth.id,
          status: 'in_progress',
        },
        include: {
          sessionFloors: {
            include: { floor: { include: { qrCode: true } } },
          },
        },
        orderBy: { startedAt: 'desc' },
      });
    }

    // Check if trailing sync belongs to a session that just finished (< 45 mins ago)
    if (!activeSession) {
      const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000);
      const recentFinished = await prisma.patrolSession.findFirst({
        where: {
          userId: auth.id,
          patrolDate,
          completedAt: { gte: fortyFiveMinsAgo },
        },
        include: {
          sessionFloors: {
            include: { floor: { include: { qrCode: true } } },
          },
        },
        orderBy: { completedAt: 'desc' },
      });

      if (recentFinished) {
        const allTimestamps = [
          ...checks.map(c => c.checkedAt ? new Date(c.checkedAt).getTime() : 0),
          ...qrScans.map(q => q.scannedAt ? new Date(q.scannedAt).getTime() : 0),
          ...findings.map(f => f.createdAt ? new Date(f.createdAt).getTime() : 0),
        ].filter(t => t > 0);
        const latestItemMs = allTimestamps.length > 0 ? Math.max(...allTimestamps) : Date.now();
        const compMs = recentFinished.completedAt ? recentFinished.completedAt.getTime() : Date.now();

        // If items were captured before or within 5 minutes of session completion, merge into that session!
        if (latestItemMs <= compMs + 5 * 60 * 1000) {
          activeSession = recentFinished;
        }
      }
    }

    // Only create a new session if there are real patrol items (checks/QRs/findings) from a new offline round
    if (!activeSession && (checks.length > 0 || qrScans.length > 0 || findings.length > 0)) {
      const itemTimes = [
        ...checks.map(c => c.checkedAt ? new Date(c.checkedAt).getTime() : 0),
        ...qrScans.map(q => q.scannedAt ? new Date(q.scannedAt).getTime() : 0),
      ].filter(t => t > 0);
      const sessionStart = itemTimes.length > 0 ? new Date(Math.min(...itemTimes)) : new Date();

      const allSchedules = await prisma.patrolSchedule.findMany({
        where: { isActive: true },
        orderBy: { patrolNumber: 'asc' },
      });
      const slotInfo = resolvePatrolSlotFromTime(sessionStart, allSchedules);
      const activeShifts = await prisma.shift.findMany({ where: { isActive: true } });
      const resolvedShift = resolveShiftForSchedule(slotInfo.schedule, activeShifts, sessionStart);
      const shiftId = (resolvedShift && 'id' in resolvedShift && resolvedShift.id) ? resolvedShift.id : (activeShifts[0]?.id || '');

      const allFloors = await prisma.floor.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });

      activeSession = await prisma.patrolSession.create({
        data: {
          userId: auth.id,
          scheduleId: slotInfo.schedule?.id || null,
          shiftId,
          patrolDate,
          patrolNumber: slotInfo.patrolNumber,
          status: 'in_progress',
          startedAt: sessionStart,
          sessionFloors: {
            create: allFloors.map(f => ({
              floorId: f.id,
              floorNameSnapshot: f.name,
              floorCodeSnapshot: f.code,
            })),
          },
        },
        include: {
          sessionFloors: {
            include: { floor: { include: { qrCode: true } } },
          },
        },
      });
    }

    if (!activeSession) {
      return NextResponse.json({
        success: true,
        session: null,
        syncedCheckIds: [],
        syncedFindingIds: [],
        syncedQrScanIds: [],
        totalSynced: 0,
      });
    }

    const baseDir = process.env.APP_DIR || (process as any)['cwd']();
    const publicUploadDir = path.join(/*turbopackIgnore: true*/ baseDir, 'public', 'uploads', 'patrol');
    await fs.mkdir(publicUploadDir, { recursive: true }).catch(() => {});

    const allDbRooms = await prisma.room.findMany({
      include: { floor: true },
    });
    const roomsByCode = new Map(allDbRooms.map(r => [r.code.toUpperCase(), r]));
    const roomsById = new Map(allDbRooms.map(r => [r.id, r]));

    // 2. Process room checks in batch
    for (const c of checks) {
      try {
        let dbRoom = c.roomId ? roomsById.get(c.roomId) : undefined;
        if (!dbRoom && c.roomCode) {
          dbRoom = roomsByCode.get(String(c.roomCode).trim().toUpperCase());
        }
        if (!dbRoom && c.roomId) {
          const cleanCode = String(c.roomId).replace(/^room-/, '').toUpperCase();
          dbRoom = roomsByCode.get(cleanCode);
        }
        if (!dbRoom && c.roomId) {
          const mock = mockRooms.find(r => r.id === c.roomId || r.code.toLowerCase() === String(c.roomId).toLowerCase());
          if (mock) {
            dbRoom = roomsByCode.get(mock.code.toUpperCase());
          }
        }

        // Never assign an unmatched room to allDbRooms[0]; skip invalid room safely
        if (!dbRoom) {
          syncedCheckIds.push(c.id);
          continue;
        }

        const roomFloorCode = dbRoom.code ? dbRoom.code.split('-')[0].toUpperCase() : '';
        let targetSf = activeSession.sessionFloors.find(sf =>
          sf.id === c.sessionFloorId ||
          sf.floorId === dbRoom!.floorId ||
          sf.floor.code.toUpperCase() === dbRoom!.floor.code.toUpperCase() ||
          (roomFloorCode && sf.floor.code.toUpperCase() === roomFloorCode) ||
          (roomFloorCode && sf.floorCodeSnapshot.toUpperCase() === roomFloorCode)
        );

        if (!targetSf) continue;

        let checkRecord = await prisma.patrolCheck.findFirst({
          where: {
            sessionFloorId: targetSf.id,
            roomId: dbRoom.id,
          },
        });

        const checkedTimestamp = c.checkedAt ? new Date(c.checkedAt) : new Date();

        let resolvedAc = c.acStatus;
        if (!resolvedAc && c.checklistValues && typeof c.checklistValues === 'object') {
          const v = c.checklistValues['AC'] || c.checklistValues['ac'];
          if (v === 'on' || v === 'off' || v === 'not_available') resolvedAc = v;
        }
        if (!resolvedAc) resolvedAc = 'not_available';

        let resolvedLight = c.lightStatus;
        if (!resolvedLight && c.checklistValues && typeof c.checklistValues === 'object') {
          const v = c.checklistValues['Lampu'] || c.checklistValues['lampu'];
          if (v === 'on' || v === 'off') resolvedLight = v;
        }
        if (!resolvedLight) resolvedLight = 'off';

        if (checkRecord) {
          checkRecord = await prisma.patrolCheck.update({
            where: { id: checkRecord.id },
            data: {
              acStatus: resolvedAc,
              lightStatus: resolvedLight,
              checklistValues: c.checklistValues ? c.checklistValues : undefined,
              condition: c.condition || 'normal',
              remarks: c.remarks,
              checkedAt: checkedTimestamp,
            },
          });
        } else {
          checkRecord = await prisma.patrolCheck.create({
            data: {
              sessionFloorId: targetSf.id,
              roomId: dbRoom.id,
              userId: auth.id,
              roomNameSnapshot: dbRoom.name,
              roomCodeSnapshot: dbRoom.code,
              floorNameSnapshot: dbRoom.floor.name,
              roomOrderSnapshot: dbRoom.patrolOrder,
              acStatus: resolvedAc,
              lightStatus: resolvedLight,
              checklistValues: c.checklistValues ? c.checklistValues : undefined,
              condition: c.condition || 'normal',
              remarks: c.remarks,
              checkedAt: checkedTimestamp,
            },
          });
        }

        checkIdMap[c.id] = checkRecord.id;

        if (c.photoBase64 && typeof c.photoBase64 === 'string' && c.photoBase64.length > 100) {
          try {
            const base64Data = c.photoBase64.replace(/^data:image\/\w+;base64,/, '');
            const buffer = Buffer.from(base64Data, 'base64');
            const fileName = `patrol-${checkRecord.id}-${Date.now()}.jpg`;

            const filePath = path.join(/*turbopackIgnore: true*/ publicUploadDir, fileName);
            await fs.writeFile(filePath, buffer);

            const existingPhoto = await prisma.patrolPhoto.findFirst({
              where: { checkId: checkRecord.id },
            });

            if (!existingPhoto) {
              await prisma.patrolPhoto.create({
                data: {
                  checkId: checkRecord.id,
                  userId: auth.id,
                  filePath: `/uploads/patrol/${fileName}`,
                  originalFilename: fileName,
                  fileSize: buffer.length,
                  mimeType: 'image/jpeg',
                  isPrimary: true,
                  hasWatermark: true,
                  takenAt: checkedTimestamp,
                },
              });
            }
          } catch (photoErr) {
            console.warn('Batch photo save notice:', photoErr);
          }
        }

        syncedCheckIds.push(c.id);
      } catch (checkErr) {
        console.error('Batch sync check error for item:', c.id, checkErr);
      }
    }

    // 3. Process findings (safe against dummy checkId / P2003 foreign key violation)
    for (const f of findings) {
      try {
        let resolvedDbRoom = f.roomId ? (roomsById.get(f.roomId) || roomsByCode.get(String(f.roomId).replace(/^room-/, '').toUpperCase())) : undefined;
        if (!resolvedDbRoom && f.roomNameSnapshot) {
          resolvedDbRoom = allDbRooms.find(r => r.name.toLowerCase() === String(f.roomNameSnapshot).toLowerCase());
        }

        const candidateCheckId = f.checkId ? (checkIdMap[f.checkId] || f.checkId) : undefined;
        let dbCheck = null;
        if (candidateCheckId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateCheckId)) {
          dbCheck = await prisma.patrolCheck.findUnique({
            where: { id: candidateCheckId },
            include: { sessionFloor: true },
          });
        }
        if (!dbCheck && resolvedDbRoom) {
          dbCheck = await prisma.patrolCheck.findFirst({
            where: {
              roomId: resolvedDbRoom.id,
              sessionFloor: { sessionId: activeSession.id },
            },
            include: { sessionFloor: true },
            orderBy: { createdAt: 'desc' },
          });
        }

        // Deduplicate finding if same session + room + description already synced
        const existingFinding = await prisma.finding.findFirst({
          where: {
            sessionId: activeSession.id,
            userId: auth.id,
            description: f.description || '-',
            ...(resolvedDbRoom ? { roomId: resolvedDbRoom.id } : {}),
          },
        });

        if (!existingFinding) {
          const todayNumberStr = todayStr.replace(/-/g, '');
          const count = await prisma.finding.count({ where: { findingNumber: { startsWith: `FND-${todayNumberStr}` } } });
          const findingNumber = `FND-${todayNumberStr}-${String(count + 1 + syncedFindingIds.length).padStart(3, '0')}`;

          const resolvedFloorId = resolvedDbRoom?.floorId || dbCheck?.sessionFloor?.floorId || undefined;
          const resolvedFloorSnapshot = f.floorNameSnapshot || resolvedDbRoom?.floor?.name || dbCheck?.floorNameSnapshot || 'Umum';
          const resolvedRoomSnapshot = f.roomNameSnapshot || resolvedDbRoom?.name || dbCheck?.roomNameSnapshot || 'Umum';

          await prisma.finding.create({
            data: {
              findingNumber,
              checkId: dbCheck?.id || null,
              sessionId: activeSession.id,
              floorId: resolvedFloorId || null,
              roomId: resolvedDbRoom?.id || dbCheck?.roomId || null,
              userId: auth.id,
              floorNameSnapshot: resolvedFloorSnapshot,
              roomNameSnapshot: resolvedRoomSnapshot,
              category: (f.category as any) || 'lainnya',
              description: f.description || '-',
              status: 'new',
              createdAt: f.createdAt ? new Date(f.createdAt) : new Date(),
            },
          });
        }

        syncedFindingIds.push(f.id);
      } catch (findErr) {
        console.error('Batch sync finding error for item:', f.id, findErr);
      }
    }

    // 4. Process QR scans
    const scanModeSetting = await prisma.systemSetting.findUnique({ where: { key: 'qr_scan_mode' } });
    const qrScanMode = scanModeSetting?.value || 'per_floor';

    for (const q of qrScans) {
      try {
        let rawToken = String(q.qrToken || '').trim();
        try {
          const parsed = JSON.parse(rawToken);
          if (parsed.token) rawToken = String(parsed.token).trim();
        } catch {}

        const targetSf = activeSession.sessionFloors.find(sf =>
          sf.id === q.sessionFloorId ||
          sf.floor.code.toUpperCase() === String(q.floorCode || '').toUpperCase() ||
          sf.floorCodeSnapshot?.toUpperCase() === String(q.floorCode || '').toUpperCase()
        );

        const anyOfficial = validateAnyOfficialFloorQr(rawToken);
        const floorCode = targetSf?.floor.code || q.floorCode || '';
        const isOfficial = isOfficialQrValidForFloor(floorCode, rawToken);
        const dbToken = targetSf?.floor.qrCode?.token;
        const isDbMatch = dbToken ? dbToken.toUpperCase() === rawToken.toUpperCase() : false;
        const isOfficialTargetMatch = anyOfficial ? anyOfficial.floorCode.toUpperCase() === floorCode.toUpperCase() : false;

        const isAccepted = qrScanMode === 'per_floor'
          ? (isOfficial || isDbMatch || isOfficialTargetMatch)
          : Boolean(anyOfficial || isOfficial || isDbMatch);

        if (isAccepted) {
          const tokenToSave = anyOfficial ? anyOfficial.token : (OFFICIAL_QR_MAP[floorCode.toUpperCase()] || dbToken || rawToken);
          const scanTimestamp = q.scannedAt ? new Date(q.scannedAt) : new Date();

          let sfToUpdate = targetSf;
          if (anyOfficial && (!sfToUpdate || sfToUpdate.floor.code.toUpperCase() !== anyOfficial.floorCode.toUpperCase())) {
            const matchedSf = activeSession.sessionFloors.find(sf =>
              sf.floor.code.toUpperCase() === anyOfficial.floorCode.toUpperCase() ||
              sf.floorCodeSnapshot?.toUpperCase() === anyOfficial.floorCode.toUpperCase()
            );
            if (matchedSf) sfToUpdate = matchedSf;
          }

          if (sfToUpdate) {
            await prisma.patrolSessionFloor.update({
              where: { id: sfToUpdate.id },
              data: {
                startedAt: sfToUpdate.startedAt || scanTimestamp,
                qrValidated: true,
                qrScannedAt: scanTimestamp,
                qrTokenUsed: tokenToSave,
              },
            });
          }

          syncedQrScanIds.push(q.id);
        }
      } catch (qrErr) {
        console.error('Batch sync QR error for item:', q.id, qrErr);
      }
    }

    // 5. Authoritative reconciliation of floor & session completion (QR start/middle/end + room checks)
    if (body.status === 'incomplete') {
      const updated = await prisma.patrolSession.update({
        where: { id: activeSession.id },
        data: {
          status: 'incomplete',
          notes: body.notes || body.reason || activeSession.notes,
          completedAt: body.completedAt ? new Date(body.completedAt) : new Date(),
        },
      });
      activeSession = { ...activeSession, ...updated };
      await prisma.activityLog.create({
        data: { userId: auth.id, action: 'early_finish_patrol', entityType: 'patrol_session', entityId: activeSession.id },
      }).catch(() => {});
    } else {
      const reconciled = await reconcileSessionAndFloorCompletion(activeSession.id, auth.id);
      if (reconciled?.sessionCompleted) {
        activeSession.status = 'completed';
        activeSession.completedAt = activeSession.completedAt || new Date();
      }
    }

    return NextResponse.json({
      success: true,
      session: {
        id: activeSession.id,
        patrolNumber: activeSession.patrolNumber,
        status: activeSession.status,
        startedAt: activeSession.startedAt,
        completedAt: activeSession.completedAt,
      },
      syncedCheckIds,
      syncedFindingIds,
      syncedQrScanIds,
      totalSynced: syncedCheckIds.length + syncedFindingIds.length + syncedQrScanIds.length,
    });
  } catch (err: any) {
    if (err?.code === 'ECONNRESET' || err?.name === 'AbortError' || String(err?.message || '').toLowerCase() === 'aborted' || request.signal?.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    console.error('Batch Sync Bundle Error:', err);
    return NextResponse.json({
      success: false,
      error: err?.message || 'Gagal memproses sinkronisasi batch',
    }, { status: 500 });
  }
}
