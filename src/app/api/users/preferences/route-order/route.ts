import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';

// GET /api/users/preferences/route-order
// Returns ONLY this officer's personal patrol route order (with global fallback only for uncustomized floors).
export async function GET() {
  const auth = await getAuthUser();
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const key = `user_route_order_${auth.id}`;
    const setting = await prisma.systemSetting.findUnique({ where: { key } });
    const preferences: Record<string, string[]> = setting?.value ? JSON.parse(setting.value) : {};

    // Fallback to global route order ONLY for floors that this officer has NOT customized personally
    const globalSettings = await prisma.systemSetting.findMany({
      where: { key: { startsWith: 'global_route_order_' } },
    });
    for (const gs of globalSettings) {
      const fCode = gs.key.replace('global_route_order_', '').toUpperCase();
      if (!preferences[fCode] && gs.value) {
        try {
          preferences[fCode] = JSON.parse(gs.value);
        } catch {}
      }
    }

    return NextResponse.json(
      { success: true, preferences },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error: any) {
    console.error('Fetch route order error:', error);
    return NextResponse.json({ error: error?.message || 'Server error' }, { status: 500 });
  }
}

// POST /api/users/preferences/route-order
// Permanent Rule: Keep each security officer's patrol route order 100% PERSONAL to their own account/HP!
// NEVER overwrite Room.patrolOrder globally or alter other officers' saved route orders!
export async function POST(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const body = await request.json();
    const { floorCode, roomCodes, reset } = body;

    if (!floorCode) {
      return NextResponse.json({ error: 'Floor code wajib disertakan' }, { status: 400 });
    }

    const cleanFloorCode = String(floorCode).toUpperCase().trim();
    const key = `user_route_order_${auth.id}`;

    const existing = await prisma.systemSetting.findUnique({ where: { key } });
    const preferences: Record<string, string[]> = existing?.value ? JSON.parse(existing.value) : {};

    if (reset) {
      delete preferences[cleanFloorCode];
    } else {
      if (!Array.isArray(roomCodes)) {
        return NextResponse.json({ error: 'Room codes harus berupa array' }, { status: 400 });
      }
      const cleanCodes = roomCodes.map((c: string) => String(c).trim().toUpperCase());
      preferences[cleanFloorCode] = cleanCodes;
    }

    const jsonVal = JSON.stringify(preferences);

    await prisma.systemSetting.upsert({
      where: { key },
      create: {
        key,
        value: jsonVal,
        description: `Preferensi urutan patroli ruangan personal untuk ${auth.name} (${auth.employeeId})`,
      },
      update: {
        value: jsonVal,
      },
    });

    return NextResponse.json({ success: true, preferences });
  } catch (error: any) {
    console.error('Save route order error:', error);
    return NextResponse.json({ error: error?.message || 'Server error' }, { status: 500 });
  }
}
