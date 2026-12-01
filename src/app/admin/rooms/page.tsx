'use client';

import { useState, useEffect } from 'react';
import s from '../admin-crud.module.css';

interface FloorData {
  id: string;
  code: string;
  name: string;
  rooms: {
    id: string;
    code: string;
    name: string;
    patrolOrder: number;
    hasAc: boolean;
    hasLight: boolean;
    hasMusic?: boolean;
    photoGuide: string | null;
    checklistTemplateId?: string | null;
    checklistTemplate?: { id: string; name: string; items: string[]; isDefault?: boolean } | null;
    isActive: boolean;
  }[];
}

export default function RoomsPage() {
  const [floors, setFloors] = useState<FloorData[]>([]);
  const [templates, setTemplates] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [floorFilter, setFloorFilter] = useState('all');
  const [showInactive, setShowInactive] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [editingRoom, setEditingRoom] = useState<any | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Form State
  const [formData, setFormData] = useState({
    floorId: '',
    name: '',
    code: '',
    patrolOrder: 1,
    photoGuide: '',
    checklistTemplateId: '',
    hasAc: true,
    hasLight: true,
    hasMusic: false,
    isActive: true,
  });

  const fetchFloors = async () => {
    try {
      const [resFloors, resChecklists] = await Promise.all([
        fetch('/api/floors?includeInactiveRooms=true', { cache: 'no-store' }),
        fetch('/api/checklists', { cache: 'no-store' }).catch(() => null),
      ]);
      if (resFloors.ok) {
        const data = await resFloors.json();
        setFloors(data);
        if (data.length > 0 && !formData.floorId) {
          setFormData(prev => ({ ...prev, floorId: data[0].id }));
        }
      }
      if (resChecklists && resChecklists.ok) {
        const clData = await resChecklists.json();
        if (Array.isArray(clData)) setTemplates(clData);
      }
    } catch (err) {
      console.error('Failed to fetch floors for rooms:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchFloors();
  }, []);

  const handleOpenAddModal = () => {
    setError('');
    setEditingRoom(null);
    setFormData({
      floorId: floors[0]?.id || '',
      name: '',
      code: '',
      patrolOrder: (floorsRooms.length || 0) + 1,
      photoGuide: '',
      checklistTemplateId: '',
      hasAc: true,
      hasLight: true,
      hasMusic: false,
      isActive: true,
    });
    setShowModal(true);
  };

  const handleOpenEditModal = (r: any) => {
    setError('');
    setEditingRoom(r);
    setFormData({
      floorId: r.floorId,
      name: r.name,
      code: r.code,
      patrolOrder: r.patrolOrder,
      photoGuide: r.photoGuide || '',
      checklistTemplateId: r.checklistTemplateId || r.checklistTemplate?.id || '',
      hasAc: r.hasAc,
      hasLight: r.hasLight,
      hasMusic: Boolean(r.hasMusic),
      isActive: r.isActive,
    });
    setShowModal(true);
  };

  const handleSaveRoom = async () => {
    if (!formData.name.trim() || !formData.code.trim() || !formData.floorId) {
      setError('Lantai, nama ruangan, dan kode wajib diisi');
      return;
    }

    setSaving(true);
    setError('');
    try {
      const isEdit = Boolean(editingRoom);
      const url = '/api/rooms';
      const method = isEdit ? 'PUT' : 'POST';
      const body = isEdit ? { id: editingRoom.id, ...formData } : formData;

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Gagal menyimpan ruangan');
      }

      setShowModal(false);
      setEditingRoom(null);
      await fetchFloors();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Terjadi kesalahan sistem');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRoom = async (roomId: string, roomName: string) => {
    if (!window.confirm(`Yakin ingin menonaktifkan/menghapus ruangan "${roomName}"?`)) {
      return;
    }

    try {
      const res = await fetch(`/api/rooms?id=${roomId}`, { method: 'DELETE' });
      if (res.ok) {
        await fetchFloors();
      } else {
        const data = await res.json();
        alert(data.error || 'Gagal menghapus ruangan');
      }
    } catch (err) {
      console.error('Delete room error:', err);
      alert('Gagal menghapus ruangan');
    }
  };

  const floorsRooms = floors.flatMap(f => (f.rooms || []).map(r => ({
    id: r.id,
    code: r.code,
    name: r.name,
    floorId: f.id,
    floorName: f.name,
    floorCode: f.code,
    patrolOrder: r.patrolOrder,
    hasAc: r.hasAc,
    hasLight: r.hasLight,
    hasMusic: r.hasMusic,
    photoGuide: r.photoGuide,
    checklistTemplateId: r.checklistTemplateId,
    checklistTemplate: r.checklistTemplate,
    isActive: r.isActive,
  })));

  const uniqueFloors = [...new Set(floorsRooms.map(r => r.floorName))];
  const filtered = floorsRooms
    .filter(r => showInactive ? true : r.isActive !== false)
    .filter(r => floorFilter === 'all' || r.floorName === floorFilter)
    .filter(r => r.name.toLowerCase().includes(search.toLowerCase()) || r.code.toLowerCase().includes(search.toLowerCase()));

  return (
    <div>
      <div className={s.pageHeader}>
        <div>
          <h1 className={s.pageTitle}>Master Ruangan</h1>
          <p className={s.pageSub}>{loading ? 'Memuat...' : `${floorsRooms.length} ruangan terdaftar`}</p>
        </div>
        <button className="btn btn-primary" onClick={handleOpenAddModal}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <line x1="12" y1="5" x2="12" y2="19"/>
            <line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
          Tambah Ruangan
        </button>
      </div>

      {loading ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}>
          <div className="spinner" style={{
            width: '40px',
            height: '40px',
            border: '4px solid var(--color-neutral-200)',
            borderTop: '4px solid var(--color-primary-600)',
            borderRadius: '50%',
            animation: 'spin 1s linear infinite'
          }} />
          <style jsx global>{`
            @keyframes spin {
              0% { transform: rotate(0deg); }
              100% { transform: rotate(360deg); }
            }
          `}</style>
        </div>
      ) : (
        <div className={s.tableWrap}>
          <div className={s.tableHeader}>
            <span className={s.tableTitle}>Data Ruangan</span>
            <div className={s.tableActions}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--text-secondary)', cursor: 'pointer', marginRight: '8px' }}>
                <input
                  type="checkbox"
                  checked={showInactive}
                  onChange={e => setShowInactive(e.target.checked)}
                />
                Tampilkan Nonaktif
              </label>
              <select className={s.searchInput} style={{ width: 160 }} value={floorFilter} onChange={e => setFloorFilter(e.target.value)}>
                <option value="all">Semua Lantai</option>
                {uniqueFloors.map(f => <option key={f} value={f}>{f}</option>)}
              </select>
              <input className={s.searchInput} style={{ width: 180 }} placeholder="Cari ruangan..." value={search} onChange={e => setSearch(e.target.value)} />
            </div>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th className={s.th}>Kode</th>
                  <th className={s.th}>Nama Ruangan</th>
                  <th className={s.th}>Lantai</th>
                  <th className={s.th}>Urutan</th>
                  <th className={s.th}>Checklist</th>
                  <th className={s.th}>AC</th>
                  <th className={s.th}>Lampu</th>
                  <th className={s.th}>Music</th>
                  <th className={s.th}>Status</th>
                  <th className={s.th}>Aksi</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(r => (
                  <tr key={r.id} className={s.tr}>
                    <td className={s.td}><span className={s.tdCode}>{r.code}</span></td>
                    <td className={`${s.td} ${s.tdBold}`}>{r.name}</td>
                    <td className={s.td}><span className={s.tdMuted}>{r.floorName}</span></td>
                    <td className={s.td}>{r.patrolOrder}</td>
                    <td className={s.td}>
                      <span className="badge badge-info" style={{ fontSize: '11px' }}>
                        {r.checklistTemplate?.name || 'Default'}
                      </span>
                    </td>
                    <td className={s.td}>{r.hasAc ? <span className="badge badge-success">Ya</span> : <span className="badge badge-neutral">Tidak</span>}</td>
                    <td className={s.td}>{r.hasLight ? <span className="badge badge-success">Ya</span> : <span className="badge badge-neutral">Tidak</span>}</td>
                    <td className={s.td}>{r.hasMusic ? <span className="badge badge-success">Ya</span> : <span className="badge badge-neutral">Tidak</span>}</td>
                    <td className={s.td}>
                      <span className={`badge ${r.isActive ? 'badge-success' : 'badge-neutral'}`}>
                        {r.isActive ? 'Aktif' : 'Nonaktif'}
                      </span>
                    </td>
                    <td className={s.td}>
                      <div className={s.actionBtns}>
                        <button
                          className={s.actionBtn}
                          title="Edit Ruangan"
                          onClick={() => handleOpenEditModal(r)}
                          style={{
                            marginRight: '4px',
                            backgroundColor: 'var(--color-warning-50, #fffbeb)',
                            color: 'var(--color-warning-700, #b45309)',
                          }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                            <path d="M18.5 2.5a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4z" />
                          </svg>
                        </button>
                        <button
                          className={`${s.actionBtn} ${s.actionBtnDanger}`}
                          title="Hapus / Nonaktifkan"
                          onClick={() => handleDeleteRoom(r.id, r.name)}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <polyline points="3 6 5 6 21 6"/>
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                          </svg>
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && <tr><td colSpan={8} className={s.emptyRow}>Tidak ada data ruangan ditemukan</td></tr>}
              </tbody>
            </table>
          </div>
          <div className={s.tableFooter}><span>Menampilkan {filtered.length} dari {floorsRooms.length} ruangan</span></div>
        </div>
      )}

      {showModal && (
        <div className={s.modalOverlay} onClick={() => setShowModal(false)}>
          <div className={s.modal} onClick={e => e.stopPropagation()}>
            <div className={s.modalHeader}>
              <h3 className={s.modalTitle}>
                {editingRoom ? `Edit Ruangan: ${editingRoom.name}` : 'Tambah Ruangan'}
              </h3>
              <button className={s.modalClose} onClick={() => setShowModal(false)}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="18" y1="6" x2="6" y2="18"/>
                  <line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            </div>
            <div className={s.modalBody}>
              {error && (
                <div style={{ padding: '8px 12px', background: '#fee2e2', color: '#b91c1c', borderRadius: '8px', marginBottom: '14px', fontSize: '13px' }}>
                  {error}
                </div>
              )}

              <div className={s.formGroup}>
                <label className={s.formLabel}>Lantai Target *</label>
                <select
                  className={s.formSelect}
                  value={formData.floorId}
                  onChange={e => setFormData({ ...formData, floorId: e.target.value })}
                >
                  {floors.map(f => (
                    <option key={f.id} value={f.id}>{f.name} ({f.code})</option>
                  ))}
                </select>
              </div>

              <div className={s.formRow}>
                <div className={s.formGroup}>
                  <label className={s.formLabel}>Nama Ruangan *</label>
                  <input
                    className={s.formInput}
                    placeholder="Contoh: Poli Mata 1"
                    value={formData.name}
                    onChange={e => setFormData({ ...formData, name: e.target.value })}
                  />
                </div>
                <div className={s.formGroup}>
                  <label className={s.formLabel}>Kode Ruangan *</label>
                  <input
                    className={s.formInput}
                    placeholder="Contoh: L1-05"
                    value={formData.code}
                    onChange={e => setFormData({ ...formData, code: e.target.value })}
                  />
                </div>
              </div>

              <div className={s.formGroup}>
                <label className={s.formLabel}>Template Checklist Pemeriksaan</label>
                <select
                  className={s.formSelect}
                  value={formData.checklistTemplateId}
                  onChange={e => setFormData({ ...formData, checklistTemplateId: e.target.value })}
                >
                  <option value="">Checklist Default (Mengikuti Master Default)</option>
                  {templates.map(t => (
                    <option key={t.id} value={t.id}>
                      {t.name} {t.isDefault ? '(Default)' : ''}
                    </option>
                  ))}
                </select>
                <span style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '4px', display: 'block' }}>
                  Petugas security akan memeriksa item sesuai template yang dipilih (misal: AC, Lampu, Music, dll).
                </span>
              </div>

              <div className={s.formRow}>
                <div className={s.formGroup}>
                  <label className={s.formLabel}>Urutan Patroli</label>
                  <input
                    className={s.formInput}
                    type="number"
                    min="1"
                    value={formData.patrolOrder}
                    onChange={e => setFormData({ ...formData, patrolOrder: parseInt(e.target.value) || 1 })}
                  />
                </div>
                <div className={s.formGroup}>
                  <label className={s.formLabel}>Panduan Foto (Opsional)</label>
                  <input
                    className={s.formInput}
                    placeholder="Contoh: Foto pintu dan saklar"
                    value={formData.photoGuide}
                    onChange={e => setFormData({ ...formData, photoGuide: e.target.value })}
                  />
                </div>
              </div>

              <div className={s.formRow} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px' }}>
                <div className={s.formGroup}>
                  <label
                    className={s.formToggle}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setFormData({ ...formData, hasAc: !formData.hasAc })}
                  >
                    <div className={`${s.toggleSwitch} ${formData.hasAc ? s.toggleSwitchOn : ''}`} />
                    <span className={s.formLabel} style={{ margin: 0 }}>Ada AC</span>
                  </label>
                </div>
                <div className={s.formGroup}>
                  <label
                    className={s.formToggle}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setFormData({ ...formData, hasLight: !formData.hasLight })}
                  >
                    <div className={`${s.toggleSwitch} ${formData.hasLight ? s.toggleSwitchOn : ''}`} />
                    <span className={s.formLabel} style={{ margin: 0 }}>Ada Lampu</span>
                  </label>
                </div>
                <div className={s.formGroup}>
                  <label
                    className={s.formToggle}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setFormData({ ...formData, hasMusic: !formData.hasMusic })}
                  >
                    <div className={`${s.toggleSwitch} ${formData.hasMusic ? s.toggleSwitchOn : ''}`} />
                    <span className={s.formLabel} style={{ margin: 0 }}>Ada Music</span>
                  </label>
                </div>
              </div>

              {editingRoom && (
                <div className={s.formGroup} style={{ marginTop: '0.75rem', paddingTop: '0.75rem', borderTop: '1px solid var(--border-light)' }}>
                  <label
                    className={s.formToggle}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setFormData({ ...formData, isActive: !formData.isActive })}
                  >
                    <div className={`${s.toggleSwitch} ${formData.isActive ? s.toggleSwitchOn : ''}`} />
                    <span className={s.formLabel} style={{ margin: 0 }}>
                      Status Ruangan: <strong>{formData.isActive ? 'Aktif' : 'Nonaktif'}</strong>
                    </span>
                  </label>
                </div>
              )}
            </div>
            <div className={s.modalFooter}>
              <button className="btn btn-ghost" onClick={() => setShowModal(false)} disabled={saving}>Batal</button>
              <button className="btn btn-primary" onClick={handleSaveRoom} disabled={saving}>
                {saving ? 'Menyimpan...' : (editingRoom ? 'Simpan Perubahan' : 'Simpan Ruangan')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
