import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { reconcileSessionAndFloorCompletion } from '@/lib/patrol-completion';

// POST /api/patrol/sessions/complete - Finalize and mark a patrol session as completed
export async function POST(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'security' && auth.role !== 'admin' && auth.role !== 'supervisor')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { sessionId } = body;

    if (!sessionId) {
      return NextResponse.json({ error: 'Session ID wajib disertakan' }, { status: 400 });
    }

    let session = null;
    if (sessionId && !String(sessionId).startsWith('offline-') && sessionId !== 'session-active') {
      session = await prisma.patrolSession.findUnique({
        where: { id: sessionId },
        include: { sessionFloors: true },
      });
    }

    if (!session) {
      session = await prisma.patrolSession.findFirst({
        where: {
          userId: auth.id,
          status: 'in_progress',
        },
        include: { sessionFloors: true },
        orderBy: { startedAt: 'desc' },
      });
    }

    if (!session) {
      return NextResponse.json({
        success: true,
        message: 'Sesi patroli offline berhasil ditandai selesai',
      });
    }

    // Security ownership guard (prevent cross-officer IDOR)
    const isCollaborative = Boolean(
      session.notes?.includes('[BERGABUNG:') &&
      (session.notes.includes(auth.employeeId) || session.notes.includes(auth.name))
    );
    if (auth.role === 'security' && session.userId !== auth.id && !isCollaborative) {
      return NextResponse.json({ error: 'Anda tidak berhak menyelesaikan sesi patroli milik petugas lain' }, { status: 403 });
    }

    // Verify completion via authoritative reconciliation engine first
    const reconciled = await reconcileSessionAndFloorCompletion(session.id, auth.id);

    if (auth.role === 'security' && reconciled && !reconciled.sessionCompleted) {
      const incompleteFloors = Object.entries(reconciled.floorStatuses)
        .filter(([, fs]) => fs.status !== 'completed')
        .map(([code, fs]) => `${code} (${fs.checkedRooms}/${fs.totalRooms} ruang${fs.qrValidated ? '' : ', belum scan QR'})`);

      return NextResponse.json({
        error: `Patroli belum lengkap di lantai: ${incompleteFloors.join(', ')}`,
        incompleteFloors,
        completedFloorsCount: reconciled.completedFloorsCount,
        totalActiveFloors: reconciled.totalActiveFloors,
      }, { status: 400 });
    }

    // Admin/Supervisor manual override or already reconciled complete
    const now = new Date();
    if (!reconciled?.sessionCompleted) {
      await prisma.patrolSessionFloor.updateMany({
        where: { sessionId: session.id, status: { not: 'completed' } },
        data: { status: 'completed', completedAt: now },
      });
      await prisma.patrolSession.update({
        where: { id: session.id },
        data: { status: 'completed', completedAt: now },
      });
    }

    const updatedSession = await prisma.patrolSession.findUnique({
      where: { id: session.id },
      include: {
        sessionFloors: {
          include: {
            floor: true,
            patrolChecks: true,
          },
        },
      },
    });

    return NextResponse.json({
      success: true,
      message: 'Patroli berhasil diselesaikan secara penuh (completed)',
      session: updatedSession,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
