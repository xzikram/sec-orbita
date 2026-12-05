import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import {
  resolveShiftForSchedule,
  resolvePatrolSlotFromTime,
  getTodayMakassar,
} from '@/lib/shifts';
import { reconcileSessionAndFloorCompletion } from '@/lib/patrol-completion';

async function reconcileAndAutoCloseStaleSessions(todayDate: Date) {
  const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000);
  const staleSessions = await prisma.patrolSession.findMany({
    where: {
      status: 'in_progress',
      OR: [
        { patrolDate: { lt: todayDate }, startedAt: { lt: twelveHoursAgo } },
        { startedAt: { lt: twelveHoursAgo } },
      ],
    },
    select: { id: true, notes: true },
  });

  for (const stale of staleSessions) {
    // Reconcile first: if all active rooms & QRs were actually completed (e.g. QR scanned first, rooms checked later),
    // promote cleanly to 'completed' instead of penalizing officer with 'incomplete'!
    const reconciled = await reconcileSessionAndFloorCompletion(stale.id);
    if (reconciled?.sessionCompleted) {
      continue;
    }

    const autoNote = '[OTOMATIS DITUTUP SISTEM: Sesi patroli melewati batas waktu operasional (12 jam) tanpa diselesaikan secara penuh]';
    const mergedNotes = stale.notes?.includes('[OTOMATIS DITUTUP SISTEM')
      ? stale.notes
      : [stale.notes, autoNote].filter(Boolean).join('\n');

    await prisma.patrolSession.update({
      where: { id: stale.id },
      data: {
        status: 'incomplete',
        notes: mergedNotes,
        completedAt: new Date(),
      },
    });
  }
}

// GET /api/patrol/sessions - Get patrol sessions
export async function GET(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  const userId = searchParams.get('userId');
  const summaryOnly = searchParams.get('summary') === 'true';

  const todayMakassarStr = getTodayMakassar();
  const todayDate = new Date(todayMakassarStr);

  // Auto-reconcile & close dangling sessions (> 12 hours)
  try {
    await reconcileAndAutoCloseStaleSessions(todayDate);
  } catch (autoCloseErr) {
    console.error('Auto-close past sessions error:', autoCloseErr);
  }

  const where: Record<string, any> = {};
  const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000);

  if (id) {
    where.id = id;
  } else {
    const date = searchParams.get('date');
    if (date) {
      where.patrolDate = new Date(date);
    } else {
      where.OR = [
        { patrolDate: todayDate },
        { status: 'in_progress', startedAt: { gte: twelveHoursAgo } },
      ];
    }
  }

  const personal = searchParams.get('personal');
  if (auth.role === 'security' && !summaryOnly && !id) {
    // Non-summary detailed history queries for security officers are strictly scoped to their own sessions
    where.userId = auth.id;
  } else if (userId) {
    // Security guards querying summary peer feed or admin/supervisor filtering by userId
    where.userId = auth.role === 'security' && personal === 'true' ? auth.id : userId;
  } else if (personal === 'true' && auth.role === 'security') {
    where.userId = auth.id;
  }

  const sessions = await prisma.patrolSession.findMany({
    where,
    include: {
      user: { select: { id: true, name: true, employeeId: true } },
      schedule: true,
      shift: { select: { id: true, name: true, code: true } },
      sessionFloors: {
        include: {
          floor: true,
          patrolChecks: summaryOnly
            ? {
                select: {
                  id: true,
                  roomId: true,
                  roomCodeSnapshot: true,
                  roomNameSnapshot: true,
                  condition: true,
                  checkedAt: true,
                },
              }
            : {
                include: {
                  user: { select: { id: true, name: true, employeeId: true } },
                  findings: true,
                  photos: true,
                },
              },
        },
        orderBy: {
          floor: {
            sortOrder: 'asc',
          },
        },
      },
    },
    orderBy: [
      { patrolDate: 'asc' },
      { startedAt: 'asc' },
    ],
  });

  if (auth.role === 'security' && id && sessions.length > 0 && !summaryOnly) {
    const allowed = sessions.filter(
      s =>
        s.userId === auth.id ||
        Boolean(s.notes?.includes('[BERGABUNG:') && (s.notes.includes(auth.employeeId) || s.notes.includes(auth.name)))
    );
    if (allowed.length === 0) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    return NextResponse.json(allowed);
  }

  return NextResponse.json(sessions);
}

