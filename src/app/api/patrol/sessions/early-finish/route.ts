import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { reconcileSessionAndFloorCompletion } from '@/lib/patrol-completion';

// POST /api/patrol/sessions/early-finish - End an incomplete patrol gracefully with reason
export async function POST(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'security' && auth.role !== 'admin' && auth.role !== 'supervisor')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { sessionId, reason, notes } = body;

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
        message: 'Sesi patroli offline berhasil diselesaikan lebih awal',
      });
    }

    // Ownership check (prevent cross-officer IDOR)
    const isOwner = session.userId === auth.id;
    const isCollaborative = Boolean(
      session.notes?.includes('[BERGABUNG:') &&
      (session.notes.includes(auth.employeeId) || session.notes.includes(auth.name))
    );
    if (auth.role === 'security' && !isOwner && !isCollaborative) {
      return NextResponse.json({ error: 'Anda tidak berhak mengakhiri sesi patroli milik petugas lain' }, { status: 403 });
    }

    // Safeguard: if the patrol is actually 100% completed (like Sakaria's case where UI lagged),
    // promote it to 'completed' instead of penalizing the officer as 'incomplete'!
    const reconciled = await reconcileSessionAndFloorCompletion(session.id, auth.id);
    if (reconciled?.sessionCompleted) {
      const completedSess = await prisma.patrolSession.findUnique({
        where: { id: session.id },
        include: { sessionFloors: true },
      });
      return NextResponse.json({
        success: true,
        message: 'Seluruh ruangan & QR sudah lengkap — patroli otomatis ditandai Selesai (100%)!',
        session: completedSess,
      });
    }

    const actorNote = isOwner
      ? ''
      : `[DITUTUP OLEH: ${auth.name} (${auth.employeeId || auth.role})]`;

    const formattedNotes = [
      reason ? `[ALASAN BERAKHIR LEBIH AWAL: ${reason}]` : '[SELESAI SEBAGIAN]',
      actorNote,
      notes ? notes.trim() : '',
      session.notes || '',
    ].filter(Boolean).join('\n');

    const updatedSession = await prisma.patrolSession.update({
      where: { id: session.id },
      data: {
        status: 'incomplete',
        completedAt: new Date(),
        notes: formattedNotes,
      },
      include: { sessionFloors: true },
    });

    await prisma.activityLog.create({
      data: {
        userId: auth.id,
        action: 'early_finish_patrol',
        entityType: 'patrol_session',
        entityId: session.id,
        metadata: { reason, notes },
      },
    }).catch(() => {});

    return NextResponse.json({
      success: true,
      message: 'Patroli berhasil diakhiri lebih awal dengan status tidak lengkap (incomplete)',
      session: updatedSession,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
