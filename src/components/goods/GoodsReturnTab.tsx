import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CalendarCheck,
  Filter,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { useDebouncedValue } from '../../lib/cache';
import { exportReturnsToExcel } from '../../lib/excel';
import type { ExportOrientation } from '../../lib/media';
import type { StructuredExportSpec } from '../../lib/exportEngine';
import { extractShortStaffName } from '../../lib/permissions';
import { formatViDate, formatYmd } from '../../lib/scheduleMeta';
import {
  deleteReturnRecords,
  fetchAllPoliciesForCache,
  fetchAllReturnsForExport,
  fetchAuthorizedStaffOptions,
  fetchReturnFilterOptions,
  fetchReturnsPage,
  upsertReturnRecord,
  useScopedRealtime,
  type AuthorizedStaffOption,
} from '../../lib/supabaseOps';
import type {
  AuthenticatedUser,
  AuthorizedEmail,
  ReturnRecordItem,
  SupplierPolicyItem,
} from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';
import { ExportPreviewModal, type ExportPreviewMode } from '../ExportPreviewModal';
import { ExportToolbar } from '../ExportToolbar';
import { PaginationBar } from '../PaginationBar';

interface GoodsReturnTabProps {
  client: SupabaseClient | null;
  user: AuthenticatedUser;
  authorizedMembers?: AuthorizedEmail[];
  canDelete: boolean;
  canExport: boolean;
  canExportImage?: boolean;
  canExportPdf?: boolean;
  canExportExcel?: boolean;
  defaultPageSize: 20 | 50 | 100;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onLogActivity: (
    action: 'create' | 'update' | 'delete' | 'export',
    targetId: string,
    summary: string
  ) => void;
}

const DEFAULT_RETURN_METHODS = [
  'Thu hồi trực tiếp tại CH',
  'Đổi hàng date mới 1:1',
  'Trừ công nợ hóa đơn sau',
  'Gửi chuyển phát về NCC',
];

function formatViDdMmYyyy(ymd: string): string {
  return formatViDate(ymd);
}