// POST /api/patrol/sessions - Start a new patrol session
export async function POST(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'security' && auth.role !== 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const { scheduleId, notes, forceNew, resumeSessionId } = body;

    const todayMakassarStr = getTodayMakassar();
    const patrolDate = new Date(todayMakassarStr);

    // 1. Auto-reconcile & close dangling sessions (> 12 hours)
    try {
      await reconcileAndAutoCloseStaleSessions(patrolDate);
    } catch (autoCloseErr) {
      console.error('Auto-close error before POST:', autoCloseErr);
    }

    // 2. Resume a specific incomplete session if requested
    if (resumeSessionId) {
      const targetIncomplete = await prisma.patrolSession.findUnique({
        where: { id: resumeSessionId },
        include: {
          user: { select: { id: true, name: true, employeeId: true } },
          schedule: true,
          sessionFloors: {
            include: {
              floor: true,
              patrolChecks: { include: { findings: true } },
            },
            orderBy: { floor: { sortOrder: 'asc' } },
          },
        },
      });

      if (targetIncomplete && targetIncomplete.status === 'incomplete' && (auth.role === 'admin' || targetIncomplete.userId === auth.id)) {
        const timeMakassar = new Date().toLocaleTimeString('id-ID', {
          timeZone: 'Asia/Makassar',
          hour: '2-digit',
          minute: '2-digit',
        });
        const resumeNote = `[DILANJUTKAN KEMBALI: ${timeMakassar} WITA]`;
        const updatedNotes = [targetIncomplete.notes, resumeNote].filter(Boolean).join('\n');

        const resumedSession = await prisma.patrolSession.update({
          where: { id: targetIncomplete.id },
          data: {
            status: 'in_progress',
            completedAt: null,
            notes: updatedNotes,
          },
          include: {
            user: { select: { id: true, name: true, employeeId: true } },
            schedule: true,
            sessionFloors: {
              include: {
                floor: true,
                patrolChecks: { include: { findings: true } },
              },
              orderBy: { floor: { sortOrder: 'asc' } },
            },
          },
        });

        // Reconcile immediately in case all rooms & QRs were already satisfied before auto-close
        await reconcileSessionAndFloorCompletion(resumedSession.id, auth.id);

        await prisma.activityLog.create({
          data: {
            userId: auth.id,
            action: 'resume_patrol',
            entityType: 'patrol_session',
            entityId: resumedSession.id,
            metadata: {
              reason: 'Melanjutkan sesi patroli yang sebelumnya belum selesai (incomplete)',
              patrolNumber: resumedSession.patrolNumber,
            },
          },
        });

        const freshResumed = await prisma.patrolSession.findUnique({
          where: { id: resumedSession.id },
          include: {
            user: { select: { id: true, name: true, employeeId: true } },
            schedule: true,
            sessionFloors: {
              include: {
                floor: true,
                patrolChecks: { include: { findings: true } },
              },
              orderBy: { floor: { sortOrder: 'asc' } },
            },
          },
        });

        return NextResponse.json(freshResumed || resumedSession, { status: 200 });
      }
    }

    // 3. If forceNew is requested: reconcile first, then close any remaining active in_progress session for this officer
    if (forceNew) {
      const activeToClose = await prisma.patrolSession.findFirst({
        where: {
          userId: auth.id,
          status: 'in_progress',
        },
        orderBy: { startedAt: 'desc' },
      });

      if (activeToClose) {
        const reconciled = await reconcileSessionAndFloorCompletion(activeToClose.id, auth.id);
        if (!reconciled?.sessionCompleted) {
          const timeMakassar = new Date().toLocaleTimeString('id-ID', {
            timeZone: 'Asia/Makassar',
            hour: '2-digit',
            minute: '2-digit',
          });
          const closeNote = `[DITUTUP UNTUK MEMULAI RONDA BARU: ${timeMakassar} WITA]`;
          const updatedNotes = [activeToClose.notes, closeNote].filter(Boolean).join('\n');

          await prisma.patrolSession.update({
            where: { id: activeToClose.id },
            data: {
              status: 'incomplete',
              completedAt: new Date(),
              notes: updatedNotes,
            },
          });

          await prisma.activityLog.create({
            data: {
              userId: auth.id,
              action: 'override_close_patrol',
              entityType: 'patrol_session',
              entityId: activeToClose.id,
              metadata: {
                reason: 'Menutup sesi lama untuk membuka putaran ronda baru',
                previousPatrolNumber: activeToClose.patrolNumber,
              },
            },
          });
        }
      }
    } else {
      // Check if user already has an active session in progress (within 12h)
      const myActiveSession = await prisma.patrolSession.findFirst({
        where: {
          userId: auth.id,
          status: 'in_progress',
        },
        include: {
          user: { select: { id: true, name: true, employeeId: true } },
          schedule: true,
          sessionFloors: {
            include: {
              floor: true,
              patrolChecks: { include: { findings: true } },
            },
            orderBy: { floor: { sortOrder: 'asc' } },
          },
        },
        orderBy: { startedAt: 'desc' },
      });

      if (myActiveSession) {
        const reconciled = await reconcileSessionAndFloorCompletion(myActiveSession.id, auth.id);
        if (!reconciled?.sessionCompleted) {
          return NextResponse.json(myActiveSession, { status: 200 });
        }
      }
    }

    // 4. Permanent Rule: Flexible Patrol Numbering mapped by 3-hour window starting 00:00 WITA (1..8)
    // Officers can patrol at ANY hour without restriction; Dashboard maps actual start time to Patroli #1..#8.
    const now = new Date();
    const allSchedules = await prisma.patrolSchedule.findMany({
      where: { isActive: true },
      orderBy: { patrolNumber: 'asc' },
    });

    const slotInfo = resolvePatrolSlotFromTime(now, allSchedules);
    const assignedPatrolNumber = slotInfo.patrolNumber;
    const matchingSchedule = slotInfo.schedule || allSchedules.find(s => s.patrolNumber === assignedPatrolNumber) || null;
    const resolvedScheduleId = scheduleId || matchingSchedule?.id || null;

    // 5. Resolve shift dynamically from actual start time (07:00-19:00 Shift Pagi, 19:00-07:00 Shift Malam)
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

    // 6. Get all active floors and create session floors
    const floors = await prisma.floor.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });

    const session = await prisma.patrolSession.create({
      data: {
        userId: auth.id,
        scheduleId: resolvedScheduleId,
        shiftId: sessionShiftId,
        patrolDate,
        patrolNumber: assignedPatrolNumber,
        status: 'in_progress',
        startedAt: now,
        notes: notes || null,
        sessionFloors: {
          create: floors.map(f => ({
            floorId: f.id,
            floorNameSnapshot: f.name,
            floorCodeSnapshot: f.code,
          })),
        },
      },
      include: {
        user: { select: { id: true, name: true, employeeId: true } },
        schedule: true,
        sessionFloors: {
          include: {
            floor: true,
            patrolChecks: true,
          },
          orderBy: { floor: { sortOrder: 'asc' } },
        },
      },
    });

    await prisma.activityLog.create({
      data: {
        userId: auth.id,
        action: 'start_patrol',
        entityType: 'patrol_session',
        entityId: session.id,
        metadata: {
          patrolNumber: assignedPatrolNumber,
          startedAt: now.toISOString(),
        },
      },
    });

    return NextResponse.json(session, { status: 201 });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}

