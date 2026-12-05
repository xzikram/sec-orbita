import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';
import { getMakassarDayBoundsUtc } from '@/lib/shifts';

export async function GET(request: NextRequest) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'supervisor' && auth.role !== 'admin')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const { dateStr, patrolDateUtc } = getMakassarDayBoundsUtc();
    const [yNum, mNum, dNum] = dateStr.split('-').map(Number);

    const dayLocalMidnight = new Date(`${dateStr}T00:00:00+08:00`);
    const dayOfWeek = new Date(Date.UTC(yNum, mNum - 1, dNum)).getUTCDay();
    const weekStartDate = new Date(Date.UTC(yNum, mNum - 1, dNum - dayOfWeek));
    const startOfWeekStr = weekStartDate.toISOString().split('T')[0];
    const startOfWeek = new Date(startOfWeekStr);

    const startOfMonthStr = `${yNum}-${String(mNum).padStart(2, '0')}-01`;
    const startOfMonth = new Date(startOfMonthStr);

    const thirtyDaysAgo = new Date(dayLocalMidnight.getTime() - 30 * 24 * 60 * 60 * 1000);

    // 1. Total Patrols (Today, Week, Month) vs dynamic active schedules target
    const [patrolsToday, patrolsWeek, patrolsMonth, activeScheduleCount] = await Promise.all([
      prisma.patrolSession.count({ where: { patrolDate: { gte: patrolDateUtc } } }),
      prisma.patrolSession.count({ where: { patrolDate: { gte: startOfWeek } } }),
      prisma.patrolSession.count({ where: { patrolDate: { gte: startOfMonth } } }),
      prisma.patrolSchedule.count({ where: { isActive: true } }),
    ]);

    const dailyTarget = activeScheduleCount > 0 ? activeScheduleCount : 8;
    const daysInMonth = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate();
    const targetToday = dailyTarget;
    const targetWeek = dailyTarget * 7;
    const targetMonth = dailyTarget * daysInMonth;

    // 2. Compliance Rate per Security Officer
    const securityUsers = await prisma.user.findMany({
      where: { role: 'security' },
      select: {
        id: true,
        name: true,
        employeeId: true,
        patrolSessions: {
          select: {
            status: true
          }
        }
      }
    });

    const compliancePerSecurity = securityUsers.map(user => {
      const total = user.patrolSessions.length;
      const completed = user.patrolSessions.filter(s => s.status === 'completed').length;
      const rate = total > 0 ? Math.round((completed / total) * 100) : 100;
      return {
        name: user.name,
        employeeId: user.employeeId,
        total,
        completed,
        rate
      };
    }).sort((a, b) => b.rate - a.rate);

    // 3. Top 5 Rooms with Most Findings
    const findings = await prisma.finding.findMany({
      select: {
        roomId: true,
        roomNameSnapshot: true,
        floorNameSnapshot: true
      }
    });

    const roomCountMap: Record<string, { count: number; name: string; floor: string }> = {};
    findings.forEach(f => {
      if (!f.roomId) return;
      if (!roomCountMap[f.roomId]) {
        roomCountMap[f.roomId] = { count: 0, name: f.roomNameSnapshot, floor: f.floorNameSnapshot };
      }
      roomCountMap[f.roomId].count++;
    });

    const topRooms = Object.values(roomCountMap)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    // 4. Average Resolution Time
    const resolvedFindings = await prisma.finding.findMany({
      where: {
        status: 'resolved'
      },
      select: {
        createdAt: true,
        updatedAt: true
      }
    });

    let avgResolutionTimeHours = 0;
    if (resolvedFindings.length > 0) {
      const totalTimeMs = resolvedFindings.reduce((sum, f) => {
        return sum + (f.updatedAt.getTime() - f.createdAt.getTime());
      }, 0);
      avgResolutionTimeHours = Math.round((totalTimeMs / (1000 * 60 * 60 * resolvedFindings.length)) * 10) / 10;
    }

    // 5. Findings Trend (Last 30 Days)
    const findings30Days = await prisma.finding.findMany({
      where: {
        createdAt: { gte: thirtyDaysAgo }
      },
      select: {
        createdAt: true
      }
    });

    const trendMap: Record<string, number> = {};
    // Pre-populate last 30 days in WITA
    for (let i = 29; i >= 0; i--) {
      const d = new Date(dayLocalMidnight.getTime() - i * 24 * 60 * 60 * 1000);
      const dateStrLabel = d.toLocaleDateString('id-ID', { timeZone: 'Asia/Makassar', day: 'numeric', month: 'short' });
      trendMap[dateStrLabel] = 0;
    }

    findings30Days.forEach(f => {
      const dateStrLabel = f.createdAt.toLocaleDateString('id-ID', { timeZone: 'Asia/Makassar', day: 'numeric', month: 'short' });
      if (dateStrLabel in trendMap) {
        trendMap[dateStrLabel]++;
      }
    });

    const trend = Object.entries(trendMap).map(([date, count]) => ({
      date,
      count
    }));

    // 6. Findings Summary stats
    const openFindings = await prisma.finding.count({ where: { status: { in: ['new', 'in_progress'] } } });

    return NextResponse.json({
      patrols: {
        today: { actual: patrolsToday, target: targetToday },
        week: { actual: patrolsWeek, target: targetWeek },
        month: { actual: patrolsMonth, target: targetMonth }
      },
      compliance: compliancePerSecurity,
      topRooms,
      avgResolutionTimeHours,
      openFindings,
      trend
    });
  } catch (error) {
    console.error('Failed to load executive stats:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
