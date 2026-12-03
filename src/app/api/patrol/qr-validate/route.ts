import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { getTodayMakassar } from '@/lib/shifts';
import { reconcileSessionAndFloorCompletion } from '@/lib/patrol-completion';

// POST /api/patrol/qr-validate - Validate QR scan for a floor (allowed at START, MIDDLE, or END of floor patrol)
export async function POST(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'security' && auth.role !== 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { sessionFloorId, qrToken, floorCode: requestedFloorCode } = body;

    if (!sessionFloorId || !qrToken) {
      return NextResponse.json({ error: 'Session floor ID dan QR token wajib' }, { status: 400 });
    }

    let sessionFloor = null;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionFloorId);
    if (isUuid) {
      const foundSf = await prisma.patrolSessionFloor.findUnique({
        where: { id: sessionFloorId },
        include: { floor: { include: { qrCode: true } }, session: true },
      });
      if (foundSf && (auth.role !== 'security' || foundSf.session.userId === auth.id || foundSf.session.notes?.includes('[BERGABUNG:'))) {
        sessionFloor = foundSf;
      }
    }

    if (!sessionFloor) {
      const cleanCode = String(requestedFloorCode || sessionFloorId)
        .replace(/^sf-/, '')
        .replace(/^floor-/, '')
        .toUpperCase();
      const normalizedCode = cleanCode === '1' ? 'L1' : cleanCode;

      const todayStr = getTodayMakassar();
      const patrolDate = new Date(todayStr);

      const activeSession = await prisma.patrolSession.findFirst({
        where: {
          userId: auth.id,
          patrolDate,
          status: 'in_progress',
        },
        include: {
          sessionFloors: {
            include: { floor: { include: { qrCode: true } } },
          },
        },
        orderBy: { startedAt: 'desc' },
      }) || await prisma.patrolSession.findFirst({
        where: {
          userId: auth.id,
          status: 'in_progress',
        },
        include: {
          sessionFloors: {
            include: { floor: { include: { qrCode: true } } },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (activeSession) {
        sessionFloor = activeSession.sessionFloors.find(
          sf =>
            sf.floor.code.toUpperCase() === normalizedCode ||
            sf.floorCodeSnapshot?.toUpperCase() === normalizedCode ||
            sf.floorId === sessionFloorId ||
            sf.id === sessionFloorId
        ) || null;
      }
    }

    if (!sessionFloor) {
      return NextResponse.json({ error: 'Session floor tidak ditemukan' }, { status: 404 });
    }

    let rawToken = String(qrToken).trim();
    try {
      const qrData = JSON.parse(qrToken);
      if (qrData.token) rawToken = String(qrData.token).trim();
    } catch {
      // Use raw token directly
    }

    const { validateAnyOfficialFloorQr, isOfficialQrValidForFloor, OFFICIAL_QR_MAP } = await import('@/lib/qr-constants');
    const floorCode = sessionFloor.floor.code;
    const dbToken = sessionFloor.floor.qrCode?.token;

    const isFloorMatch = isOfficialQrValidForFloor(floorCode, rawToken) || (dbToken ? dbToken.toUpperCase() === rawToken.toUpperCase() : false);
    const anyOfficialMatch = validateAnyOfficialFloorQr(rawToken);

    if (!isFloorMatch && !anyOfficialMatch) {
      return NextResponse.json({ error: 'QR code tidak valid sebagai stiker fisik resmi RS Mata JEC ORBITA', valid: false }, { status: 400 });
    }

    const verifiedFloorCode = anyOfficialMatch ? anyOfficialMatch.floorCode : floorCode;
    const verifiedFloorName = anyOfficialMatch ? anyOfficialMatch.floorName : sessionFloor.floor.name;
    const tokenToSave = anyOfficialMatch ? anyOfficialMatch.token : (OFFICIAL_QR_MAP[floorCode.toUpperCase()] || dbToken || rawToken);

    const scanModeSetting = await prisma.systemSetting.findUnique({ where: { key: 'qr_scan_mode' } });
    const qrScanMode = scanModeSetting?.value || 'per_floor';

    if (qrScanMode === 'per_floor' && verifiedFloorCode.toUpperCase() !== floorCode.toUpperCase()) {
      return NextResponse.json({
        error: `Mode verifikasi tiap lantai aktif. Stiker QR yang dipindai adalah milik ${verifiedFloorName} (${verifiedFloorCode}), bukan untuk ${sessionFloor.floor.name}. Silakan pindai stiker QR fisik yang terpasang di ${sessionFloor.floor.name}.`,
        valid: false,
        wrongFloor: true,
        scannedFloorCode: verifiedFloorCode,
        expectedFloorCode: floorCode,
      }, { status: 400 });
    }

    const now = new Date();

    // Permanent Rule: Security may scan barcode at START, MIDDLE, or END of floor inspection!
    // Save QR validation immediately without blocking on unchecked rooms.
    await prisma.patrolSessionFloor.update({
      where: { id: sessionFloor.id },
      data: {
        startedAt: sessionFloor.startedAt || now,
        qrValidated: true,
        qrScannedAt: now,
        qrTokenUsed: tokenToSave,
      },
    });

    // Reconcile floor & session status:
    // - If all active rooms on this floor are ALREADY checked -> floor becomes 'completed' (and session completes if 12/12).
    // - If rooms remain unchecked -> floor stays 'in_progress' with qrValidated=true until remaining rooms are checked!
    const reconciled = await reconcileSessionAndFloorCompletion(sessionFloor.sessionId, auth.id);
    const floorState = reconciled?.floorStatuses[floorCode.toUpperCase()];
    const floorCompleted = floorState?.status === 'completed';
    const checkedRooms = floorState?.checkedRooms ?? 0;
    const totalRooms = floorState?.totalRooms ?? 0;

    await prisma.activityLog.create({
      data: {
        userId: auth.id,
        action: 'scan_qr',
        entityType: 'patrol_session_floor',
        entityId: sessionFloor.id,
        metadata: {
          scannedFloorCode: verifiedFloorCode,
          scannedFloorName: verifiedFloorName,
          currentFloorCode: floorCode,
          checkedRooms,
          totalRooms,
          floorCompleted,
        },
      },
    }).catch(() => {});

    return NextResponse.json({
      valid: true,
      floorCompleted,
      sessionCompleted: reconciled?.sessionCompleted || false,
      checkedRooms,
      totalRooms,
      message: floorCompleted
        ? `QR ${verifiedFloorName} tervalidasi & lantai selesai!`
        : `QR ${verifiedFloorName} tervalidasi (${checkedRooms}/${totalRooms} ruangan diperiksa). Silakan lanjutkan pemeriksaan ruangan.`,
      verifiedFloorCode,
      verifiedFloorName,
    });
  } catch (error: any) {
    if (error?.code === 'ECONNRESET' || error?.name === 'AbortError' || String(error?.message || '').toLowerCase() === 'aborted' || request.signal?.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    const msg = error instanceof Error ? error.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
