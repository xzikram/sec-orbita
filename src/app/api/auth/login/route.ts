import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { verifyPassword, generateToken, setAuthCookie } from '@/lib/auth';

// Shared-NAT Safe Rate Limiter:
// Tracks per (IP + employeeId) so one officer mistyping their password on Hospital Wi-Fi
// NEVER locks out all other officers sharing the same hospital router IP!
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const MAX_ACCOUNT_ATTEMPTS = 8;
const MAX_IP_FLOOD_ATTEMPTS = 50;
const WINDOW_MS = 15 * 60 * 1000; // 15 minutes

function checkRateLimit(key: string, limit: number): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, entry] of loginAttempts) {
    if (now > entry.resetAt) loginAttempts.delete(k);
  }
}, 30 * 60 * 1000);

export async function POST(request: NextRequest) {
  try {
    const rawIp = request.headers.get('x-real-ip') || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const body = await request.json();
    const { employeeId, password } = body;

    if (!employeeId || !password) {
      return NextResponse.json({ error: 'ID Karyawan dan password wajib diisi' }, { status: 400 });
    }

    const cleanEmployeeId = String(employeeId).trim().toUpperCase();
    const accountKey = `acct:${rawIp}:${cleanEmployeeId}`;
    const ipKey = `ip:${rawIp}`;

    if (!checkRateLimit(ipKey, MAX_IP_FLOOD_ATTEMPTS) || !checkRateLimit(accountKey, MAX_ACCOUNT_ATTEMPTS)) {
      return NextResponse.json(
        { error: 'Terlalu banyak percobaan gagal untuk akun ini. Coba lagi dalam 15 menit.' },
        { status: 429 }
      );
    }

    const user = await prisma.user.findUnique({
      where: { employeeId: cleanEmployeeId },
      include: { shift: true },
    });

    if (!user) {
      return NextResponse.json({ error: 'ID Karyawan atau password salah' }, { status: 401 });
    }

    if (!user.isActive) {
      return NextResponse.json({ error: 'Akun nonaktif. Hubungi admin.' }, { status: 403 });
    }

    const validPassword = await verifyPassword(password, user.password);
    if (!validPassword) {
      return NextResponse.json({ error: 'ID Karyawan atau password salah' }, { status: 401 });
    }

    // Clear failed attempts for this account on successful login
    loginAttempts.delete(accountKey);

    const authUser = {
      id: user.id,
      employeeId: user.employeeId,
      name: user.name,
      email: user.email,
      role: user.role as 'security' | 'supervisor' | 'admin',
      shiftId: user.shiftId,
    };

    const token = generateToken(authUser);
    const forwardedProto = request.headers.get('x-forwarded-proto');
    const isHttps = forwardedProto === 'https' || request.url.startsWith('https:');
    await setAuthCookie(token, isHttps);

    await prisma.activityLog.create({
      data: {
        userId: user.id,
        action: 'login',
        entityType: 'session',
        metadata: { ip: rawIp },
      },
    }).catch(() => {});

    const redirectMap = {
      security: '/security/dashboard',
      supervisor: '/supervisor/reports',
      admin: '/admin/dashboard',
    };

    return NextResponse.json({
      success: true,
      user: authUser,
      shift: user.shift,
      redirect: redirectMap[user.role],
    });
  } catch (error) {
    console.error('Login error:', error);
    return NextResponse.json({ error: 'Terjadi kesalahan server' }, { status: 500 });
  }
}
