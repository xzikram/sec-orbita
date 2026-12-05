'use client';

import { useState, useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import SyncStatus from '@/components/SyncStatus';
import ConnectionStatus from '@/components/ConnectionStatus';
import { getRealtimeShift, ShiftInfo } from '@/lib/shifts';
import { reportClientError, flushQueuedSystemErrors } from '@/lib/error-reporter';
import { fetchAndCacheSettings } from '@/lib/settings-client';
import { ensureFreshPatrolCatalog } from '@/lib/offline-cache';
import { syncOfflineData } from '@/lib/sync';
import { getOfflineCount } from '@/lib/db';
import { patrolTorch, isActivePatrolRoute } from '@/lib/patrol-torch';
import styles from './security.module.css';

interface LayoutUser {
  id: string;
  employeeId: string;
  name: string;
  role: string;
  shift?: { name: string; startTime: string; endTime: string } | null;
  activeShift?: ShiftInfo | null;
}

interface NavItem {
  path: string;
  label: string;
  icon: React.ReactNode;
  isExternal?: boolean;
}

const navItems: NavItem[] = [
  {
    path: '/security/dashboard',
    label: 'Beranda',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        <polyline points="9 22 9 12 15 12 15 22" />
      </svg>
    ),
  },
  {
    path: '/security/findings',
    label: 'Temuan',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
    ),
  },
  {
    path: '/security/patrol',
    label: 'Patroli',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      </svg>
    ),
  },
  {
    path: '/ht/',
    label: 'HT Digital',
    isExternal: true,
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9" />
        <path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5" />
        <circle cx="12" cy="12" r="2" />
        <path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5" />
        <path d="M19.1 4.9C23 8.8 23 15.1 19.1 19" />
      </svg>
    ),
  },
  {
    path: '/security/history',
    label: 'Riwayat',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="10" />
        <polyline points="12 6 12 12 16 14" />
      </svg>
    ),
  },
  {
    path: '/security/profile',
    label: 'Profil',
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
    ),
  },
];

