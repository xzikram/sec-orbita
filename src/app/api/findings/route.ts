import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { rooms as mockRooms, floors as mockFloors } from '@/lib/dummy-data';
import { getMakassarDayBoundsUtc } from '@/lib/shifts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/findings - List findings (with pagination)
export async function GET(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  const status = searchParams.get('status');
  const page = Math.max(1, parseInt(searchParams.get('page') || '1'));
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '20')));
  const skip = (page - 1) * limit;

  const where: Record<string, unknown> = {};
  if (id) {
    where.id = id;
  } else if (status && status !== 'all') {
    where.status = status;
  }
  if (auth.role === 'security') where.userId = auth.id;

  const [findings, total] = await Promise.all([
    prisma.finding.findMany({
      where,
      include: {
        user: { select: { name: true, employeeId: true } },
        updates: { include: { user: { select: { name: true } } }, orderBy: { createdAt: 'desc' } },
        check: {
          include: {
            photos: {
              select: {
                filePath: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    prisma.finding.count({ where }),
  ]);

  return NextResponse.json({ data: findings, total, page, limit, totalPages: Math.ceil(total / limit) });
}

// POST /api/findings - Create a finding (resilient against offline/dummy checkId & sessionId)
export async function POST(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'security' && auth.role !== 'admin' && auth.role !== 'supervisor')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { dateStr, patrolDateUtc, startUtc } = getMakassarDayBoundsUtc();

    const todayCode = dateStr.replace(/-/g, '');
    const count = await prisma.finding.count({ where: { findingNumber: { startsWith: `FND-${todayCode}` } } });
    const findingNumber = `FND-${todayCode}-${String(count + 1).padStart(3, '0')}`;

    // 1. Resolve Room UUID safely
    let realRoomId: string | null = body.roomId ? String(body.roomId) : null;
    if (realRoomId && !UUID_REGEX.test(realRoomId)) {
      const cleanCode = realRoomId.replace(/^room-/, '').toUpperCase();
      const mockRoom = mockRooms.find(r => r.id === realRoomId || r.code.toUpperCase() === cleanCode);
      const dbRoom = await prisma.room.findUnique({
        where: { code: mockRoom ? mockRoom.code : cleanCode },
      });
      realRoomId = dbRoom ? dbRoom.id : null;
    } else if (realRoomId) {
      const exists = await prisma.room.findUnique({ where: { id: realRoomId }, select: { id: true } });
      if (!exists) realRoomId = null;
    }

    // 2. Resolve Floor UUID safely
    let realFloorId: string | null = body.floorId ? String(body.floorId) : null;
    if (realFloorId && !UUID_REGEX.test(realFloorId)) {
      const cleanFloorCode = realFloorId.replace(/^floor-/, '').replace(/^sf-/, '').toUpperCase();
      const mockFloor = mockFloors.find(f => f.id === realFloorId || f.code.toUpperCase() === cleanFloorCode);
      const dbFloor = await prisma.floor.findUnique({
        where: { code: mockFloor ? mockFloor.code : cleanFloorCode },
      });
      realFloorId = dbFloor ? dbFloor.id : null;
    } else if (realFloorId) {
      const exists = await prisma.floor.findUnique({ where: { id: realFloorId }, select: { id: true } });
      if (!exists) realFloorId = null;
    }

    if (!realFloorId && realRoomId) {
      const rm = await prisma.room.findUnique({ where: { id: realRoomId }, select: { floorId: true } });
      if (rm) realFloorId = rm.floorId;
    }

    // 3. Resolve Check UUID safely — NEVER pass a non-existent or dummy "check-..." ID to Prisma (fixes P2003 crash!)
    let realCheckId: string | null = null;
    const rawCheckId = body.checkId ? String(body.checkId) : '';
    if (rawCheckId && UUID_REGEX.test(rawCheckId)) {
      const existingCheck = await prisma.patrolCheck.findUnique({
        where: { id: rawCheckId },
        select: { id: true },
      });
      if (existingCheck) {
        realCheckId = existingCheck.id;
      }
    }

    if (!realCheckId && realRoomId) {
      const recentCheck = await prisma.patrolCheck.findFirst({
        where: {
          roomId: realRoomId,
          userId: auth.id,
          checkedAt: { gte: startUtc },
        },
        orderBy: { checkedAt: 'desc' },
        select: { id: true },
      });
      if (recentCheck) {
        realCheckId = recentCheck.id;
      }
    }

    // 4. Resolve Session UUID safely — NEVER pass an offline/dummy session ID
    let realSessionId: string | null = null;
    const rawSessionId = body.sessionId ? String(body.sessionId) : '';
    if (rawSessionId && UUID_REGEX.test(rawSessionId)) {
      const existingSess = await prisma.patrolSession.findUnique({
        where: { id: rawSessionId },
        select: { id: true },
      });
      if (existingSess) {
        realSessionId = existingSess.id;
      }
    }

    if (!realSessionId) {
      const recentSession = await prisma.patrolSession.findFirst({
        where: {
          userId: auth.id,
          OR: [
            { status: 'in_progress' },
            { patrolDate: patrolDateUtc },
          ],
        },
        orderBy: { startedAt: 'desc' },
        select: { id: true },
      });
      realSessionId = recentSession ? recentSession.id : null;
    }

    let floorSnapshot = body.floorNameSnapshot || '';
    if (!floorSnapshot && realFloorId) {
      const fl = await prisma.floor.findUnique({ where: { id: realFloorId } });
      if (fl) floorSnapshot = fl.name;
    }
    let roomSnapshot = body.roomNameSnapshot || '';
    if (!roomSnapshot && realRoomId) {
      const rm = await prisma.room.findUnique({ where: { id: realRoomId } });
      if (rm) roomSnapshot = rm.name;
    }

    const finding = await prisma.finding.create({
      data: {
        findingNumber,
        checkId: realCheckId,
        sessionId: realSessionId,
        userId: auth.id,
        floorId: realFloorId,
        roomId: realRoomId,
        floorNameSnapshot: floorSnapshot || 'Umum',
        roomNameSnapshot: roomSnapshot || 'Umum',
        category: body.category || 'lainnya',
        description: body.description || '-',
      },
    });

    await prisma.activityLog.create({
      data: { userId: auth.id, action: 'create_finding', entityType: 'finding', entityId: finding.id },
    }).catch(() => {});

    return NextResponse.json(finding, { status: 201 });
  } catch (error: any) {
    if (error?.code === 'ECONNRESET' || error?.name === 'AbortError' || String(error?.message || '').toLowerCase() === 'aborted' || request.signal?.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    console.error('Finding creation error:', error);
    const msg = error instanceof Error ? error.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