export function GoodsReturnTab({
  client,
  user,
  authorizedMembers = [],
  canDelete,
  canExport,
  canExportImage = canExport,
  canExportPdf = canExport,
  canExportExcel = canExport,
  defaultPageSize,
  onNotify,
  onLogActivity,
}: GoodsReturnTabProps) {
  const todayStr = formatYmd(new Date());
  const defaultShortPt = useMemo(
    () => extractShortStaffName(user.displayName, user.email),
    [user.displayName, user.email]
  );

  const [rows, setRows] = useState<ReturnRecordItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<20 | 50 | 100>(defaultPageSize);
  const [loading, setLoading] = useState(true);

  const [staffOptions, setStaffOptions] = useState<AuthorizedStaffOption[]>([]);
  const [policyCache, setPolicyCache] = useState<SupplierPolicyItem[]>([]);
  const [tableFilterOptions, setTableFilterOptions] = useState<{
    suppliers: string[];
    methods: string[];
    ptCodes: string[];
  }>({ suppliers: [], methods: [], ptCodes: [] });

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editingRecord, setEditingRecord] = useState<ReturnRecordItem | null>(null);

  const [supplierFilter, setSupplierFilter] = useState('');
  const [itemFilter, setItemFilter] = useState('');
  const [methodFilter, setMethodFilter] = useState('');
  const [ptFilter, setPtFilter] = useState('');
  const [progressFilter, setProgressFilter] = useState<'ALL' | 'processing' | 'completed'>('processing');

  const dItem = useDebouncedValue(itemFilter, 380);

  const [exportOrientation, setExportOrientation] = useState<ExportOrientation>('landscape');
  const [exporting, setExporting] = useState(false);
  const [previewState, setPreviewState] = useState<{
    open: boolean;
    mode: ExportPreviewMode;
    spec: StructuredExportSpec | null;
  }>({ open: false, mode: 'image', spec: null });

  const [form, setForm] = useState({
    ptCode: defaultShortPt,
    supplierSystemName: '',
    productSummary: '',
    returnMethod: 'Thu hồi trực tiếp tại CH',
    reportedDate: todayStr,
  });

  // Modal requiring processed Date (Ngày/Tháng/Năm) when switching progress -> Đã xử lý
  const [completeTarget, setCompleteTarget] = useState<ReturnRecordItem | null>(null);
  const [completeDateInput, setCompleteDateInput] = useState(todayStr);

  const [deleteTarget, setDeleteTarget] = useState<ReturnRecordItem | null>(null);

  const loadAuxOptions = useCallback(async () => {
    if (!client) return;
    const [staff, pols, fOpts] = await Promise.all([
      fetchAuthorizedStaffOptions(client, authorizedMembers),
      fetchAllPoliciesForCache(client),
      fetchReturnFilterOptions(client),
    ]);
    setStaffOptions(staff);
    setPolicyCache(pols);
    setTableFilterOptions(fOpts);
  }, [client, authorizedMembers]);

  useEffect(() => {
    void loadAuxOptions();
  }, [loadAuxOptions]);

  const supplierSuggestions = useMemo(() => {
    const uniq = new Set<string>();
    for (const p of policyCache) {
      if (p.supplierSystemName) uniq.add(p.supplierSystemName);
    }
    return Array.from(uniq).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [policyCache]);

  const supplierFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of [...tableFilterOptions.suppliers, ...supplierSuggestions]) {
      const clean = s.trim();
      if (clean && !map.has(clean.toLowerCase())) {
        map.set(clean.toLowerCase(), clean);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [tableFilterOptions.suppliers, supplierSuggestions]);

  const methodFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of [...tableFilterOptions.methods, ...DEFAULT_RETURN_METHODS]) {
      const clean = m.trim();
      if (clean && !map.has(clean.toLowerCase())) {
        map.set(clean.toLowerCase(), clean);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [tableFilterOptions.methods]);

  const ptFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const pt of [
      ...tableFilterOptions.ptCodes,
      ...staffOptions.map((s) => s.shortName),
    ]) {
      const short = extractShortStaffName(pt);
      if (short && !map.has(short.toLowerCase())) {
        map.set(short.toLowerCase(), short);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [tableFilterOptions.ptCodes, staffOptions]);

  const loadRows = useCallback(async () => {
    if (!client) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const res = await fetchReturnsPage(client, {
      page,
      pageSize,
      supplierFilter,
      itemFilter: dItem,
      methodFilter,
      ptFilter,
      progressFilter,
    });
    if (res.error) onNotify('error', res.error);
    else {
      setRows(res.rows);
      setTotal(res.total);
      if (res.clampedPage && res.clampedPage !== page) {
        setPage(res.clampedPage);
      }
    }
    setLoading(false);
  }, [client, page, pageSize, supplierFilter, dItem, methodFilter, ptFilter, progressFilter, onNotify]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  useScopedRealtime(client, Boolean(client), ['return_records'], () => {
    void loadRows();
    void fetchReturnFilterOptions(client!).then(setTableFilterOptions);
  });

  const resetForm = () => {
    setEditingRecord(null);
    setForm({
      ptCode: defaultShortPt,
      supplierSystemName: '',
      productSummary: '',
      returnMethod: 'Thu hồi trực tiếp tại CH',
      reportedDate: todayStr,
    });
  };

  const startEditRecord = (item: ReturnRecordItem) => {
    setEditingRecord(item);
    setForm({
      ptCode: extractShortStaffName(item.ptCode) || defaultShortPt,
      supplierSystemName: item.supplierSystemName,
      productSummary: item.productSummary,
      returnMethod: item.returnMethod || 'Thu hồi trực tiếp tại CH',
      reportedDate: item.reportedDate || todayStr,
    });
    setFormOpen(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client) return;
    if (!form.supplierSystemName.trim() || !form.productSummary.trim()) {
      onNotify('error', 'Nhập Tên NCC HT và Hàng đổi trả.');
      return;
    }
    const shortPt = extractShortStaffName(form.ptCode) || defaultShortPt;
    const isEdit = Boolean(editingRecord);
    const noteText = `${isEdit ? 'Điều chỉnh' : 'Tạo mới'} yêu cầu đổi trả ${form.productSummary} (${form.supplierSystemName})`;
    const res = await upsertReturnRecord(client, {
      id: editingRecord?.id,
      ptCode: shortPt,
      supplierSystemName: form.supplierSystemName,
      productSummary: form.productSummary,
      returnMethod: form.returnMethod,
      progress: editingRecord?.progress || 'processing',
      reportedDate: form.reportedDate,
      completedDate: editingRecord?.completedDate || '',
      lastUpdateNote: noteText,
      updatedBy: user.email,
    });
    if (res.error) {
      onNotify('error', res.error);
      return;
    }
    onNotify(
      'success',
      isEdit ? 'Đã cập nhật thông tin phiếu đổi trả.' : 'Đã ghi nhận phiếu đổi trả hàng hóa.'
    );
    onLogActivity(isEdit ? 'update' : 'create', editingRecord?.id || form.supplierSystemName, noteText);
    resetForm();
    setFormOpen(false);
    void loadRows();
    void loadAuxOptions();
  };

  const commitProgressUpdate = async (
    item: ReturnRecordItem,
    nextProgress: 'processing' | 'completed',
    processedDate: string
  ) => {
    if (!client) return;
    const summaryText =
      nextProgress === 'completed'
        ? `Hoàn tất đổi trả "${item.productSummary}" ngày ${formatViDdMmYyyy(processedDate)}`
        : `Chuyển lại trạng thái Đang xử lý "${item.productSummary}"`;

    const res = await upsertReturnRecord(client, {
      ...item,
      progress: nextProgress,
      completedDate: nextProgress === 'completed' ? processedDate : '',
      lastUpdateNote: summaryText,
      updatedBy: user.email,
    });
    if (res.error) {
      onNotify('error', res.error);
      return;
    }
    onNotify('success', summaryText);
    onLogActivity('update', item.id, summaryText);
    void loadRows();
  };

  const handleProgressSelectChange = (
    item: ReturnRecordItem,
    nextValue: 'processing' | 'completed'
  ) => {
    if (nextValue === 'completed') {
      setCompleteTarget(item);
      setCompleteDateInput(item.completedDate || todayStr);
      return;
    }
    if (item.progress !== 'processing') {
      void commitProgressUpdate(item, 'processing', '');
    }
  };

  const handleConfirmCompleteModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!completeTarget) return;
    if (!completeDateInput) {
      onNotify('error', 'Vui lòng chọn đầy đủ Ngày/Tháng/Năm đã xử lý.');
      return;
    }
    const target = completeTarget;
    const dateVal = completeDateInput;
    setCompleteTarget(null);
    await commitProgressUpdate(target, 'completed', dateVal);
  };

  const handleFullExport = async (format: 'png' | 'pdf' | 'excel') => {
    if (!client) return;
    if (format === 'png' && !canExportImage) return;
    if (format === 'pdf' && !canExportPdf) return;
    if (format === 'excel' && !canExportExcel) return;

    setExporting(true);
    try {
      const res = await fetchAllReturnsForExport(client, {
        supplierFilter,
        itemFilter: dItem,
        methodFilter,
        ptFilter,
        progressFilter,
      });
      if (res.error) {
        onNotify('error', res.error);
        return;
      }
      if (res.rows.length === 0) {
        onNotify('info', 'Không có hồ sơ đổi trả nào khớp bộ lọc để xuất.');
        return;
      }

      if (format === 'excel') {
        const f = await exportReturnsToExcel(res.rows, exportOrientation);
        onNotify('success', `Đã xuất ${f} (${res.rows.length} dòng)`);
        onLogActivity('export', f, `Xuất Excel Đổi trả (${res.rows.length} dòng)`);
        return;
      }

      let processingCount = 0;
      let completedCount = 0;
      const exportRows: StructuredExportSpec['rows'] = res.rows.map((r, idx) => {
        const isDone = r.progress === 'completed';
        if (isDone) completedCount += 1;
        else processingCount += 1;

        return {
          meta: {
            tone: isDone ? 'default' : 'warn',
            mobileTitle: r.supplierSystemName || 'Đổi trả NCC',
            badge: isDone
              ? { label: 'Đã xử lý', tone: 'emerald' }
              : { label: 'Đang xử lý', tone: 'amber' },
          },
          cells: [
            idx + 1,
            extractShortStaffName(r.ptCode) || '—',
            r.supplierSystemName,
            r.productSummary,
            r.returnMethod || '—',
            {
              text: '',
              badge: isDone
                ? { label: 'Đã xử lý', tone: 'emerald' }
                : { label: 'Đang xử lý', tone: 'amber' },
            },
            r.completedDate ? formatViDdMmYyyy(r.completedDate) : '—',
            r.reportedDate ? formatViDdMmYyyy(r.reportedDate) : '—',
          ],
        };
      });

      const progressText =
        progressFilter === 'processing'
          ? 'Đang xử lý'
          : progressFilter === 'completed'
            ? 'Đã xử lý'
            : 'Tất cả tiến độ';

      const spec: StructuredExportSpec = {
        title: 'THEO DÕI ĐỔI TRẢ HÀNG HÓA',
        subtitle: `Tiến độ: ${progressText} · Tổng ${res.rows.length} hồ sơ đổi trả theo bộ lọc`,
        fileBaseName: 'doi-tra-hang-hoa',
        summaryChips: [
          { label: 'Tổng hồ sơ', value: String(res.rows.length), tone: 'blue' },
          { label: 'Đang xử lý', value: String(processingCount), tone: 'amber' },
          { label: 'Đã xử lý', value: String(completedCount), tone: 'emerald' },
        ],
        columns: [
          { header: 'STT', width: 42, align: 'center' },
          { header: 'Người PT', width: 85 },
          { header: 'Tên NCC HT', width: 140 },
          { header: 'Hàng đổi trả', width: 225 },
          { header: 'Hình thức', width: 130 },
          { header: 'Tiến độ', width: 96, align: 'center' },
          { header: 'Ngày xử lý', width: 92 },
          { header: 'Báo đổi trả', width: 92 },
        ],
        rows: exportRows,
        footerNote: `Theo dõi Đổi trả hàng hóa · ${res.rows.length} hồ sơ`,
      };

      setPreviewState({
        open: true,
        mode: format === 'png' ? 'image' : 'pdf',
        spec,
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lỗi xuất dữ liệu đổi trả.');
    } finally {
      setExporting(false);
    }
  };

  const hasActiveFilter =
    supplierFilter !== '' ||
    itemFilter.trim() !== '' ||
    methodFilter !== '' ||
    ptFilter !== '' ||
    progressFilter !== 'processing';

  const canShowAnyExport =
    canExport && (canExportImage || canExportPdf || canExportExcel);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (formOpen && editingRecord) {
                  resetForm();
                } else {
                  resetForm();
                  setFormOpen((v) => !v);
                }
              }}
              className="min-h-[40px] px-3.5 py-2 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 inline-flex items-center gap-1.5"
            >
              <Plus className="h-4 w-4" />
              <span>{editingRecord ? 'Đang chỉnh sửa phiếu' : 'Báo đổi trả mới'}</span>
            </button>

            <select
              value={progressFilter}
              onChange={(e) => {
                setProgressFilter(e.target.value as typeof progressFilter);
                setPage(1);
              }}
              aria-label="Lọc theo Tiến độ đổi trả"
              className="min-h-[40px] px-3 py-1.5 text-xs sm:text-sm font-medium border border-slate-300 rounded-lg bg-white text-slate-800"
            >
              <option value="processing">Đang xử lý</option>
              <option value="completed">Đã xử lý</option>
              <option value="ALL">Tất cả tiến độ</option>
            </select>

            <button
              type="button"
              onClick={() => setFiltersOpen((v) => !v)}
              className={`min-h-[40px] px-3 py-2 rounded-lg border text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 ${
                hasActiveFilter
                  ? 'border-blue-300 bg-blue-50 text-blue-700'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Filter className="h-3.5 w-3.5" />
              <span>Bộ lọc{hasActiveFilter ? ' (đang lọc)' : ''}</span>
            </button>
          </div>

          {canShowAnyExport && (
            <ExportToolbar
              orientation={exportOrientation}
              onChangeOrientation={setExportOrientation}
              onExportPng={canExportImage ? () => void handleFullExport('png') : undefined}
              onExportPdf={canExportPdf ? () => void handleFullExport('pdf') : undefined}
              onExportExcel={canExportExcel ? () => void handleFullExport('excel') : undefined}
              busy={exporting}
              disabled={total === 0}
              compact
            />
          )}
        </div>

        {filtersOpen && (
          <div className="pt-3 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <select
              value={supplierFilter}
              onChange={(e) => {
                setSupplierFilter(e.target.value);
                setPage(1);
              }}
              aria-label="Lọc theo Tên NCC HT"
              className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="">Tất cả Tên NCC HT</option>
              {supplierFilterOptions.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>

            <input
              type="text"
              value={itemFilter}
              onChange={(e) => {
                setItemFilter(e.target.value);
                setPage(1);
              }}
              placeholder="Tìm hàng đổi trả..."
              className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
            />

            <select
              value={methodFilter}
              onChange={(e) => {
                setMethodFilter(e.target.value);
                setPage(1);
              }}
              aria-label="Lọc theo Hình thức"
              className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="">Tất cả Hình thức</option>
              {methodFilterOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>

            <select
              value={ptFilter}
              onChange={(e) => {
                setPtFilter(e.target.value);
                setPage(1);
              }}
              aria-label="Lọc theo Người PT"
              className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="">Tất cả Người PT</option>
              {ptFilterOptions.map((pt) => (
                <option key={pt} value={pt}>
                  {pt}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Structured, easy-to-read "Báo đổi trả mới / Điều chỉnh" form */}
        {formOpen && (
          <form
            onSubmit={handleSave}
            className="pt-4 border-t border-slate-200 bg-slate-50/70 -mx-4 px-4 pb-2 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">
                {editingRecord
                  ? `Điều chỉnh phiếu đổi trả (${editingRecord.supplierSystemName})`
                  : 'Thông tin phiếu báo đổi trả hàng hóa mới'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  resetForm();
                  setFormOpen(false);
                }}
                className="text-xs font-medium text-slate-500 hover:text-slate-800"
              >
                {editingRecord ? 'Hủy chỉnh sửa' : 'Thu gọn'}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
              <div className="lg:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Tên nhà cung cấp hệ thống (Tên NCC HT) *
                </label>
                <input
                  type="text"
                  required
                  list="return-supplier-suggestions"
                  placeholder="Nhập hoặc chọn Tên NCC HT..."
                  value={form.supplierSystemName}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, supplierSystemName: e.target.value }))
                  }
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                />
                <datalist id="return-supplier-suggestions">
                  {supplierSuggestions.map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              </div>

              <div className="lg:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Hàng đổi trả (tên hàng / số lượng / HSD) * (Enter để xuống dòng)
                </label>
                <textarea
                  rows={3}
                  required
                  placeholder={'VD: Canxi D3 x 5 hộp (HSD 08/2026)\nVitamin C x 2 hộp (HSD 09/2026)'}
                  value={form.productSummary}
                  onChange={(e) => setForm((p) => ({ ...p, productSummary: e.target.value }))}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white leading-snug resize-y"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Người PT phụ trách
                </label>
                {staffOptions.length > 0 ? (
                  <select
                    value={form.ptCode}
                    onChange={(e) => setForm((p) => ({ ...p, ptCode: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">-- Chọn PT --</option>
                    {staffOptions.map((opt) => (
                      <option key={opt.email || opt.shortName} value={opt.shortName}>
                        {opt.shortName}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    placeholder="Tên rút gọn PT"
                    value={form.ptCode}
                    onChange={(e) => setForm((p) => ({ ...p, ptCode: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                  />
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Ngày báo đổi trả
                </label>
                <input
                  type="date"
                  value={form.reportedDate}
                  onChange={(e) => setForm((p) => ({ ...p, reportedDate: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div className="sm:col-span-2 lg:col-span-4">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Hình thức đổi trả
                </label>
                <input
                  type="text"
                  list="return-method-suggestions"
                  placeholder="VD: Thu hồi trực tiếp tại CH / Đổi hàng mới / Trừ công nợ"
                  value={form.returnMethod}
                  onChange={(e) => setForm((p) => ({ ...p, returnMethod: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                />
                <datalist id="return-method-suggestions">
                  <option value="Thu hồi trực tiếp tại CH" />
                  <option value="Đổi hàng date mới 1:1" />
                  <option value="Trừ công nợ hóa đơn sau" />
                  <option value="Gửi chuyển phát về NCC" />
                </datalist>
              </div>

              <div className="sm:col-span-2 flex items-end justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    resetForm();
                    setFormOpen(false);
                  }}
                  className="min-h-[42px] px-4 rounded-lg border border-slate-300 bg-white text-sm text-slate-700 hover:bg-slate-50"
                >
                  Đóng
                </button>
                <button
                  type="submit"
                  className="min-h-[42px] px-5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 whitespace-nowrap"
                >
                  {editingRecord ? 'Cập nhật phiếu' : 'Lưu phiếu đổi trả'}
                </button>
              </div>
            </div>
          </form>
        )}
      </div>

      {/* Desktop Table & Mobile Vertical Cards */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                <th className="py-3 px-3">STT</th>
                <th className="py-3 px-3">Người PT</th>
                <th className="py-3 px-3">Tên NCC HT</th>
                <th className="py-3 px-3">Hàng đổi trả</th>
                <th className="py-3 px-3">Hình thức</th>
                <th className="py-3 px-3">Tiến độ &amp; Ngày xử lý</th>
                <th className="py-3 px-3">Ngày báo</th>
                <th className="py-3 px-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500">
                    Đang tải hồ sơ đổi trả...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-slate-500">
                    Không có hồ sơ đổi trả nào phù hợp bộ lọc.
                  </td>
                </tr>
              ) : (
                rows.map((item, idx) => (
                  <tr key={item.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-3 font-mono text-xs text-slate-500 tabular-nums">
                      {(page - 1) * pageSize + idx + 1}
                    </td>
                    <td className="py-3 px-3 text-xs font-semibold text-slate-800 whitespace-nowrap">
                      {extractShortStaffName(item.ptCode) || '—'}
                    </td>
                    <td className="py-3 px-3 font-bold text-slate-900">
                      {item.supplierSystemName}
                    </td>
                    <td className="py-3 px-3 text-slate-900 whitespace-pre-line leading-snug">
                      {item.productSummary}
                    </td>
                    <td className="py-3 px-3 text-xs text-slate-700">{item.returnMethod}</td>
                    <td className="py-3 px-3">
                      <div className="space-y-1">
                        <select
                          value={item.progress}
                          onChange={(e) =>
                            handleProgressSelectChange(
                              item,
                              e.target.value as 'processing' | 'completed'
                            )
                          }
                          aria-label={`Tiến độ ${item.productSummary}`}
                          className={`min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer ${
                            item.progress === 'completed'
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                              : 'bg-amber-50 border-amber-200 text-amber-800'
                          }`}
                        >
                          <option value="processing">Đang xử lý</option>
                          <option value="completed">Đã xử lý</option>
                        </select>

                        {item.progress === 'completed' && (
                          <div className="flex items-center gap-2 text-xs text-emerald-700 font-mono tabular-nums">
                            <span>Ngày xử lý: {formatViDdMmYyyy(item.completedDate)}</span>
                            <button
                              type="button"
                              onClick={() => {
                                setCompleteTarget(item);
                                setCompleteDateInput(item.completedDate || todayStr);
                              }}
                              className="font-sans text-[11px] font-medium text-blue-600 hover:underline"
                            >
                              Đổi ngày
                            </button>
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-3 font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
                      {formatViDdMmYyyy(item.reportedDate)}
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => startEditRecord(item)}
                          title="Điều chỉnh phiếu đổi trả"
                          aria-label="Điều chỉnh"
                          className="h-8 w-8 rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 inline-flex items-center justify-center"
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(item)}
                            className="min-h-[34px] p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50"
                            title="Xóa phiếu đổi trả"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Portrait Vertical Cards */}
        <div className="md:hidden divide-y divide-slate-200">
          {loading ? (
            <div className="p-6 text-center text-sm text-slate-500">Đang tải hồ sơ đổi trả...</div>
          ) : rows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Không có hồ sơ đổi trả nào phù hợp bộ lọc.
            </div>
          ) : (
            rows.map((item, idx) => (
              <div key={item.id} className="p-4 space-y-2.5 text-[15px]">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-mono text-xs text-slate-500 mr-2 tabular-nums">
                      #{(page - 1) * pageSize + idx + 1}
                    </span>
                    <span className="font-bold text-slate-900">{item.supplierSystemName}</span>
                  </div>
                  <div className="inline-flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => startEditRecord(item)}
                      title="Điều chỉnh phiếu đổi trả"
                      aria-label="Điều chỉnh"
                      className="h-8 w-8 rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 inline-flex items-center justify-center"
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                    {canDelete && (
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(item)}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 shrink-0"
                        aria-label="Xóa phiếu"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>

                <p className="font-medium text-slate-900 leading-snug whitespace-pre-line">
                  {item.productSummary}
                </p>

                <div className="rounded-lg bg-slate-50 p-3 space-y-1.5 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500">Người PT:</span>
                    <span className="font-semibold text-slate-900">
                      {extractShortStaffName(item.ptCode) || '—'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500">Hình thức:</span>
                    <span className="text-slate-800 text-right">{item.returnMethod || '—'}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500">Ngày báo:</span>
                    <span className="font-mono text-slate-800 tabular-nums">
                      {formatViDdMmYyyy(item.reportedDate)}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <select
                    value={item.progress}
                    onChange={(e) =>
                      handleProgressSelectChange(
                        item,
                        e.target.value as 'processing' | 'completed'
                      )
                    }
                    className={`min-h-[40px] px-3 py-1.5 rounded-lg border text-sm font-semibold ${
                      item.progress === 'completed'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                        : 'bg-amber-50 border-amber-200 text-amber-800'
                    }`}
                  >
                    <option value="processing">Đang xử lý</option>
                    <option value="completed">Đã xử lý</option>
                  </select>

                  {item.progress === 'completed' && (
                    <div className="flex items-center gap-2 text-xs text-emerald-700 font-mono tabular-nums">
                      <span>Đã xử lý: {formatViDdMmYyyy(item.completedDate)}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setCompleteTarget(item);
                          setCompleteDateInput(item.completedDate || todayStr);
                        }}
                        className="font-sans font-semibold text-blue-600 underline"
                      >
                        Sửa ngày
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        <PaginationBar
          page={page}
          pageSize={pageSize}
          total={total}
          onPageChange={setPage}
          onPageSizeChange={(sz) => {
            setPageSize(sz);
            setPage(1);
          }}
        />
      </div>

      {/* Modal: Required Completed Date when switching -> Đã xử lý */}
      {completeTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmCompleteModal}
            className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-slate-900 font-bold">
                <CalendarCheck className="h-5 w-5 text-emerald-600" />
                <span>Xác nhận ngày đã xử lý đổi trả</span>
              </div>
              <button
                type="button"
                onClick={() => setCompleteTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="text-sm text-slate-700 bg-slate-50 rounded-lg p-3 space-y-1">
              <p className="font-bold text-slate-900">{completeTarget.supplierSystemName}</p>
              <p className="whitespace-pre-line">{completeTarget.productSummary}</p>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Ngày / Tháng / Năm đã xử lý *
              </label>
              <input
                type="date"
                required
                value={completeDateInput}
                onChange={(e) => setCompleteDateInput(e.target.value)}
                className="w-full min-h-[44px] px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
              />
              {completeDateInput && (
                <p className="mt-1 text-xs text-emerald-700 font-medium">
                  Sẽ ghi nhận ngày hoàn tất: {formatViDdMmYyyy(completeDateInput)}
                </p>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCompleteTarget(null)}
                className="min-h-[40px] px-4 py-2 rounded-lg border border-slate-300 text-sm text-slate-700 hover:bg-slate-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                className="min-h-[40px] px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700"
              >
                Xác nhận Đã xử lý
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Xóa phiếu đổi trả"
        description={`Xóa phiếu đổi trả "${deleteTarget?.productSummary}" (${deleteTarget?.supplierSystemName})?`}
        confirmLabel="Xóa"
        variant="danger"
        onConfirm={async () => {
          if (client && deleteTarget) {
            const res = await deleteReturnRecords(client, [deleteTarget.id]);
            if (res.error) onNotify('error', res.error);
            else {
              onNotify('success', 'Đã xóa phiếu đổi trả.');
              void loadRows();
            }
          }
          setDeleteTarget(null);
        }}
        onCancel={() => setDeleteTarget(null)}
      />

      <ExportPreviewModal
        open={previewState.open}
        mode={previewState.mode}
        spec={previewState.spec}
        initialOrientation={exportOrientation}
        onClose={() => setPreviewState((p) => ({ ...p, open: false }))}
        onNotify={onNotify}
        onExportCompleted={(fileName, count, mode) => {
          onLogActivity(
            'export',
            fileName,
            `Xuất ${mode === 'image' ? 'ảnh' : 'PDF'} Đổi trả (${count} dòng)`
          );
        }}
      />
    </div>
  );
}