export default function SecurityLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [currentUser, setCurrentUser] = useState<LayoutUser | null>(null);
  const [, setLiveShift] = useState<ShiftInfo>(() => getRealtimeShift());
  const [darkMode, setDarkMode] = useState(false);
  const [torchWanted, setTorchWanted] = useState(false);
  const [torchActive, setTorchActive] = useState(false);
  const torchKeeperVideoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    patrolTorch.attachKeeperVideo(torchKeeperVideoRef.current);
    const unsub = patrolTorch.subscribe((snap) => {
      setTorchWanted(snap.torchWanted);
      setTorchActive(snap.torchActive);
    });
    return () => {
      unsub();
    };
  }, []);

  useEffect(() => {
    patrolTorch.syncRouteAndVisibility(pathname);
    const onVisOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        patrolTorch.pauseForBackground();
      } else {
        patrolTorch.syncRouteAndVisibility(pathname);
      }
    };
    const handlePageHide = () => {
      patrolTorch.pauseForBackground();
    };
    document.addEventListener('visibilitychange', onVisOrFocus);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', onVisOrFocus);
    window.addEventListener('focus', onVisOrFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisOrFocus);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', onVisOrFocus);
      window.removeEventListener('focus', onVisOrFocus);
    };
  }, [pathname]);

  useEffect(() => {
    const savedTheme = localStorage.getItem('theme');
    if (savedTheme === 'dark') {
      setDarkMode(true);
      document.documentElement.setAttribute('data-theme', 'dark');
    } else if (!savedTheme) {
      const initialShift = getRealtimeShift();
      if (initialShift.code === 'MALAM' || initialShift.name.toLowerCase().includes('malam')) {
        setDarkMode(true);
        document.documentElement.setAttribute('data-theme', 'dark');
      }
    }

    const updateShiftTimer = () => {
      setLiveShift(getRealtimeShift());
    };
    updateShiftTimer();
    const shiftInterval = setInterval(updateShiftTimer, 10000);

    const checkOfflineAndCatalog = async () => {
      try {
        const counts = await getOfflineCount();
        const total = counts.checks + counts.findings + (counts.qrScans || 0);
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          if (total > 0) {
            syncOfflineData().catch(() => {});
          }
          // Live-sync master rooms, floors, checklists, and settings from Dashboard
          ensureFreshPatrolCatalog().catch(() => {});
        }
      } catch { /* ignore */ }
    };

    const handleOnline = async () => {
      try {
        flushQueuedSystemErrors().catch(() => {});
        fetchAndCacheSettings().catch(() => {});
        ensureFreshPatrolCatalog(true).catch(() => {});
        await syncOfflineData();
      } catch (err) {
        console.warn('Auto-sync on Wi-Fi reconnect:', err);
      }
    };

    window.addEventListener('online', handleOnline);

    flushQueuedSystemErrors().catch(() => {});
    fetchAndCacheSettings().catch(() => {});
    ensureFreshPatrolCatalog().catch(() => {});
    checkOfflineAndCatalog();

    const offlineInterval = setInterval(checkOfflineAndCatalog, 25000);

    const handleSyncComplete = () => {
      checkOfflineAndCatalog();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        fetchAndCacheSettings().catch(() => {});
        ensureFreshPatrolCatalog().catch(() => {});
        checkOfflineAndCatalog();
      }
    };

    window.addEventListener('offline-sync-complete', handleSyncComplete);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const cachedUser = localStorage.getItem('cached-user');
    if (cachedUser) {
      try {
        const parsed = JSON.parse(cachedUser);
        setCurrentUser(parsed);
      } catch {}
    }

    fetch('/api/auth/me')
      .then(res => {
        if (res.status === 401 && !localStorage.getItem('cached-user')) {
          window.location.replace('/login');
          return null;
        }
        return res.ok ? res.json() : null;
      })
      .then(data => {
        if (data?.user) {
          setCurrentUser(data.user);
          if (data.user.activeShift) {
            setLiveShift(data.user.activeShift);
          }
          try {
            localStorage.setItem('cached-user', JSON.stringify(data.user));
          } catch {}
        }
      })
      .catch(() => {});

    const handleGlobalError = (event: ErrorEvent) => {
      try {
        const errorMsg = event.message || 'Window Error';
        const lowerMsg = errorMsg.toLowerCase();
        if (
          lowerMsg.includes('aborted') ||
          lowerMsg.includes('onabort') ||
          lowerMsg.includes('renderedcameraimpl') ||
          lowerMsg.includes('play() request was interrupted') ||
          lowerMsg.includes('aborterror') ||
          lowerMsg.includes('the operation was aborted') ||
          lowerMsg.includes('resizeobserver') ||
          lowerMsg.includes('serviceworker') ||
          lowerMsg.includes('/sw.js') ||
          ((lowerMsg.includes('failed to fetch') || lowerMsg.includes('networkerror')) && !navigator.onLine)
        ) {
          return;
        }
        reportClientError({
          message: errorMsg,
          stack: event.error?.stack || `${event.filename}:${event.lineno}:${event.colno}`,
          url: window.location.href,
        });
      } catch {}
    };

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      try {
        const reason = event.reason;
        const msg = typeof reason === 'string' ? reason : reason?.message || 'Unhandled Promise Rejection';
        const reasonName = reason?.name || '';
        const lowerMsg = msg.toLowerCase();
        if (
          reasonName === 'AbortError' ||
          lowerMsg.includes('aborted') ||
          lowerMsg.includes('onabort') ||
          lowerMsg.includes('renderedcameraimpl') ||
          lowerMsg.includes('play() request was interrupted') ||
          lowerMsg.includes('aborterror') ||
          lowerMsg.includes('the operation was aborted') ||
          lowerMsg.includes('signal is aborted') ||
          lowerMsg.includes('user aborted') ||
          lowerMsg.includes('serviceworker') ||
          lowerMsg.includes('/sw.js') ||
          ((lowerMsg.includes('failed to fetch') || lowerMsg.includes('networkerror')) && !navigator.onLine)
        ) {
          return;
        }
        reportClientError({
          message: msg,
          stack: reason?.stack || null,
          url: window.location.href,
        });
      } catch {}
    };

    window.addEventListener('error', handleGlobalError);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline-sync-complete', handleSyncComplete);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('error', handleGlobalError);
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
      clearInterval(offlineInterval);
      clearInterval(shiftInterval);
    };
  }, []);

  const user = currentUser;

  const isNavActive = (path: string) => {
    if (path === '/security/dashboard') return pathname === '/security/dashboard';
    return pathname.startsWith(path);
  };

  const toggleDarkMode = () => {
    const next = !darkMode;
    setDarkMode(next);
    if (next) {
      document.documentElement.setAttribute('data-theme', 'dark');
      localStorage.setItem('theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
      localStorage.setItem('theme', 'light');
    }
  };

  return (
    <div className="mobile-shell">
      <header className="app-header">
        <div className={styles.headerTop}>
          <div className={styles.headerBrand}>
            <div className={styles.headerLogo}>
              <img
                src="/logo-jec.png"
                alt="Logo JEC ORBITA"
                style={{ height: '24px', width: 'auto', objectFit: 'contain' }}
                onError={(e) => {
                  e.currentTarget.style.display = 'none';
                  const parent = e.currentTarget.parentElement;
                  if (parent && !parent.querySelector('.logo-text-fallback')) {
                    const span = document.createElement('span');
                    span.className = 'logo-text-fallback';
                    span.textContent = 'JEC ORBITA';
                    span.style.fontWeight = '800';
                    span.style.fontSize = '12px';
                    span.style.color = '#38bdf8';
                    span.style.letterSpacing = '0.5px';
                    parent.appendChild(span);
                  }
                }}
              />
            </div>
            <div className={styles.headerOfficerBadge} title={user?.name || ''}>
              <span className={styles.headerOfficerIcon}>👤</span>
              <span className={styles.headerOfficerName}>{user?.name || 'Security'}</span>
            </div>
          </div>
          <div className={styles.headerRight}>
            <ConnectionStatus />
            <button
              onClick={toggleDarkMode}
              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px', fontSize: '16px', lineHeight: 1 }}
              title={darkMode ? 'Mode Terang' : 'Mode Gelap'}
            >
              {darkMode ? '☀️' : '🌙'}
            </button>
          </div>
        </div>
      </header>

      <div className="page-container" style={{ paddingTop: '0px', paddingBottom: '0px' }}>
        <SyncStatus />
        {children}
      </div>

      {/* Persistent hidden rear-camera keeper video so LED blitz stays solid ON across rooms & checklists */}
      <video
        ref={torchKeeperVideoRef}
        playsInline
        muted
        autoPlay
        aria-hidden="true"
        style={{
          position: 'fixed',
          width: '2px',
          height: '2px',
          bottom: 0,
          right: 0,
          opacity: 0.001,
          pointerEvents: 'none',
          zIndex: -1,
        }}
      />

      {/* Persistent 1-Tap Blitz Off / Status Pill during active patrol */}
      {isActivePatrolRoute(pathname) && torchWanted && (
        <button
          type="button"
          onClick={() => patrolTorch.setTorchWanted(false)}
          title="Blitz Patroli sedang aktif terus-menerus. Ketuk untuk mematikan senter."
          id="btn-floating-torch-off"
          style={{
            position: 'fixed',
            right: '14px',
            bottom: '76px',
            zIndex: 85,
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '8px 12px',
            borderRadius: '999px',
            border: '1.5px solid #d97706',
            background: torchActive ? 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)' : '#92400e',
            color: '#ffffff',
            fontSize: '12px',
            fontWeight: 800,
            boxShadow: '0 6px 18px rgba(217, 119, 6, 0.42)',
            cursor: 'pointer',
          }}
        >
          <span>🔦</span>
          <span>{torchActive ? 'Blitz NYALA • Matikan' : 'Blitz Siap • Matikan'}</span>
        </button>
      )}

      <nav className="bottom-nav" id="bottom-nav">
        {navItems.map((item) =>
          item.isExternal ? (
            <a
              key={item.path}
              href={item.path}
              className={`bottom-nav-item ${isNavActive(item.path) ? 'active' : ''}`}
              id={`nav-${item.label.toLowerCase().replace(/\s+/g, '-')}`}
            >
              <span className="bottom-nav-icon">{item.icon}</span>
              <span>{item.label}</span>
            </a>
          ) : (
            <Link
              key={item.path}
              href={item.path}
              className={`bottom-nav-item ${isNavActive(item.path) ? 'active' : ''}`}
              id={`nav-${item.label.toLowerCase()}`}
              onClick={(e) => {
                if (typeof window !== 'undefined' && !navigator.onLine) {
                  e.preventDefault();
                  window.location.href = item.path;
                } else if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('sec-nav-refresh', { detail: { path: item.path } }));
                }
              }}
            >
              <span className="bottom-nav-icon">{item.icon}</span>
              <span>{item.label}</span>
            </Link>
          )
        )}
      </nav>
    </div>
  );
}
