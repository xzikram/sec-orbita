import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getAuthUser } from '@/lib/auth';

const DEFAULT_SETTINGS: Record<string, string> = {
  hospital_name: 'RS Mata JEC ORBITA',
  patrol_interval: '3',
  late_tolerance: '15',
  require_photo: 'true',
  compression_quality: '80',
  watermark_timestamp: 'true',
  block_gallery: 'false',
  require_qr: 'true',
  qr_scan_mode: 'per_floor',
  gps_validation: 'false',
  notif_late: 'true',
  notif_finding: 'true',
};

// Keep legacy seed keys and modern UI keys 100% synchronized in both directions
function normalizeSettingsObject(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...DEFAULT_SETTINGS, ...raw };

  if (raw.require_photo !== undefined) out.photo_required = raw.require_photo;
  else if (raw.photo_required !== undefined) out.require_photo = raw.photo_required;

  if (raw.require_qr !== undefined) out.qr_required = raw.require_qr;
  else if (raw.qr_required !== undefined) out.require_qr = raw.qr_required;

  if (raw.block_gallery !== undefined) out.gallery_upload_blocked = raw.block_gallery;
  else if (raw.gallery_upload_blocked !== undefined) out.block_gallery = raw.gallery_upload_blocked;

  if (raw.compression_quality !== undefined) out.photo_quality = raw.compression_quality;
  else if (raw.photo_quality !== undefined) out.compression_quality = raw.photo_quality;

  if (raw.watermark_timestamp !== undefined) out.watermark_enabled = raw.watermark_timestamp;
  else if (raw.watermark_enabled !== undefined) out.watermark_timestamp = raw.watermark_enabled;

  if (raw.patrol_interval !== undefined) out.patrol_interval_hours = raw.patrol_interval;
  else if (raw.patrol_interval_hours !== undefined) out.patrol_interval = raw.patrol_interval_hours;

  if (raw.late_tolerance !== undefined) out.late_tolerance_minutes = raw.late_tolerance;
  else if (raw.late_tolerance_minutes !== undefined) out.late_tolerance = raw.late_tolerance_minutes;

  if (raw.notif_late !== undefined) out.notify_late = raw.notif_late;
  else if (raw.notify_late !== undefined) out.notif_late = raw.notify_late;

  if (raw.notif_finding !== undefined) out.notify_finding = raw.notif_finding;
  else if (raw.notify_finding !== undefined) out.notif_finding = raw.notify_finding;

  return out;
}

// GET /api/settings - List operational settings (excludes per-user route order blobs for lean payload)
export async function GET() {
  const auth = await getAuthUser();
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const settings = await prisma.systemSetting.findMany({
      where: {
        NOT: [
          { key: { startsWith: 'user_route_order_' } },
          { key: { startsWith: 'global_route_order_' } },
        ],
      },
    });
    const raw: Record<string, string> = {};
    settings.forEach(s => {
      raw[s.key] = s.value;
    });
    return NextResponse.json(normalizeSettingsObject(raw), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error: unknown) {
    console.error('Failed to load settings:', error);
    return NextResponse.json(DEFAULT_SETTINGS);
  }
}

// PUT /api/settings - Update settings (admin & supervisor/PJ)
export async function PUT(request: Request) {
  const auth = await getAuthUser();
  if (!auth || (auth.role !== 'admin' && auth.role !== 'supervisor')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const normalized = normalizeSettingsObject(body);

    const allowedKeys = Object.keys(normalized).filter(
      k => !k.startsWith('user_route_order_') && !k.startsWith('global_route_order_')
    );

    const updates = allowedKeys.map((key) =>
      prisma.systemSetting.upsert({
        where: { key },
        update: { value: String(normalized[key]) },
        create: { key, value: String(normalized[key]) },
      })
    );
    await Promise.all(updates);

    await prisma.activityLog.create({
      data: {
        userId: auth.id,
        action: 'update_system_settings',
        entityType: 'settings',
        entityId: 'global',
        metadata: body,
      },
    }).catch(() => {});

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Server error';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
