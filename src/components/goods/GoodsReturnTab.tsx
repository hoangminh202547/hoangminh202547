import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AlertTriangle,
  ArrowUpDown,
  CalendarCheck,
  CheckCircle2,
  ChevronDown,
  Download,
  Filter,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { appCache, useDebouncedValue } from '../../lib/cache';
import { useScrollAnchor } from '../../lib/useScrollAnchor';
import {
  buildColumnIndexResolver,
  downloadReturnTemplate,
  exportReturnsToExcel,
  normalizeCellString,
  normalizeExcelDate,
  readExcelSheetRows,
} from '../../lib/excel';
import type { ExportOrientation } from '../../lib/media';
import type { StructuredExportSpec } from '../../lib/exportEngine';
import { extractShortStaffName } from '../../lib/permissions';
import { formatViDate, formatYmd } from '../../lib/scheduleMeta';
import {
  batchUpsertReturnRecords,
  deleteReturnRecords,
  fetchAllPoliciesForCache,
  fetchAllReturnsForExport,
  fetchAuthorizedStaffOptions,
  fetchLastManualSyncTime,
  fetchReturnFilterOptions,
  fetchReturnKeysForSmartFilter,
  fetchReturnsPage,
  fetchReturnSummaryStats,
  saveManualSyncTime,
  upsertReturnRecord,
  useScopedRealtime,
  type AuthorizedStaffOption,
  type ReturnSortOption,
  type ReturnSummaryStats,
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

function formatRealtimeStamp(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  return `${hh}:${mm}:${ss} · ${dd}/${mo}/${yyyy}`;
}

function normalizeSearchFold(value: string | undefined | null): string {
  return (value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ');
}

function normalizeLookupKey(value: string | undefined | null): string {
  return (value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function formatPolicyDisplayText(pol: SupplierPolicyItem | null | undefined): string {
  if (!pol) return '';
  const text = pol.returnPolicy?.trim() || '';
  if (text) return text;
  return pol.warnMonthsBefore > 0 ? `Báo trước ${pol.warnMonthsBefore} tháng` : '';
}

function parseProgressAndCompletedDate(
  rawCell: unknown,
  fallbackDateCell: unknown,
  todayStr: string
): { progress: 'processing' | 'completed'; completedDate: string } {
  if (rawCell instanceof Date && !Number.isNaN(rawCell.getTime())) {
    return {
      progress: 'completed',
      completedDate: normalizeExcelDate(rawCell) || todayStr,
    };
  }

  const rawText = normalizeCellString(rawCell);
  const ascii = rawText
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const fallbackDate = normalizeExcelDate(fallbackDateCell);
  const isCompleted =
    /da xu ly|hoan tat|hoan thanh|completed|da xong|^xong$/i.test(ascii) ||
    (!ascii && Boolean(fallbackDate));

  if (!isCompleted) {
    return { progress: 'processing', completedDate: '' };
  }

  const isoMatch = /(\d{4}-\d{2}-\d{2})/.exec(rawText);
  if (isoMatch) {
    return { progress: 'completed', completedDate: isoMatch[1] };
  }

  const dmyMatch = /(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(rawText);
  if (dmyMatch) {
    const parsed = `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
    return { progress: 'completed', completedDate: parsed };
  }

  return {
    progress: 'completed',
    completedDate: fallbackDate || todayStr,
  };
}

interface ReturnSyncPreviewItem {
  ptCode: string;
  supplierSystemName: string;
  productSummary: string;
  returnMethod: string;
  progress: 'processing' | 'completed';
  completedDate: string;
  reportedDate: string;
}

interface ReturnDuplicateWarningItem {
  rowNumber: number;
  supplierSystemName: string;
  productSummary: string;
  reportedDate: string;
  reason: 'Trùng trong file Excel' | 'Đã có trong bảng';
}

interface ReturnSyncPreview {
  fileName: string;
  totalRows: number;
  toInsert: ReturnSyncPreviewItem[];
  duplicates: ReturnDuplicateWarningItem[];
}

const RETURNS_SYNC_TIME_STORAGE_KEY = 'tpcn_returns_manual_sync_at';

function loadSavedSyncTime(key: string): Date | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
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
  const [refreshing, setRefreshing] = useState(false);
  const hasLoadedOnceRef = useRef(false);
  const [importing, setImporting] = useState(false);
  const [returnSyncPreview, setReturnSyncPreview] = useState<ReturnSyncPreview | null>(null);
  const [showDuplicatesList, setShowDuplicatesList] = useState(false);
  const [realtimeRefreshing, setRealtimeRefreshing] = useState(false);
  const [lastRealtimeSyncedAt, setLastRealtimeSyncedAt] = useState<Date | null>(() =>
    loadSavedSyncTime(RETURNS_SYNC_TIME_STORAGE_KEY)
  );

  const [stats, setStats] = useState<ReturnSummaryStats | null>(null);
  const [staffOptions, setStaffOptions] = useState<AuthorizedStaffOption[]>([]);
  const [policyCache, setPolicyCache] = useState<SupplierPolicyItem[]>([]);
  const [tableFilterOptions, setTableFilterOptions] = useState<{
    suppliers: string[];
    methods: string[];
    ptCodes: string[];
  }>({ suppliers: [], methods: [], ptCodes: [] });

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [supplierComboOpen, setSupplierComboOpen] = useState(false);
  const supplierComboRef = useRef<HTMLDivElement | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editingRecord, setEditingRecord] = useState<ReturnRecordItem | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const captureScrollAnchor = useScrollAnchor([rows, editingRecord?.id], editingRecord?.id);
  const [expandedMobilePolicyIds, setExpandedMobilePolicyIds] = useState<Set<string>>(
    () => new Set()
  );

  const [supplierFilter, setSupplierFilter] = useState('');
  const [itemFilter, setItemFilter] = useState('');
  const [methodFilter, setMethodFilter] = useState('');
  const [ptFilter, setPtFilter] = useState('');
  const [progressFilter, setProgressFilter] = useState<'ALL' | 'processing' | 'completed'>('processing');
  const [sortBy, setSortBy] = useState<ReturnSortOption>('supplier_asc');

  const dSupplier = useDebouncedValue(supplierFilter, 260);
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
    progress: 'processing' as 'processing' | 'completed',
    completedDate: '',
  });

  // Modal requiring processed Date (Ngày/Tháng/Năm) when switching progress -> Đã xử lý
  const [completeTarget, setCompleteTarget] = useState<ReturnRecordItem | null>(null);
  const [completeDateInput, setCompleteDateInput] = useState(todayStr);

  const [deleteTarget, setDeleteTarget] = useState<ReturnRecordItem | null>(null);

  const loadAuxOptions = useCallback(async (forcePolicyRefresh = false) => {
    if (!client) return;
    if (forcePolicyRefresh) {
      appCache.invalidatePrefix('policies:');
    }
    const [staff, pols, fOpts, summaryStats] = await Promise.all([
      fetchAuthorizedStaffOptions(client, authorizedMembers),
      fetchAllPoliciesForCache(client),
      fetchReturnFilterOptions(client),
      fetchReturnSummaryStats(client),
    ]);
    setStaffOptions(staff);
    setPolicyCache(pols);
    setTableFilterOptions(fOpts);
    setStats(summaryStats);
  }, [client, authorizedMembers]);

  useEffect(() => {
    void loadAuxOptions(false);
  }, [loadAuxOptions]);

  const lookupReturnPolicyText = useCallback(
    (supName: string, productSummary = ''): string => {
      const supKey = normalizeLookupKey(supName);
      if (!supKey) return '';

      const matching = policyCache.filter(
        (p) =>
          normalizeLookupKey(p.supplierSystemName) === supKey ||
          normalizeLookupKey(p.supplierName) === supKey
      );
      if (matching.length === 0) return '';

      const isWildcardProduct = (name: string) => {
        const k = normalizeLookupKey(name);
        return !k || k === 'tất cả' || k === 'tat ca' || k === 'all' || k === '*';
      };

      const summaryKey = normalizeLookupKey(productSummary);
      if (summaryKey) {
        const specificHit = matching.find((p) => {
          const pk = normalizeLookupKey(p.productName);
          return pk && !isWildcardProduct(p.productName) && summaryKey.includes(pk);
        });
        const specificText = formatPolicyDisplayText(specificHit);
        if (specificText) return specificText;
      }

      const wildcard = matching.find((p) => isWildcardProduct(p.productName));
      const wildcardText = formatPolicyDisplayText(wildcard);
      if (wildcardText) return wildcardText;

      const uniqueTexts: string[] = [];
      const seen = new Set<string>();
      for (const p of matching) {
        const t = formatPolicyDisplayText(p);
        if (t && !seen.has(t.toLowerCase())) {
          seen.add(t.toLowerCase());
          uniqueTexts.push(t);
        }
      }
      return uniqueTexts.join(' · ');
    },
    [policyCache]
  );

  const supplierSuggestions = useMemo(() => {
    const uniq = new Set<string>();
    for (const p of policyCache) {
      if (p.supplierSystemName) uniq.add(p.supplierSystemName);
    }
    return Array.from(uniq).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [policyCache]);

  // Distinct NCC HT currently existing in the Đổi trả table for filter search + suggestions
  const supplierFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of [
      ...tableFilterOptions.suppliers,
      ...rows.map((r) => r.supplierSystemName),
    ]) {
      const clean = s.trim();
      if (clean && !map.has(clean.toLowerCase())) {
        map.set(clean.toLowerCase(), clean);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [tableFilterOptions.suppliers, rows]);

  const filteredSupplierSuggestions = useMemo(() => {
    const q = normalizeSearchFold(supplierFilter);
    if (!q) return supplierFilterOptions;
    return supplierFilterOptions.filter((s) =>
      normalizeSearchFold(s).includes(q)
    );
  }, [supplierFilterOptions, supplierFilter]);

  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        supplierComboRef.current &&
        !supplierComboRef.current.contains(event.target as Node)
      ) {
        setSupplierComboOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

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
      hasLoadedOnceRef.current = false;
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const isInitialLoad = !hasLoadedOnceRef.current;
    if (isInitialLoad) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    const res = await fetchReturnsPage(client, {
      page,
      pageSize,
      supplierFilter: dSupplier,
      itemFilter: dItem,
      methodFilter,
      ptFilter,
      progressFilter,
      sortBy,
    });
    if (res.error) onNotify('error', res.error);
    else {
      captureScrollAnchor();
      hasLoadedOnceRef.current = true;
      setRows(res.rows);
      setTotal(res.total);
      if (res.clampedPage && res.clampedPage !== page) {
        setPage(res.clampedPage);
      }
    }
    setLoading(false);
    setRefreshing(false);
  }, [
    client,
    page,
    pageSize,
    dSupplier,
    dItem,
    methodFilter,
    ptFilter,
    progressFilter,
    sortBy,
    captureScrollAnchor,
    onNotify,
  ]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  useEffect(() => {
    if (!client) return;
    let active = true;
    void fetchLastManualSyncTime(client, 'returns').then((remoteDate) => {
      if (!active || !remoteDate) return;
      setLastRealtimeSyncedAt((prev) => {
        if (prev && prev.getTime() >= remoteDate.getTime()) return prev;
        try {
          localStorage.setItem(RETURNS_SYNC_TIME_STORAGE_KEY, remoteDate.toISOString());
        } catch {
          // Ignore storage errors
        }
        return remoteDate;
      });
    });
    return () => {
      active = false;
    };
  }, [client]);

  const handleRealtimeRefresh = async () => {
    if (!client || realtimeRefreshing) return;
    const clickedAt = new Date();
    setLastRealtimeSyncedAt(clickedAt);
    try {
      localStorage.setItem(RETURNS_SYNC_TIME_STORAGE_KEY, clickedAt.toISOString());
    } catch {
      // Ignore storage errors
    }
    setRealtimeRefreshing(true);
    try {
      await Promise.all([
        loadRows(),
        loadAuxOptions(true),
        saveManualSyncTime(client, 'returns', clickedAt, user.email),
      ]);
      onLogActivity(
        'update',
        'manual_sync_returns',
        `Cập nhật thủ công Đổi trả hàng hoá lúc ${formatRealtimeStamp(clickedAt)}`
      );
      onNotify(
        'success',
        `Đã cập nhật đổi trả hàng hoá theo thời gian thực lúc ${formatRealtimeStamp(clickedAt)}`
      );
    } finally {
      setRealtimeRefreshing(false);
    }
  };

  useScopedRealtime(client, Boolean(client), ['return_records'], () => {
    void loadRows();
    if (client) {
      void fetchReturnFilterOptions(client).then(setTableFilterOptions);
      void fetchReturnSummaryStats(client).then(setStats);
    }
  });

  useScopedRealtime(client, Boolean(client), ['supplier_policies'], () => {
    appCache.invalidatePrefix('policies:');
    if (client) {
      void fetchAllPoliciesForCache(client).then(setPolicyCache);
    }
  });

  const visibleRows = useMemo(
    () =>
      rows.map((item) => ({
        ...item,
        returnPolicy: lookupReturnPolicyText(
          item.supplierSystemName,
          item.productSummary
        ),
      })),
    [rows, lookupReturnPolicyText]
  );

  const formMatchedPolicy = useMemo(
    () => lookupReturnPolicyText(form.supplierSystemName, form.productSummary),
    [form.supplierSystemName, form.productSummary, lookupReturnPolicyText]
  );

  const resetForm = useCallback(() => {
    setEditingRecord(null);
    setForm({
      ptCode: defaultShortPt,
      supplierSystemName: '',
      productSummary: '',
      returnMethod: 'Thu hồi trực tiếp tại CH',
      reportedDate: todayStr,
      progress: 'processing',
      completedDate: '',
    });
  }, [defaultShortPt, todayStr]);

  const isFormModalOpen = formOpen || Boolean(editingRecord);

  const closeFormModal = useCallback(() => {
    resetForm();
    setFormOpen(false);
  }, [resetForm]);

  useEffect(() => {
    if (!isFormModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !savingEdit) {
        closeFormModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFormModalOpen, savingEdit, closeFormModal]);

  const startEditRecord = (item: ReturnRecordItem) => {
    setFormOpen(false);
    setEditingRecord(item);
    setForm({
      ptCode: extractShortStaffName(item.ptCode) || defaultShortPt,
      supplierSystemName: item.supplierSystemName,
      productSummary: item.productSummary,
      returnMethod: item.returnMethod || 'Thu hồi trực tiếp tại CH',
      reportedDate: item.reportedDate || todayStr,
      progress: item.progress || 'processing',
      completedDate: item.completedDate || '',
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || savingEdit) return;
    if (!form.supplierSystemName.trim() || !form.productSummary.trim()) {
      onNotify('error', 'Nhập Tên NCC HT và Hàng đổi trả.');
      return;
    }
    const isEdit = Boolean(editingRecord);
    const nextProgress = form.progress;
    const nextCompletedDate =
      nextProgress === 'completed' ? form.completedDate || todayStr : '';
    if (nextProgress === 'completed' && !form.completedDate) {
      onNotify('error', 'Vui lòng chọn Ngày/Tháng/Năm đã xử lý.');
      return;
    }

    const shortPt = extractShortStaffName(form.ptCode) || defaultShortPt;
    const noteText = `${isEdit ? 'Điều chỉnh' : 'Tạo mới'} yêu cầu đổi trả ${form.productSummary} (${form.supplierSystemName})`;
    setSavingEdit(true);
    try {
      const res = await upsertReturnRecord(client, {
        id: editingRecord?.id,
        ptCode: shortPt,
        supplierSystemName: form.supplierSystemName,
        productSummary: form.productSummary,
        returnMethod: form.returnMethod,
        progress: nextProgress,
        reportedDate: form.reportedDate,
        completedDate: nextCompletedDate,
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
      captureScrollAnchor(editingRecord?.id);
      resetForm();
      setFormOpen(false);
      void loadRows();
      void loadAuxOptions(false);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleImportExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !client) return;

    setImporting(true);
    try {
      const sheet = await readExcelSheetRows(file);
      if (sheet.length <= 1) {
        onNotify('error', 'File Excel không có dòng dữ liệu.');
        return;
      }

      const headerRow = sheet[0];
      const col = buildColumnIndexResolver(headerRow);

      const idxPt = col([/nguoi pt|pt.?code|phu trach/i], 1);
      const idxSupplier = col([/ten ncc ht|ncc ht|nha cung cap|^ncc$/i], 2);
      const idxProduct = col([/hang doi tra|ten hang|san pham/i], 3);
      const idxMethod = col([/hinh thuc|phuong thuc/i], 4);
      const idxProgressCombo = col([/tien do.*ngay xu ly|tien do/i], 5);
      const idxCompletedFallback = col([/^ngay xu ly$/i], -1);
      const idxReported = col([/ngay bao|bao doi tra/i], 6);

      // Lightweight key-only fetch (3 columns) to minimize Supabase traffic
      const existingRes = await fetchReturnKeysForSmartFilter(client);
      if (existingRes.error) {
        onNotify('error', existingRes.error);
        return;
      }

      const existingExactKeys = new Set<string>();
      const existingSupProdKeys = new Set<string>();
      for (const rec of existingRes.keys) {
        const supKey = normalizeLookupKey(rec.supplierSystemName);
        const prodKey = normalizeLookupKey(rec.productSummary);
        if (!supKey || !prodKey) continue;
        existingExactKeys.add(`${supKey}||${prodKey}||${rec.reportedDate.trim().slice(0, 10)}`);
        existingSupProdKeys.add(`${supKey}||${prodKey}`);
      }

      const toInsert: ReturnSyncPreviewItem[] = [];
      const duplicates: ReturnDuplicateWarningItem[] = [];
      const seenBatchExactKeys = new Set<string>();
      const seenBatchSupProdKeys = new Set<string>();
      let totalRows = 0;

      for (let i = 1; i < sheet.length; i += 1) {
        const row = sheet[i];
        const supplierSystemName = normalizeCellString(row[idxSupplier]);
        const productSummary = normalizeCellString(row[idxProduct]).replace(/\r\n/g, '\n');
        if (!supplierSystemName || !productSummary) continue;
        totalRows += 1;

        const rawPt = idxPt >= 0 ? normalizeCellString(row[idxPt]) : '';
        const ptCode = extractShortStaffName(rawPt) || defaultShortPt;
        const returnMethod =
          (idxMethod >= 0 ? normalizeCellString(row[idxMethod]) : '') ||
          'Thu hồi trực tiếp tại CH';
        const reportedDate =
          (idxReported >= 0 ? normalizeExcelDate(row[idxReported]) : '') || todayStr;
        const { progress, completedDate } = parseProgressAndCompletedDate(
          idxProgressCombo >= 0 ? row[idxProgressCombo] : '',
          idxCompletedFallback >= 0 ? row[idxCompletedFallback] : '',
          todayStr
        );

        const supKey = normalizeLookupKey(supplierSystemName);
        const prodKey = normalizeLookupKey(productSummary);
        const supProdKey = `${supKey}||${prodKey}`;
        const exactKey = `${supProdKey}||${reportedDate}`;

        if (seenBatchExactKeys.has(exactKey) || seenBatchSupProdKeys.has(supProdKey)) {
          duplicates.push({
            rowNumber: i + 1,
            supplierSystemName,
            productSummary,
            reportedDate,
            reason: 'Trùng trong file Excel',
          });
          continue;
        }
        seenBatchExactKeys.add(exactKey);
        seenBatchSupProdKeys.add(supProdKey);

        if (existingExactKeys.has(exactKey) || existingSupProdKeys.has(supProdKey)) {
          duplicates.push({
            rowNumber: i + 1,
            supplierSystemName,
            productSummary,
            reportedDate,
            reason: 'Đã có trong bảng',
          });
          continue;
        }

        toInsert.push({
          ptCode,
          supplierSystemName,
          productSummary,
          returnMethod,
          progress,
          reportedDate,
          completedDate: progress === 'completed' ? completedDate : '',
        });
      }

      if (totalRows === 0) {
        onNotify(
          'error',
          'Không tìm thấy dòng hợp lệ (cần ít nhất Tên NCC HT và Hàng đổi trả).'
        );
        return;
      }

      setShowDuplicatesList(false);
      setReturnSyncPreview({
        fileName: file.name,
        totalRows,
        toInsert,
        duplicates,
      });

      if (duplicates.length > 0 && toInsert.length === 0) {
        onNotify(
          'info',
          `Phát hiện ${duplicates.length} dòng trùng/đã có trong bảng. Không có dữ liệu mới cần gửi lên Supabase.`
        );
      } else if (duplicates.length > 0) {
        onNotify(
          'info',
          `Đã lọc thông minh: ${toInsert.length} phiếu mới chưa có · bỏ qua ${duplicates.length} dòng trùng/đã có.`
        );
      }
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Lỗi đọc file Excel đổi trả hàng hóa.'
      );
    } finally {
      setImporting(false);
    }
  };

  const handleConfirmReturnSync = async () => {
    if (!client || !returnSyncPreview || returnSyncPreview.toInsert.length === 0) return;
    setImporting(true);
    try {
      const payloads = returnSyncPreview.toInsert.map((item) => ({
        ...item,
        lastUpdateNote: `Import Excel thêm mới đổi trả (${item.supplierSystemName})`,
        updatedBy: user.email,
      }));
      const batchRes = await batchUpsertReturnRecords(client, payloads);
      if (batchRes.error) {
        onNotify('error', batchRes.error);
        return;
      }

      const skippedCount = returnSyncPreview.duplicates.length;
      onNotify(
        'success',
        `Đã thêm mới ${batchRes.saved} phiếu đổi trả chưa có${
          skippedCount > 0 ? ` (bỏ qua ${skippedCount} dòng trùng/đã có)` : ''
        }.`
      );
      onLogActivity(
        'create',
        'returns_smart_import',
        `Cập nhật đổi trả thông minh (+${batchRes.saved} mới, bỏ qua ${skippedCount} trùng)`
      );
      setReturnSyncPreview(null);
      setShowDuplicatesList(false);
      setLastRealtimeSyncedAt(new Date());
      void loadRows();
      void loadAuxOptions(false);
    } finally {
      setImporting(false);
    }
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
    void loadAuxOptions(false);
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
        sortBy,
      });
      if (res.error) {
        onNotify('error', res.error);
        return;
      }
      if (res.rows.length === 0) {
        onNotify('info', 'Không có hồ sơ đổi trả nào khớp bộ lọc để xuất.');
        return;
      }

      const enrichedRows = res.rows.map((r) => ({
        ...r,
        returnPolicy: lookupReturnPolicyText(r.supplierSystemName, r.productSummary),
      }));

      if (format === 'excel') {
        const f = await exportReturnsToExcel(enrichedRows, exportOrientation);
        onNotify('success', `Đã xuất ${f} (${enrichedRows.length} dòng)`);
        onLogActivity('export', f, `Xuất Excel Đổi trả (${enrichedRows.length} dòng)`);
        return;
      }

      let processingCount = 0;
      let completedCount = 0;
      const exportRows: StructuredExportSpec['rows'] = enrichedRows.map((r, idx) => {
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
            r.returnPolicy || '—',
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

      const sortText =
        sortBy === 'reported_asc'
          ? 'Ngày báo (Cũ → Mới)'
          : sortBy === 'reported_desc'
            ? 'Ngày báo (Mới → Cũ)'
            : 'Tên NCC HT (A – Z)';

      const spec: StructuredExportSpec = {
        title: 'THEO DÕI ĐỔI TRẢ HÀNG HÓA',
        subtitle: `Tiến độ: ${progressText} · Sắp xếp: ${sortText} · Tổng ${enrichedRows.length} hồ sơ`,
        fileBaseName: 'doi-tra-hang-hoa',
        summaryChips: [
          { label: 'Tổng hồ sơ', value: String(enrichedRows.length), tone: 'blue' },
          { label: 'Đang xử lý', value: String(processingCount), tone: 'amber' },
          { label: 'Đã xử lý', value: String(completedCount), tone: 'emerald' },
        ],
        columns: [
          { header: 'STT', width: 40, align: 'center' },
          { header: 'Người PT', width: 80 },
          { header: 'Tên NCC HT', width: 130 },
          { header: 'Hàng đổi trả', width: 205 },
          { header: 'Hình thức', width: 120 },
          { header: 'Chính sách đổi trả', width: 145 },
          { header: 'Tiến độ', width: 92, align: 'center' },
          { header: 'Ngày xử lý', width: 88 },
          { header: 'Báo đổi trả', width: 88 },
        ],
        rows: exportRows,
        footerNote: `Theo dõi Đổi trả hàng hóa · ${enrichedRows.length} hồ sơ`,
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
    progressFilter !== 'processing' ||
    sortBy !== 'supplier_asc';

  const canShowAnyExport =
    canExport && (canExportImage || canExportPdf || canExportExcel);

  return (
    <div className="space-y-4">
      {/* Top Realtime Status Banner */}
      <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="h-2.5 w-2.5 rounded-full bg-emerald-500 shrink-0 animate-pulse" />
          <p className="text-xs sm:text-sm font-medium text-emerald-950">
            {lastRealtimeSyncedAt ? (
              <>
                Đã cập nhật đổi trả hàng hoá theo thời gian thực lúc{' '}
                <span className="font-mono font-bold tabular-nums text-emerald-800">
                  {formatRealtimeStamp(lastRealtimeSyncedAt)}
                </span>
              </>
            ) : (
              <>
                Nhấn &quot;Cập nhật ngay&quot; để cập nhật đổi trả hàng hoá lúc{' '}
                <span className="font-mono font-bold tabular-nums text-emerald-700">
                  --:--:-- · --/--/----
                </span>
              </>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleRealtimeRefresh()}
          disabled={!client || realtimeRefreshing}
          className="min-h-[34px] px-3 py-1 rounded-lg border border-emerald-300 bg-white text-xs font-semibold text-emerald-800 hover:bg-emerald-100/70 disabled:opacity-60 inline-flex items-center gap-1.5 transition-colors shrink-0"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${realtimeRefreshing ? 'animate-spin' : ''}`}
          />
          <span>{realtimeRefreshing ? 'Đang cập nhật...' : 'Cập nhật ngay'}</span>
        </button>
      </div>

      {/* Weekly / Monthly Status Alert Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <button
          type="button"
          onClick={() => {
            setProgressFilter('processing');
            setPage(1);
          }}
          className={`text-left rounded-xl border p-3.5 transition-colors flex items-center justify-between gap-3 ${
            progressFilter === 'processing'
              ? 'border-amber-300 bg-amber-50/90 ring-1 ring-amber-200'
              : 'border-amber-200 bg-amber-50/50 hover:bg-amber-50'
          }`}
        >
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber-800">
              Cảnh báo Đang xử lý
            </p>
            <p className="mt-0.5 text-2xl font-bold text-amber-900 tabular-nums">
              {stats ? stats.processingTotal : '—'}
              <span className="ml-1.5 text-xs font-medium text-amber-700">phiếu</span>
            </p>
            <p className="mt-0.5 text-[11px] text-amber-800/80 tabular-nums">
              Tuần này: {stats ? stats.processingThisWeek : '—'} · Tháng {stats?.monthLabel || ''}:{' '}
              {stats ? stats.processingThisMonth : '—'}
            </p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
            <AlertTriangle className="h-5 w-5" />
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setProgressFilter('completed');
            setPage(1);
          }}
          className={`text-left rounded-xl border p-3.5 transition-colors flex items-center justify-between gap-3 ${
            progressFilter === 'completed'
              ? 'border-emerald-300 bg-emerald-50/90 ring-1 ring-emerald-200'
              : 'border-emerald-200 bg-emerald-50/50 hover:bg-emerald-50'
          }`}
        >
          <div className="min-w-0">
            <p className="text-xs font-semibold text-emerald-800">
              Đã xử lý trong tuần
            </p>
            <p className="mt-0.5 text-2xl font-bold text-emerald-900 tabular-nums">
              {stats ? stats.completedThisWeek : '—'}
              <span className="ml-1.5 text-xs font-medium text-emerald-700">phiếu</span>
            </p>
            <p className="mt-0.5 text-[11px] text-emerald-800/80 tabular-nums">
              {stats
                ? `${formatViDdMmYyyy(stats.weekStart)} – ${formatViDdMmYyyy(stats.weekEnd)}`
                : 'Tuần hiện tại'}
            </p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
            <CheckCircle2 className="h-5 w-5" />
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setProgressFilter('completed');
            setPage(1);
          }}
          className="text-left rounded-xl border border-blue-200 bg-blue-50/50 hover:bg-blue-50 p-3.5 transition-colors flex items-center justify-between gap-3"
        >
          <div className="min-w-0">
            <p className="text-xs font-semibold text-blue-800">
              Đã xử lý trong tháng
            </p>
            <p className="mt-0.5 text-2xl font-bold text-blue-900 tabular-nums">
              {stats ? stats.completedThisMonth : '—'}
              <span className="ml-1.5 text-xs font-medium text-blue-700">phiếu</span>
            </p>
            <p className="mt-0.5 text-[11px] text-blue-800/80 tabular-nums">
              Tháng {stats?.monthLabel || 'hiện tại'}
            </p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-blue-100 text-blue-700 flex items-center justify-center shrink-0">
            <CalendarCheck className="h-5 w-5" />
          </div>
        </button>
      </div>

      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                resetForm();
                setFormOpen(true);
              }}
              className="min-h-[40px] px-3.5 py-2 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 inline-flex items-center gap-1.5"
            >
              <Plus className="h-4 w-4" />
              <span>Báo đổi trả mới</span>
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

            <div className="inline-flex items-center gap-1.5 border border-slate-300 rounded-lg bg-white px-2.5 min-h-[40px]">
              <ArrowUpDown className="h-3.5 w-3.5 text-slate-500 shrink-0" />
              <select
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value as ReturnSortOption);
                  setPage(1);
                }}
                aria-label="Sắp xếp danh sách đổi trả"
                className="py-1.5 text-xs sm:text-sm font-medium bg-transparent text-slate-800 focus:outline-none"
              >
                <option value="supplier_asc">Tên NCC HT (A – Z)</option>
                <option value="reported_asc">Ngày báo (Cũ → Mới)</option>
                <option value="reported_desc">Ngày báo (Mới → Cũ)</option>
              </select>
            </div>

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

            <button
              type="button"
              onClick={() =>
                void downloadReturnTemplate(staffOptions.map((s) => s.shortName))
              }
              className="min-h-[40px] px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Mẫu Excel</span>
            </button>

            <label
              className={`min-h-[40px] px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5 ${
                importing || !client ? 'opacity-60 pointer-events-none' : 'cursor-pointer'
              }`}
            >
              <Upload className="h-3.5 w-3.5 text-blue-600" />
              <span>{importing ? 'Đang cập nhật...' : 'Cập nhật đổi trả'}</span>
              <input
                type="file"
                accept=".xlsx,.xls"
                disabled={importing || !client}
                onChange={handleImportExcel}
                className="hidden"
              />
            </label>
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
            <div ref={supplierComboRef} className="relative">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={supplierFilter}
                onFocus={() => setSupplierComboOpen(true)}
                onClick={() => setSupplierComboOpen(true)}
                onChange={(e) => {
                  setSupplierFilter(e.target.value);
                  setSupplierComboOpen(true);
                  setPage(1);
                }}
                placeholder="Tìm / chọn Tên NCC HT trong bảng..."
                aria-label="Lọc theo Tên NCC HT"
                className="w-full min-h-[40px] pl-8 pr-14 py-1.5 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                {supplierFilter && (
                  <button
                    type="button"
                    onClick={() => {
                      setSupplierFilter('');
                      setPage(1);
                      setSupplierComboOpen(true);
                    }}
                    aria-label="Xóa lọc Tên NCC HT"
                    className="p-1 rounded text-slate-400 hover:text-slate-700"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setSupplierComboOpen((v) => !v)}
                  aria-label="Mở danh sách Tên NCC HT"
                  className="p-1 rounded text-slate-400 hover:text-slate-700"
                >
                  <ChevronDown className="h-4 w-4" />
                </button>
              </div>

              {supplierComboOpen && (
                <div className="absolute left-0 right-0 top-full mt-1 z-30 max-h-60 overflow-y-auto bg-white border border-slate-200 rounded-lg shadow-lg py-1">
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setSupplierFilter('');
                      setPage(1);
                      setSupplierComboOpen(false);
                    }}
                    className={`w-full text-left px-3 py-2 text-xs sm:text-sm hover:bg-blue-50 ${
                      !supplierFilter
                        ? 'font-semibold text-blue-700 bg-blue-50/70'
                        : 'text-slate-600'
                    }`}
                  >
                    Tất cả Tên NCC HT ({supplierFilterOptions.length})
                  </button>
                  {filteredSupplierSuggestions.length === 0 ? (
                    <div className="px-3 py-2 text-xs text-slate-500">
                      Không có NCC HT phù hợp trong bảng
                    </div>
                  ) : (
                    filteredSupplierSuggestions.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setSupplierFilter(s);
                          setPage(1);
                          setSupplierComboOpen(false);
                        }}
                        className={`w-full text-left px-3 py-2 text-xs sm:text-sm hover:bg-blue-50 truncate ${
                          normalizeLookupKey(supplierFilter) === normalizeLookupKey(s)
                            ? 'font-semibold text-blue-700 bg-blue-50/70'
                            : 'text-slate-800'
                        }`}
                      >
                        {s}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>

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

        {/* Compact Smart Filter & Duplicate Check Preview */}
        {returnSyncPreview && (
          <div className="pt-4 border-t border-blue-200 bg-blue-50/70 -mx-4 px-4 pb-3 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                <Sparkles className="h-5 w-5 text-blue-600 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 truncate">
                    Bộ lọc thông minh Cập nhật đổi trả — {returnSyncPreview.fileName}
                  </h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Đọc <strong>{returnSyncPreview.totalRows}</strong> dòng: Thêm mới{' '}
                    <strong className="text-emerald-700">
                      {returnSyncPreview.toInsert.length}
                    </strong>{' '}
                    phiếu chưa có · Bỏ qua{' '}
                    <strong className="text-amber-700">
                      {returnSyncPreview.duplicates.length}
                    </strong>{' '}
                    dòng trùng/đã có trong bảng.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setReturnSyncPreview(null);
                  setShowDuplicatesList(false);
                }}
                className="p-1 text-slate-500 hover:text-slate-800 shrink-0"
                aria-label="Đóng xem trước"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Duplicate Warning Banner */}
            {returnSyncPreview.duplicates.length > 0 && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-start gap-2 text-xs text-amber-900">
                    <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                    <span>
                      <strong>Cảnh báo trùng lặp:</strong> Phát hiện{' '}
                      <strong>{returnSyncPreview.duplicates.length}</strong> dòng đã có trong bảng
                      hoặc trùng trong file. Hệ thống tự bỏ qua, không cập nhật lại để giảm tải
                      thời gian và lưu lượng Supabase.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowDuplicatesList((v) => !v)}
                    className="text-xs font-semibold text-amber-800 hover:text-amber-950 underline shrink-0"
                  >
                    {showDuplicatesList
                      ? 'Thu gọn danh sách trùng'
                      : `Xem ${returnSyncPreview.duplicates.length} dòng trùng`}
                  </button>
                </div>

                {showDuplicatesList && (
                  <div className="max-h-36 overflow-y-auto bg-white border border-amber-200 rounded-md divide-y divide-amber-100 text-xs">
                    {returnSyncPreview.duplicates.map((dup, idx) => (
                      <div
                        key={`dup-${dup.rowNumber}-${idx}`}
                        className="px-2.5 py-1.5 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 truncate text-slate-700">
                          <span className="font-mono text-slate-400 mr-1.5">
                            Dòng {dup.rowNumber}
                          </span>
                          <span className="font-semibold text-slate-900">
                            {dup.supplierSystemName}
                          </span>
                          <span className="text-slate-400 mx-1">·</span>
                          <span>{dup.productSummary.replace(/\n+/g, ' ')}</span>
                        </div>
                        <span className="shrink-0 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-medium text-[11px]">
                          {dup.reason}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Compact New Items Preview */}
            {returnSyncPreview.toInsert.length > 0 ? (
              <div className="max-h-56 overflow-auto bg-white border border-slate-200 rounded-lg">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="sticky top-0 bg-slate-50 z-10">
                    <tr className="border-b border-slate-200 text-slate-600 font-semibold">
                      <th className="py-2 px-2.5 w-10 text-center">STT</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">Tên NCC HT</th>
                      <th className="py-2 px-2.5 min-w-[180px]">Hàng đổi trả</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">Tiến độ</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">Ngày báo</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">PT</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {returnSyncPreview.toInsert.map((item, i) => (
                      <tr key={`ret-ins-${i}`} className="hover:bg-emerald-50/40">
                        <td className="py-1.5 px-2.5 text-center font-mono text-slate-400 tabular-nums">
                          {i + 1}
                        </td>
                        <td className="py-1.5 px-2.5 font-semibold text-slate-900 max-w-[160px] truncate">
                          {item.supplierSystemName}
                        </td>
                        <td className="py-1.5 px-2.5 text-slate-700 max-w-[260px] truncate">
                          {item.productSummary.replace(/\n+/g, ' · ')}
                        </td>
                        <td className="py-1.5 px-2.5 whitespace-nowrap">
                          {item.progress === 'completed' ? (
                            <span className="text-emerald-700 font-medium">
                              Đã xử lý
                              {item.completedDate ? ` (${formatViDate(item.completedDate)})` : ''}
                            </span>
                          ) : (
                            <span className="text-amber-700 font-medium">Đang xử lý</span>
                          )}
                        </td>
                        <td className="py-1.5 px-2.5 font-mono text-slate-600 tabular-nums whitespace-nowrap">
                          {formatViDate(item.reportedDate)}
                        </td>
                        <td className="py-1.5 px-2.5 font-medium text-slate-800 whitespace-nowrap">
                          {item.ptCode}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="bg-white border border-slate-200 rounded-lg px-3 py-2.5 text-xs text-slate-600">
                Tất cả dữ liệu trong file đều đã tồn tại trong bảng. Không phát sinh lượt ghi mới lên
                Supabase.
              </div>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setReturnSyncPreview(null);
                  setShowDuplicatesList(false);
                }}
                className="min-h-[38px] px-4 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm text-slate-700"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={importing || returnSyncPreview.toInsert.length === 0}
                onClick={() => void handleConfirmReturnSync()}
                className="min-h-[38px] px-4 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                <CheckCircle2 className="h-4 w-4" />
                <span>
                  {importing
                    ? 'Đang lưu...'
                    : `Xác nhận thêm mới (${returnSyncPreview.toInsert.length} phiếu)`}
                </span>
              </button>
            </div>
          </div>
        )}

      </div>

      {/* Desktop Table & Mobile Vertical Cards */}
      <div className="bg-white border border-black/25 rounded-xl">
        <div className="hidden md:block overflow-x-auto lg:overflow-visible rounded-t-xl">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="bg-slate-100/90 text-xs font-semibold text-slate-700">
                <th className="py-3 px-3 border-b border-r border-black/25 w-12 text-center">
                  STT
                </th>
                <th className="py-3 px-3 border-b border-r border-black/25 whitespace-nowrap">
                  Người PT
                </th>
                <th className="py-3 px-3 border-b border-r border-black/25">Tên NCC HT</th>
                <th className="py-3 px-3 border-b border-r border-black/25">Hàng đổi trả</th>
                <th className="py-3 px-3 border-b border-r border-black/25">Hình thức</th>
                <th className="py-3 px-3 border-b border-r border-black/25 whitespace-nowrap">
                  Chính sách đổi trả
                </th>
                <th className="py-3 px-3 border-b border-r border-black/25 whitespace-nowrap">
                  Tiến độ &amp; Ngày xử lý
                </th>
                <th className="py-3 px-3 border-b border-r border-black/25 whitespace-nowrap">
                  Ngày báo
                </th>
                <th className="py-3 px-3 border-b border-black/25 text-right whitespace-nowrap">
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody
              className={`transition-opacity duration-150 ${
                refreshing ? 'opacity-80' : 'opacity-100'
              }`}
            >
              {loading && visibleRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={9}
                    className="py-8 text-center text-slate-500 border-b border-black/20"
                  >
                    Đang tải hồ sơ đổi trả...
                  </td>
                </tr>
              ) : visibleRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={9}
                    className="py-10 text-center text-slate-500 border-b border-black/20"
                  >
                    Không có hồ sơ đổi trả nào phù hợp bộ lọc.
                  </td>
                </tr>
              ) : (
                visibleRows.map((item, idx) => {
                  const openUpward =
                    visibleRows.length > 2 && idx >= visibleRows.length - 2;
                  const isEditingRow = editingRecord?.id === item.id;
                  return (
                    <tr
                      key={item.id}
                      data-sync-row-id={item.id}
                      className={`transition-colors ${
                        isEditingRow ? 'bg-blue-50/40' : 'hover:bg-slate-50/80'
                      }`}
                    >
                      <td className="py-2.5 px-3 border-b border-r border-black/25 font-mono text-xs text-slate-600 tabular-nums text-center">
                        {(page - 1) * pageSize + idx + 1}
                      </td>
                      <td className="py-2.5 px-3 border-b border-r border-black/25 text-xs font-semibold text-slate-800 whitespace-nowrap">
                        {extractShortStaffName(item.ptCode) || '—'}
                      </td>
                      <td className="py-2.5 px-3 border-b border-r border-black/25 font-bold text-slate-900">
                        {item.supplierSystemName}
                      </td>
                      <td className="py-2.5 px-3 border-b border-r border-black/25 text-slate-900 whitespace-pre-line leading-snug">
                        {item.productSummary}
                      </td>
                      <td className="py-2.5 px-3 border-b border-r border-black/25 text-xs text-slate-700">
                        {item.returnMethod}
                      </td>
                      <td className="py-2.5 px-3 border-b border-r border-black/25 text-xs text-slate-700 max-w-[175px]">
                        {item.returnPolicy ? (
                          <div
                            tabIndex={0}
                            title={item.returnPolicy}
                            className="relative group/policy inline-block max-w-full align-middle focus:outline-none"
                          >
                            <span className="block max-w-[158px] truncate font-medium text-blue-800 bg-blue-50 border border-blue-200 rounded-md px-2 py-1 cursor-help">
                              {item.returnPolicy}
                            </span>
                            <div
                              role="tooltip"
                              className={`hidden group-hover/policy:block group-focus-within/policy:block absolute left-0 z-40 w-72 sm:w-80 rounded-lg border border-slate-700 bg-slate-900 text-white text-xs p-2.5 shadow-xl whitespace-pre-line leading-relaxed pointer-events-none ${
                                openUpward ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
                              }`}
                            >
                              <p className="text-[11px] font-semibold text-blue-300 mb-1">
                                Chính sách · {item.supplierSystemName}
                              </p>
                              <p className="text-white">{item.returnPolicy}</p>
                            </div>
                          </div>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 border-b border-r border-black/25">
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
                      <td className="py-2.5 px-3 border-b border-r border-black/25 font-mono text-xs tabular-nums text-slate-700 whitespace-nowrap">
                        {formatViDdMmYyyy(item.reportedDate)}
                      </td>
                      <td className="py-2.5 px-3 border-b border-black/25 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => startEditRecord(item)}
                            title="Điều chỉnh phiếu đổi trả"
                            aria-label="Điều chỉnh"
                            className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center ${
                              isEditingRow
                                ? 'border-blue-600 bg-blue-600 text-white'
                                : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                            }`}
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
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Portrait Vertical Cards */}
        <div
          className={`md:hidden divide-y divide-black/20 transition-opacity duration-150 ${
            refreshing ? 'opacity-80' : 'opacity-100'
          }`}
        >
          {loading && visibleRows.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-500">Đang tải hồ sơ đổi trả...</div>
          ) : visibleRows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Không có hồ sơ đổi trả nào phù hợp bộ lọc.
            </div>
          ) : (
            visibleRows.map((item, idx) => {
              const policyExpanded = expandedMobilePolicyIds.has(item.id);
              const isEditingRow = editingRecord?.id === item.id;
              return (
                <div
                  key={item.id}
                  data-sync-row-id={item.id}
                  className={`p-4 space-y-2.5 text-[15px] transition-colors ${
                    isEditingRow ? 'bg-blue-50/40' : ''
                  }`}
                >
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
                        className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center ${
                          isEditingRow
                            ? 'border-blue-600 bg-blue-600 text-white'
                            : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                        }`}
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

                  <div className="rounded-lg bg-slate-50 border border-black/20 overflow-hidden divide-y divide-black/15 text-sm">
                    <div className="px-3 py-1.5 flex items-center justify-between gap-2">
                      <span className="text-slate-500">Người PT:</span>
                      <span className="font-semibold text-slate-900">
                        {extractShortStaffName(item.ptCode) || '—'}
                      </span>
                    </div>
                    <div className="px-3 py-1.5 flex items-center justify-between gap-2">
                      <span className="text-slate-500">Hình thức:</span>
                      <span className="text-slate-800 text-right">{item.returnMethod || '—'}</span>
                    </div>
                    <div className="px-3 py-1.5 flex items-start justify-between gap-2">
                      <span className="text-slate-500 shrink-0">Chính sách đổi trả:</span>
                      {item.returnPolicy ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedMobilePolicyIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.id)) next.delete(item.id);
                              else next.add(item.id);
                              return next;
                            })
                          }
                          className={`text-blue-800 font-medium text-right max-w-[65%] ${
                            policyExpanded ? 'whitespace-pre-line' : 'truncate'
                          }`}
                          title="Chạm để xem đầy đủ chính sách đổi trả"
                        >
                          {item.returnPolicy}
                        </button>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </div>
                    <div className="px-3 py-1.5 flex items-center justify-between gap-2">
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
              );
            })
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

      {/* Modal: Create or Edit Return Record with Full Details */}
      {isFormModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          onClick={() => {
            if (!savingEdit) closeFormModal();
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="return-form-modal-title"
        >
          <form
            onSubmit={handleSave}
            onClick={(e) => e.stopPropagation()}
            className="bg-white border border-slate-200 rounded-xl max-w-2xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-xl"
          >
            {/* Modal Header */}
            <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  {editingRecord ? (
                    <Pencil className="h-4 w-4 text-blue-600 shrink-0" />
                  ) : (
                    <Plus className="h-4 w-4 text-blue-600 shrink-0" />
                  )}
                  <h3
                    id="return-form-modal-title"
                    className="text-base font-bold text-slate-900 truncate"
                  >
                    {editingRecord
                      ? 'Điều chỉnh phiếu đổi trả hàng hóa'
                      : 'Báo đổi trả hàng hóa mới'}
                  </h3>
                </div>
                <p className="mt-0.5 text-xs text-slate-500 truncate">
                  {editingRecord
                    ? `${editingRecord.supplierSystemName}${
                        editingRecord.reportedDate
                          ? ` · Báo ngày ${formatViDdMmYyyy(editingRecord.reportedDate)}`
                          : ''
                      }`
                    : 'Điền đầy đủ thông tin phiếu báo đổi trả nhà cung cấp'}
                </p>
              </div>
              <button
                type="button"
                disabled={savingEdit}
                onClick={closeFormModal}
                aria-label="Đóng cửa sổ"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 disabled:opacity-50 shrink-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-4">
              {form.supplierSystemName.trim() && (
                <div
                  className={`rounded-lg border px-3.5 py-2 text-xs leading-relaxed ${
                    formMatchedPolicy
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                      : 'border-slate-200 bg-slate-50 text-slate-600'
                  }`}
                >
                  <span className="font-semibold">Chính sách đổi trả NCC: </span>
                  <span className="whitespace-pre-line">
                    {formMatchedPolicy || 'Chưa có chính sách cho Tên NCC HT này trong Kho dữ liệu'}
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tên nhà cung cấp hệ thống (Tên NCC HT) *
                  </label>
                  <input
                    type="text"
                    required
                    autoFocus
                    list="return-supplier-suggestions-modal"
                    placeholder="Nhập hoặc chọn Tên NCC HT..."
                    value={form.supplierSystemName}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, supplierSystemName: e.target.value }))
                    }
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                  <datalist id="return-supplier-suggestions-modal">
                    {supplierSuggestions.map((s) => (
                      <option key={s} value={s} />
                    ))}
                  </datalist>
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Hàng đổi trả (tên hàng / số lượng / HSD) * (Enter để xuống dòng)
                  </label>
                  <textarea
                    rows={4}
                    required
                    placeholder={'VD: Canxi D3 x 5 hộp (HSD 08/2026)\nVitamin C x 2 hộp (HSD 09/2026)'}
                    value={form.productSummary}
                    onChange={(e) => setForm((p) => ({ ...p, productSummary: e.target.value }))}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white leading-snug resize-y focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Người PT phụ trách
                  </label>
                  {staffOptions.length > 0 ? (
                    <select
                      value={form.ptCode}
                      onChange={(e) => setForm((p) => ({ ...p, ptCode: e.target.value }))}
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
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
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Ngày báo đổi trả
                  </label>
                  <input
                    type="date"
                    value={form.reportedDate}
                    onChange={(e) => setForm((p) => ({ ...p, reportedDate: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Hình thức đổi trả
                  </label>
                  <input
                    type="text"
                    list="return-method-suggestions-modal"
                    placeholder="VD: Thu hồi trực tiếp tại CH / Đổi hàng mới / Trừ công nợ"
                    value={form.returnMethod}
                    onChange={(e) => setForm((p) => ({ ...p, returnMethod: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                  <datalist id="return-method-suggestions-modal">
                    <option value="Thu hồi trực tiếp tại CH" />
                    <option value="Đổi hàng date mới 1:1" />
                    <option value="Trừ công nợ hóa đơn sau" />
                    <option value="Gửi chuyển phát về NCC" />
                  </datalist>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tiến độ xử lý
                  </label>
                  <select
                    value={form.progress}
                    onChange={(e) => {
                      const nextProg = e.target.value as 'processing' | 'completed';
                      setForm((p) => ({
                        ...p,
                        progress: nextProg,
                        completedDate:
                          nextProg === 'completed' ? p.completedDate || todayStr : '',
                      }));
                    }}
                    className={`w-full min-h-[42px] px-3 py-2 text-sm font-semibold border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600 ${
                      form.progress === 'completed'
                        ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                        : 'bg-amber-50 border-amber-300 text-amber-800'
                    }`}
                  >
                    <option value="processing">Đang xử lý</option>
                    <option value="completed">Đã xử lý</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Ngày xử lý {form.progress === 'completed' ? '*' : ''}
                  </label>
                  <input
                    type="date"
                    disabled={form.progress !== 'completed'}
                    required={form.progress === 'completed'}
                    value={form.progress === 'completed' ? form.completedDate : ''}
                    onChange={(e) => setForm((p) => ({ ...p, completedDate: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                disabled={savingEdit}
                onClick={closeFormModal}
                className="min-h-[40px] px-4 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="min-h-[40px] px-5 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap"
              >
                {savingEdit
                  ? 'Đang lưu...'
                  : editingRecord
                    ? 'Cập nhật phiếu'
                    : 'Lưu phiếu đổi trả'}
              </button>
            </div>
          </form>
        </div>
      )}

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
              void loadAuxOptions(false);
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