// DELETE /api/patrol/sessions - Delete a patrol session with clean cascading & physical file cleanup (Admin only)
export async function DELETE(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || auth.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden. Hanya admin yang berhak menghapus sesi patroli.' }, { status: 403 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'ID sesi patroli wajib disertakan' }, { status: 400 });
    }

    const session = await prisma.patrolSession.findUnique({
      where: { id },
      include: {
        user: { select: { name: true } },
        schedule: { select: { name: true } },
      },
    });

    if (!session) {
      return NextResponse.json({ error: 'Sesi patroli tidak ditemukan' }, { status: 404 });
    }

    let photoPathsToDelete: string[] = [];

    await prisma.$transaction(async (tx) => {
      const sessionFloors = await tx.patrolSessionFloor.findMany({
        where: { sessionId: id },
        select: { id: true },
      });
      const sfIds = sessionFloors.map(sf => sf.id);

      const checks = await tx.patrolCheck.findMany({
        where: { sessionFloorId: { in: sfIds } },
        select: { id: true },
      });
      const checkIds = checks.map(c => c.id);

      const findings = await tx.finding.findMany({
        where: {
          OR: [
            { sessionId: id },
            { checkId: { in: checkIds } },
          ],
        },
        select: { id: true },
      });
      const findingIds = findings.map(f => f.id);

      if (findingIds.length > 0) {
        await tx.findingUpdate.deleteMany({
          where: { findingId: { in: findingIds } },
        });
        await tx.finding.deleteMany({
          where: { id: { in: findingIds } },
        });
      }

      if (checkIds.length > 0) {
        const photos = await tx.patrolPhoto.findMany({
          where: { checkId: { in: checkIds } },
          select: { filePath: true },
        });
        photoPathsToDelete = photos.map(p => p.filePath).filter(Boolean);

        await tx.patrolPhoto.deleteMany({
          where: { checkId: { in: checkIds } },
        });
        await tx.patrolCheck.deleteMany({
          where: { id: { in: checkIds } },
        });
      }

      if (sfIds.length > 0) {
        await tx.patrolSessionFloor.deleteMany({
          where: { id: { in: sfIds } },
        });
      }

      await tx.patrolSession.delete({
        where: { id },
      });

      await tx.activityLog.create({
        data: {
          userId: auth.id,
          action: 'delete_patrol_session',
          entityType: 'patrol_session',
          entityId: id,
          metadata: {
            deletedBy: auth.name,
            officer: session.user?.name,
            patrolNumber: session.patrolNumber,
          },
        },
      });
    });

    // Clean up physical photo files asynchronously (non-blocking)
    if (photoPathsToDelete.length > 0) {
      try {
        const fs = await import('fs/promises');
        const path = await import('path');
        const baseDir = process.env.APP_DIR || (process as any)['cwd']();
        for (const rel of photoPathsToDelete) {
          const fileName = path.basename(rel);
          if (!fileName || fileName === '.' || fileName === '..') continue;
          await fs.unlink(path.join(/*turbopackIgnore: true*/ baseDir, 'public', 'uploads', 'patrol', fileName)).catch(() => {});
          await fs.unlink(path.join(/*turbopackIgnore: true*/ baseDir, 'uploads', 'patrol', fileName)).catch(() => {});
        }
      } catch {}
    }

    return NextResponse.json({ success: true, message: 'Sesi patroli berhasil dihapus' });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Gagal menghapus sesi patroli';
    console.error('Delete patrol session error:', error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
