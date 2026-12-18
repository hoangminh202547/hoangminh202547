import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  Filter,
  Maximize2,
  Minimize2,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { appCache, useDebouncedValue } from '../../lib/cache';
import { useScrollAnchor } from '../../lib/useScrollAnchor';
import {
  buildColumnIndexResolver,
  downloadExpiryTemplate,
  exportExpiryToExcel,
  normalizeCellNumber,
  normalizeCellString,
  normalizeExcelDate,
  readExcelSheetRows,
} from '../../lib/excel';
import type { ExportOrientation } from '../../lib/media';
import type { StructuredExportSpec } from '../../lib/exportEngine';
import { formatViDate, formatYmd } from '../../lib/scheduleMeta';
import {
  emailToKey,
  extractNoticeMonthsFromPolicy,
  extractShortStaffName,
} from '../../lib/permissions';
import {
  createPromoProposal,
  subscribePromoProposals,
} from '../../lib/promoProposalFirestore';
import {
  buildExpiryPromoNoteTag,
  findMatchingPromoProposals,
  formatProposalDiscountLabel,
  formatProposalProductName,
  mergeExpiryPromoNote,
  normalizePromoCodeKey,
  stripExpiryPromoNoteTag,
  stripTrailingBadgeB,
} from '../../lib/promoUtils';
import {
  batchUpsertExpiryItems,
  deleteAllExpiryRecords,
  deleteExpiryBatch,
  fetchAllCatalogForCache,
  fetchAllExpiryForExport,
  fetchAllPoliciesForCache,
  fetchAuthorizedStaffOptions,
  fetchExpiryPage,
  fetchExpiryPtOptions,
  lookupActivePromotionRateByCode,
  lookupCatalogItemDirect,
  lookupPolicyBySupplierDirect,
  updateExpiryPromoNoteById,
  upsertExpiryItem,
  useScopedRealtime,
  type AuthorizedStaffOption,
} from '../../lib/supabaseOps';
import type {
  AuthenticatedUser,
  AuthorizedEmail,
  ExpiryTrackingItem,
  ProductCatalogItem,
  PromoProposalItem,
  SupplierPolicyItem,
} from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';
import { ExportPreviewModal, type ExportPreviewMode } from '../ExportPreviewModal';
import { ExportToolbar } from '../ExportToolbar';
import { PaginationBar } from '../PaginationBar';

interface ExpiryControlTabProps {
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

interface ExpiryAlertInfo {
  code: 'expired' | 'return_due' | 'soon' | 'ok';
  label: string;
  subLabel: string;
  cls: string;
  noticeDiffDays: number | null;
}

const TABLE_ZOOM_LEVELS = [55, 65, 75, 85, 100, 115, 130] as const;
type TableZoomLevel = (typeof TABLE_ZOOM_LEVELS)[number];

const TABLE_ZOOM_CLASS: Record<TableZoomLevel, string> = {
  55: '[zoom:0.55]',
  65: '[zoom:0.65]',
  75: '[zoom:0.75]',
  85: '[zoom:0.85]',
  100: '[zoom:1]',
  115: '[zoom:1.15]',
  130: '[zoom:1.3]',
};

interface PtSuggestionOption {
  shortName: string;
  shortFold: string;
  displayNames: string[];
  searchFold: string;
}

function normalizeLookupKey(value: string | undefined | null): string {
  return (value || '').trim().replace(/\s+/g, ' ').toLowerCase();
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

function dedupeRowsById(items: ExpiryTrackingItem[]): ExpiryTrackingItem[] {
  const seen = new Set<string>();
  const unique: ExpiryTrackingItem[] = [];
  for (const item of items) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

function formatPolicyDisplayText(pol: SupplierPolicyItem | null | undefined): string {
  if (!pol) return '';
  const text = pol.returnPolicy?.trim() || '';
  if (text) return text;
  return pol.warnMonthsBefore > 0 ? `Báo trước ${pol.warnMonthsBefore} tháng` : '';
}

function formatViDdMmYyyy(ms: number): string {
  const d = new Date(ms);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function getExpiryAlertStatus(
  expDate: string,
  warnMonthsBefore: number,
  returnPolicy = ''
): ExpiryAlertInfo {
  if (!expDate) {
    return {
      code: 'ok',
      label: 'Chưa rõ HSD',
      subLabel: '',
      cls: 'text-slate-500',
      noticeDiffDays: null,
    };
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const exp = new Date(`${expDate}T00:00:00`);
  if (Number.isNaN(exp.getTime())) {
    return {
      code: 'ok',
      label: 'HSD không hợp lệ',
      subLabel: '',
      cls: 'text-slate-500',
      noticeDiffDays: null,
    };
  }

  const diffDays = Math.ceil((exp.getTime() - today.getTime()) / 86_400_000);
  const noticeMonths = extractNoticeMonthsFromPolicy(returnPolicy, warnMonthsBefore);

  if (diffDays < 0) {
    const noticeDiffDays =
      noticeMonths > 0
        ? Math.ceil(
            (exp.getTime() - noticeMonths * 30 * 86_400_000 - today.getTime()) /
              86_400_000
          )
        : diffDays;
    return {
      code: 'expired',
      label: `Đã hết hạn (${Math.abs(diffDays)} ngày)`,
      subLabel:
        noticeMonths > 0 ? `Chính sách NCC báo trước ${noticeMonths} tháng` : '',
      cls: 'text-red-700 font-bold',
      noticeDiffDays,
    };
  }

  if (noticeMonths > 0) {
    const deadlineMs = exp.getTime() - noticeMonths * 30 * 86_400_000;
    const noticeDiffDays = Math.ceil((deadlineMs - today.getTime()) / 86_400_000);
    const deadlineLabel = formatViDdMmYyyy(deadlineMs);

    if (noticeDiffDays < 0) {
      return {
        code: 'return_due',
        label: `Quá hạn báo đổi trả NCC ${Math.abs(noticeDiffDays)} ngày`,
        subLabel: `Hạn báo: ${deadlineLabel} · Còn ${diffDays} ngày hết HSD (CS ${noticeMonths} tháng)`,
        cls: 'text-red-700 font-bold',
        noticeDiffDays,
      };
    }
    if (noticeDiffDays === 0) {
      return {
        code: 'return_due',
        label: `Hôm nay hạn báo đổi trả NCC`,
        subLabel: `Hạn báo: ${deadlineLabel} · Còn ${diffDays} ngày hết HSD (CS ${noticeMonths} tháng)`,
        cls: 'text-red-600 font-bold',
        noticeDiffDays: 0,
      };
    }
    if (noticeDiffDays <= 30) {
      return {
        code: 'return_due',
        label: `Còn ${noticeDiffDays} ngày báo đổi trả NCC`,
        subLabel: `Hạn báo: ${deadlineLabel} · Còn ${diffDays} ngày hết HSD (CS ${noticeMonths} tháng)`,
        cls: noticeDiffDays <= 14 ? 'text-red-600 font-bold' : 'text-amber-700 font-bold',
        noticeDiffDays,
      };
    }
    return {
      code: diffDays <= 45 ? 'soon' : 'ok',
      label: `Còn ${noticeDiffDays} ngày đến hạn báo NCC`,
      subLabel: `Hạn báo: ${deadlineLabel} · Còn ${diffDays} ngày hết HSD (CS ${noticeMonths} tháng)`,
      cls: 'text-emerald-700 font-medium',
      noticeDiffDays,
    };
  }

  if (diffDays <= 45) {
    return {
      code: 'soon',
      label: `Cận hạn (còn ${diffDays} ngày)`,
      subLabel: 'Chưa có mốc báo trước tháng của NCC',
      cls: 'text-amber-700 font-semibold',
      noticeDiffDays: null,
    };
  }

  return {
    code: 'ok',
    label: `Còn ${diffDays} ngày hết hạn`,
    subLabel: '',
    cls: 'text-emerald-700',
    noticeDiffDays: null,
  };
}

function compareReturnDueRows(a: ExpiryTrackingItem, b: ExpiryTrackingItem): number {
  const alertA = getExpiryAlertStatus(a.expDate, a.warnMonthsBefore, a.returnPolicy);
  const alertB = getExpiryAlertStatus(b.expDate, b.warnMonthsBefore, b.returnPolicy);
  const daysA = alertA.noticeDiffDays ?? Number.MAX_SAFE_INTEGER;
  const daysB = alertB.noticeDiffDays ?? Number.MAX_SAFE_INTEGER;
  if (daysA !== daysB) return daysA - daysB;
  if (a.expDate !== b.expDate) return a.expDate.localeCompare(b.expDate);
  return a.productCode.localeCompare(b.productCode, 'vi');
}

function resolveEffectiveItemStatus(item: {
  quantity: number;
  itemStatus: ExpiryTrackingItem['itemStatus'];
}): ExpiryTrackingItem['itemStatus'] {
  if (item.quantity <= 0) return 'out_of_stock';
  return item.itemStatus === 'out_of_stock' ? 'out_of_stock' : 'active';
}

export function ExpiryControlTab({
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
}: ExpiryControlTabProps) {
  const defaultShortPt = useMemo(
    () => extractShortStaffName(user.displayName, user.email),
    [user.displayName, user.email]
  );

  const [rows, setRows] = useState<ExpiryTrackingItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<20 | 50 | 100>(defaultPageSize);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const hasLoadedOnceRef = useRef(false);

  const [catalogCache, setCatalogCache] = useState<ProductCatalogItem[]>([]);
  const [policyCache, setPolicyCache] = useState<SupplierPolicyItem[]>([]);
  const [staffOptions, setStaffOptions] = useState<AuthorizedStaffOption[]>([]);
  const [tablePtCodes, setTablePtCodes] = useState<string[]>([]);

  // Modal Form & Filters
  const [formOpen, setFormOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const captureScrollAnchor = useScrollAnchor([rows, editingId], editingId);

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 380);
  const [ptFilter, setPtFilter] = useState('');
  const [ptComboOpen, setPtComboOpen] = useState(false);
  const debouncedPt = useDebouncedValue(ptFilter, 300);
  const [supplierFilter, setSupplierFilter] = useState('');
  const debouncedSup = useDebouncedValue(supplierFilter, 380);
  const [alertFilter, setAlertFilter] = useState<'ALL' | 'expired' | 'return_due' | 'soon'>('ALL');
  const [itemStatusFilter, setItemStatusFilter] = useState<'ALL' | 'active' | 'out_of_stock'>('active');

  // Form inputs (auto-filled from catalog + policy by Mã hàng / Tên NCC HT)
  const [productCode, setProductCode] = useState('');
  const [barcode, setBarcode] = useState('');
  const [productName, setProductName] = useState('');
  const [unit, setUnit] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [itemStatus, setItemStatus] = useState<ExpiryTrackingItem['itemStatus']>('active');
  const [supplierSystemName, setSupplierSystemName] = useState('');
  const [returnPolicy, setReturnPolicy] = useState('');
  const [warnMonthsBefore, setWarnMonthsBefore] = useState(0);
  const [mfgDate, setMfgDate] = useState('');
  const [expDate, setExpDate] = useState('');
  const [ptCode, setPtCode] = useState(defaultShortPt);
  const [note, setNote] = useState('');

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [expandedMobileIds, setExpandedMobileIds] = useState<Set<string>>(new Set());
  const [tableZoom, setTableZoom] = useState<TableZoomLevel>(100);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);
  const [updatingRowId, setUpdatingRowId] = useState<string | null>(null);

  const [lookupStatus, setLookupStatus] = useState<
    'idle' | 'searching' | 'found' | 'not_found'
  >('idle');
  const [lookupHint, setLookupHint] = useState('');
  const autoFilledFromLookupRef = useRef(false);
  const latestCodeInputRef = useRef('');
  const latestSupplierInputRef = useRef('');
  const codeLookupTimerRef = useRef<number | null>(null);
  const supplierLookupTimerRef = useRef<number | null>(null);
  const ptComboRef = useRef<HTMLDivElement | null>(null);
  const tableCardRef = useRef<HTMLDivElement | null>(null);
  const zoomIdleTimerRef = useRef<number | null>(null);
  const zoomLeaveTimerRef = useRef<number | null>(null);

  const [exportOrientation, setExportOrientation] =
    useState<ExportOrientation>('landscape');
  const [exporting, setExporting] = useState(false);
  const [previewState, setPreviewState] = useState<{
    open: boolean;
    mode: ExportPreviewMode;
    spec: StructuredExportSpec | null;
  }>({ open: false, mode: 'image', spec: null });

  // Linked Promo Proposal modal & live status tracking
  const [promoProposals, setPromoProposals] = useState<PromoProposalItem[]>([]);
  const [promoModalItem, setPromoModalItem] = useState<ExpiryTrackingItem | null>(null);
  const [promoSaving, setPromoSaving] = useState(false);
  const [promoLookupLoading, setPromoLookupLoading] = useState(false);
  const [promoConfirmDuplicate, setPromoConfirmDuplicate] = useState(false);
  const promoModalTokenRef = useRef(0);
  const [promoForm, setPromoForm] = useState({
    staffUid: user.uid,
    staffEmail: user.email,
    staffShortName: defaultShortPt,
    quantity: 1,
    oldDiscountRate: 0,
    isOldBuyOneGetOne: false,
    isParallelPromo: false,
    regularPrice: 0,
    reason: '',
  });

  const clearZoomTimers = useCallback(() => {
    if (zoomIdleTimerRef.current) {
      window.clearTimeout(zoomIdleTimerRef.current);
      zoomIdleTimerRef.current = null;
    }
    if (zoomLeaveTimerRef.current) {
      window.clearTimeout(zoomLeaveTimerRef.current);
      zoomLeaveTimerRef.current = null;
    }
  }, []);

  const scheduleZoomIdleReset = useCallback(() => {
    if (zoomIdleTimerRef.current) {
      window.clearTimeout(zoomIdleTimerRef.current);
      zoomIdleTimerRef.current = null;
    }
    if (tableZoom === 100 || editingId !== null) return;
    zoomIdleTimerRef.current = window.setTimeout(() => {
      setTableZoom(100);
    }, 12_000);
  }, [tableZoom, editingId]);

  useEffect(() => {
    clearZoomTimers();
    if (tableZoom === 100 || editingId !== null) return;

    scheduleZoomIdleReset();

    const handleDocPointerDown = (e: PointerEvent) => {
      if (tableCardRef.current && !tableCardRef.current.contains(e.target as Node)) {
        setTableZoom(100);
      }
    };
    const handleWindowBlur = () => {
      setTableZoom(100);
    };

    document.addEventListener('pointerdown', handleDocPointerDown);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      clearZoomTimers();
      document.removeEventListener('pointerdown', handleDocPointerDown);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [tableZoom, editingId, clearZoomTimers, scheduleZoomIdleReset]);

  const stepTableZoom = (direction: -1 | 1) => {
    const idx = TABLE_ZOOM_LEVELS.indexOf(tableZoom);
    const nextIdx = Math.min(
      TABLE_ZOOM_LEVELS.length - 1,
      Math.max(0, (idx === -1 ? 4 : idx) + direction)
    );
    setTableZoom(TABLE_ZOOM_LEVELS[nextIdx]);
  };

  const toggleMobileCardExpand = (id: string) => {
    setExpandedMobileIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  useEffect(() => {
    return () => {
      if (codeLookupTimerRef.current) window.clearTimeout(codeLookupTimerRef.current);
      if (supplierLookupTimerRef.current) window.clearTimeout(supplierLookupTimerRef.current);
      clearZoomTimers();
    };
  }, [clearZoomTimers]);

  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (ptComboRef.current && !ptComboRef.current.contains(event.target as Node)) {
        setPtComboOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const loadMasterCaches = useCallback(
    async (forceRefresh = false) => {
      if (!client) return;
      if (forceRefresh) {
        appCache.invalidatePrefix('catalog:');
        appCache.invalidatePrefix('policies:');
      }
      const [cats, pols, staff, ptCodes] = await Promise.all([
        fetchAllCatalogForCache(client),
        fetchAllPoliciesForCache(client),
        fetchAuthorizedStaffOptions(client, authorizedMembers),
        fetchExpiryPtOptions(client),
      ]);
      setCatalogCache(cats);
      setPolicyCache(pols);
      setStaffOptions(staff);
      setTablePtCodes(ptCodes);
    },
    [client, authorizedMembers]
  );

  useEffect(() => {
    void loadMasterCaches(false);
  }, [loadMasterCaches]);

  const ptSuggestionOptions = useMemo<PtSuggestionOption[]>(() => {
    const grouped = new Map<string, { shortName: string; displayNames: Set<string> }>();

    const register = (rawShort: string, rawDisplay?: string) => {
      const cleanShort = extractShortStaffName(rawShort) || rawShort.trim();
      const shortFold = normalizeSearchFold(cleanShort);
      if (!shortFold) return;

      let entry = grouped.get(shortFold);
      if (!entry) {
        entry = { shortName: cleanShort, displayNames: new Set() };
        grouped.set(shortFold, entry);
      }
      const cleanDisplay = (rawDisplay || '').trim().replace(/\s+/g, ' ');
      if (
        cleanDisplay &&
        normalizeSearchFold(cleanDisplay) !== shortFold
      ) {
        entry.displayNames.add(cleanDisplay);
      }
    };

    for (const s of staffOptions) {
      register(s.shortName, s.displayName);
    }
    for (const code of tablePtCodes) {
      register(code);
    }

    return Array.from(grouped.entries())
      .map(([shortFold, entry]) => {
        const displayNames = Array.from(entry.displayNames).sort((a, b) =>
          a.localeCompare(b, 'vi')
        );
        return {
          shortName: entry.shortName,
          shortFold,
          displayNames,
          searchFold: normalizeSearchFold([entry.shortName, ...displayNames].join(' ')),
        };
      })
      .sort((a, b) => a.shortName.localeCompare(b.shortName, 'vi'));
  }, [staffOptions, tablePtCodes]);

  const filteredPtSuggestions = useMemo(() => {
    const q = normalizeSearchFold(ptFilter);
    if (!q) return ptSuggestionOptions;
    return ptSuggestionOptions.filter((opt) => opt.searchFold.includes(q));
  }, [ptSuggestionOptions, ptFilter]);

  const ptMatchMeta = useMemo(() => {
    const knownShortFoldSet = new Set<string>();
    const shortFoldToCanonical = new Map<string, string>();
    const displayNameToShortFold = new Map<string, string>();

    for (const opt of ptSuggestionOptions) {
      knownShortFoldSet.add(opt.shortFold);
      shortFoldToCanonical.set(opt.shortFold, opt.shortName);
      for (const dn of opt.displayNames) {
        const dnFold = normalizeSearchFold(dn);
        if (dnFold && !displayNameToShortFold.has(dnFold)) {
          displayNameToShortFold.set(dnFold, opt.shortFold);
        }
      }
    }
    return { knownShortFoldSet, shortFoldToCanonical, displayNameToShortFold };
  }, [ptSuggestionOptions]);

  const resolveDbPtFilter = useCallback(
    (query: string): string => {
      const qFold = normalizeSearchFold(query);
      if (!qFold) return '';
      const exactShort = ptMatchMeta.shortFoldToCanonical.get(qFold);
      if (exactShort) return exactShort;
      const mappedFold = ptMatchMeta.displayNameToShortFold.get(qFold);
      if (mappedFold) {
        return ptMatchMeta.shortFoldToCanonical.get(mappedFold) || '';
      }
      const matchingOpts = ptSuggestionOptions.filter((opt) =>
        opt.searchFold.includes(qFold)
      );
      if (matchingOpts.length === 1) {
        return matchingOpts[0].shortName;
      }
      return '';
    },
    [ptMatchMeta, ptSuggestionOptions]
  );

  const matchesPtFilter = useCallback(
    (rowPtCode: string, query: string): boolean => {
      const qFold = normalizeSearchFold(query);
      if (!qFold) return true;

      const rowShortFold = normalizeSearchFold(extractShortStaffName(rowPtCode));
      const rowRawFold = normalizeSearchFold(rowPtCode);

      const exactTargetFold = ptMatchMeta.knownShortFoldSet.has(qFold)
        ? qFold
        : ptMatchMeta.displayNameToShortFold.get(qFold) || null;

      if (exactTargetFold) {
        return rowShortFold === exactTargetFold;
      }

      if (rowShortFold.includes(qFold) || rowRawFold.includes(qFold)) {
        return true;
      }

      return ptSuggestionOptions.some(
        (opt) => opt.shortFold === rowShortFold && opt.searchFold.includes(qFold)
      );
    },
    [ptMatchMeta, ptSuggestionOptions]
  );

  const lookupPolicyBySupplier = useCallback(
    (supName: string, prodName = ''): SupplierPolicyItem | null => {
      const supKey = normalizeLookupKey(supName);
      if (!supKey) return null;
      const prodKey = normalizeLookupKey(prodName);
      const matchesSup = (p: SupplierPolicyItem) =>
        normalizeLookupKey(p.supplierSystemName) === supKey ||
        normalizeLookupKey(p.supplierName) === supKey;

      if (prodKey) {
        const exactProd = policyCache.find(
          (p) => matchesSup(p) && normalizeLookupKey(p.productName) === prodKey
        );
        if (exactProd) return exactProd;
      }
      const isWildcardProduct = (name: string) => {
        const k = normalizeLookupKey(name);
        return !k || k === 'tất cả' || k === 'tat ca' || k === 'all' || k === '*';
      };
      return (
        policyCache.find((p) => matchesSup(p) && isWildcardProduct(p.productName)) ||
        policyCache.find(matchesSup) ||
        null
      );
    },
    [policyCache]
  );

  const catalogMaps = useMemo(() => {
    const byCode = new Map<string, ProductCatalogItem>();
    const byBarcode = new Map<string, ProductCatalogItem>();
    for (const c of catalogCache) {
      const ck = normalizeLookupKey(c.productCode);
      const bk = normalizeLookupKey(c.barcode);
      if (ck) byCode.set(ck, c);
      if (bk) byBarcode.set(bk, c);
    }
    return { byCode, byBarcode };
  }, [catalogCache]);

  const resolveCatalogAndPolicy = useCallback(
    (codeOrBarcode: string) => {
      const clean = normalizeLookupKey(codeOrBarcode);
      if (!clean) return null;
      const cat =
        catalogMaps.byCode.get(clean) || catalogMaps.byBarcode.get(clean);
      if (!cat) return null;

      const catSup = cat.supplierName.trim();
      const matchedPol = lookupPolicyBySupplier(catSup, cat.name);
      const supSys = catSup || matchedPol?.supplierSystemName?.trim() || '';
      const polText = formatPolicyDisplayText(matchedPol);
      const warnMonths = extractNoticeMonthsFromPolicy(
        polText,
        matchedPol?.warnMonthsBefore || 0
      );
      return {
        cat,
        matchedPol,
        supplierSystemName: supSys,
        returnPolicy: polText,
        warnMonthsBefore: warnMonths,
      };
    },
    [catalogMaps, lookupPolicyBySupplier]
  );

  const resolveLiveExpiryRow = useCallback(
    (item: ExpiryTrackingItem): ExpiryTrackingItem => {
      const codeKey = normalizeLookupKey(item.productCode);
      const barKey = normalizeLookupKey(item.barcode);
      const cat =
        (codeKey
          ? catalogCache.find((c) => normalizeLookupKey(c.productCode) === codeKey)
          : undefined) ||
        (barKey
          ? catalogCache.find(
              (c) => c.barcode && normalizeLookupKey(c.barcode) === barKey
            )
          : undefined);

      const effectiveSup =
        cat?.supplierName?.trim() || item.supplierSystemName.trim();
      const effectiveName = cat?.name?.trim() || item.productName.trim();
      const matchedPol = lookupPolicyBySupplier(effectiveSup, effectiveName);

      const finalSupplier =
        cat?.supplierName?.trim() ||
        matchedPol?.supplierSystemName?.trim() ||
        item.supplierSystemName;
      const finalPolicy = formatPolicyDisplayText(matchedPol) || item.returnPolicy;
      const finalWarnMonths = extractNoticeMonthsFromPolicy(
        finalPolicy,
        matchedPol?.warnMonthsBefore || item.warnMonthsBefore
      );

      return {
        ...item,
        productCode: cat?.productCode || item.productCode,
        barcode: cat?.barcode || item.barcode,
        productName: cat?.name || item.productName,
        unit: cat?.unit || item.unit,
        supplierSystemName: finalSupplier,
        returnPolicy: finalPolicy,
        warnMonthsBefore: finalWarnMonths,
      };
    },
    [catalogCache, lookupPolicyBySupplier]
  );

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
    const hasPtFilter = debouncedPt.trim().length > 0;
    if (alertFilter === 'ALL' && !hasPtFilter) {
      const res = await fetchExpiryPage(client, {
        page,
        pageSize,
        search: debouncedSearch,
        ptFilter: '',
        supplierFilter: debouncedSup,
        itemStatusFilter,
      });
      if (res.error) onNotify('error', res.error);
      else {
        captureScrollAnchor();
        hasLoadedOnceRef.current = true;
        setRows(dedupeRowsById(res.rows));
        setTotal(res.total);
        if (res.clampedPage && res.clampedPage !== page) {
          setPage(res.clampedPage);
        }
      }
    } else {
      const res = await fetchAllExpiryForExport(client, {
        search: debouncedSearch,
        ptFilter: resolveDbPtFilter(debouncedPt),
        supplierFilter: debouncedSup,
        itemStatusFilter,
      });
      if (res.error) {
        onNotify('error', res.error);
      } else {
        const filtered = dedupeRowsById(res.rows)
          .map((r) => resolveLiveExpiryRow(r))
          .filter((r) => {
            if (hasPtFilter && !matchesPtFilter(r.ptCode, debouncedPt)) {
              return false;
            }
            if (alertFilter !== 'ALL') {
              return (
                getExpiryAlertStatus(r.expDate, r.warnMonthsBefore, r.returnPolicy)
                  .code === alertFilter
              );
            }
            return true;
          });
        if (alertFilter === 'return_due') {
          filtered.sort(compareReturnDueRows);
        }
        const totalFiltered = filtered.length;
        const maxPage = Math.max(1, Math.ceil(totalFiltered / pageSize));
        const safePage = Math.min(Math.max(1, page), maxPage);
        const startIdx = (safePage - 1) * pageSize;
        captureScrollAnchor();
        hasLoadedOnceRef.current = true;
        setRows(filtered.slice(startIdx, startIdx + pageSize));
        setTotal(totalFiltered);
        if (safePage !== page) {
          setPage(safePage);
        }
      }
    }
    setLoading(false);
    setRefreshing(false);
  }, [
    client,
    page,
    pageSize,
    debouncedSearch,
    debouncedPt,
    debouncedSup,
    itemStatusFilter,
    alertFilter,
    resolveDbPtFilter,
    matchesPtFilter,
    resolveLiveExpiryRow,
    captureScrollAnchor,
    onNotify,
  ]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  useScopedRealtime(
    client,
    Boolean(client),
    ['expiry_tracking', 'product_catalog', 'supplier_policies'],
    () => {
      void loadMasterCaches(false);
      void loadRows();
    }
  );

  // Subscribe to Firestore promo proposals to show live approval status on linked expiry rows
  useEffect(() => {
    const unsub = subscribePromoProposals(
      (items) => {
        setPromoProposals(items);
      },
      (err) => {
        console.error('subscribePromoProposals error in ExpiryControlTab:', err);
      }
    );
    return () => unsub();
  }, []);

  const sortedPromoProposals = useMemo(() => {
    const recencyKey = (p: PromoProposalItem) =>
      p.createdAt || p.updatedAt || `${p.proposalDate || '9999-12-31'}T99:99:99.999Z`;
    return [...promoProposals].sort((a, b) => {
      const timeCmp = recencyKey(b).localeCompare(recencyKey(a));
      if (timeCmp !== 0) return timeCmp;
      return b.proposalDate.localeCompare(a.proposalDate);
    });
  }, [promoProposals]);

  const resolveLatestProposalForExpiry = useCallback(
    (item: ExpiryTrackingItem): PromoProposalItem | undefined => {
      const itemCodeKey = normalizePromoCodeKey(item.productCode);
      const itemExpDate = String(item.expDate || '').trim();
      let latestDirectOrMatch: PromoProposalItem | undefined;
      let latestApprovedMatch: PromoProposalItem | undefined;

      for (const p of sortedPromoProposals) {
        const isDirectLink = Boolean(p.sourceExpiryId && p.sourceExpiryId === item.id);
        const isCodeAndExpMatch = Boolean(
          !p.sourceExpiryId &&
            itemCodeKey &&
            itemExpDate &&
            normalizePromoCodeKey(p.productCode) === itemCodeKey &&
            String(p.expDate || '').trim() === itemExpDate
        );
        if (!isDirectLink && !isCodeAndExpMatch) continue;

        if (!latestDirectOrMatch) {
          latestDirectOrMatch = p;
        }
        if (p.status === 'approved' && !latestApprovedMatch) {
          latestApprovedMatch = p;
          break;
        }
      }

      if (latestDirectOrMatch?.sourceExpiryId === item.id) {
        return latestDirectOrMatch;
      }
      return latestApprovedMatch || latestDirectOrMatch;
    },
    [sortedPromoProposals]
  );

  const latestProposalByExpiryId = useMemo(() => {
    const map = new Map<string, PromoProposalItem>();
    for (const r of rows) {
      const latest = resolveLatestProposalForExpiry(r);
      if (latest) {
        map.set(r.id, latest);
      }
    }
    return map;
  }, [rows, resolveLatestProposalForExpiry]);

  const promoDuplicateMatches = useMemo(() => {
    if (!promoModalItem) return [];
    return findMatchingPromoProposals(promoProposals, {
      productCode: promoModalItem.productCode,
      expDate: promoModalItem.expDate,
      oldDiscountRate: promoForm.oldDiscountRate,
      isOldBuyOneGetOne: promoForm.isOldBuyOneGetOne,
      isParallelPromo: promoForm.isParallelPromo,
      proposalDate: formatYmd(new Date()),
      staffUid: promoForm.staffUid,
      staffEmail: promoForm.staffEmail,
      staffShortName: promoForm.staffShortName,
    });
  }, [
    promoModalItem,
    promoProposals,
    promoForm.oldDiscountRate,
    promoForm.isOldBuyOneGetOne,
    promoForm.isParallelPromo,
    promoForm.staffUid,
    promoForm.staffEmail,
    promoForm.staffShortName,
  ]);

  useEffect(() => {
    setPromoConfirmDuplicate(false);
  }, [
    promoModalItem?.id,
    promoForm.oldDiscountRate,
    promoForm.isOldBuyOneGetOne,
    promoForm.isParallelPromo,
  ]);

  const promoTotalRegularPrice = useMemo(
    () =>
      Math.max(1, Math.round(Number(promoForm.quantity) || 1)) *
      Math.max(0, Math.round(Number(promoForm.regularPrice) || 0)),
    [promoForm.quantity, promoForm.regularPrice]
  );

  const promoPreviewDisplayName = useMemo(
    () =>
      formatProposalProductName(
        stripTrailingBadgeB(promoModalItem?.productName || ''),
        promoForm.isParallelPromo
      ),
    [promoModalItem?.productName, promoForm.isParallelPromo]
  );

  const closePromoModal = useCallback(() => {
    if (promoSaving) return;
    promoModalTokenRef.current += 1;
    setPromoModalItem(null);
    setPromoLookupLoading(false);
    setPromoConfirmDuplicate(false);
  }, [promoSaving]);

  useEffect(() => {
    if (!promoModalItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !promoSaving) {
        closePromoModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [promoModalItem, promoSaving, closePromoModal]);

  const openPromoProposalModal = (rawItem: ExpiryTrackingItem) => {
    const item = resolveLiveExpiryRow(rawItem);
    const codeKey = normalizeLookupKey(item.productCode);
    const barKey = normalizeLookupKey(item.barcode);
    const matchedCat =
      (codeKey ? catalogMaps.byCode.get(codeKey) : undefined) ||
      (barKey ? catalogMaps.byBarcode.get(barKey) : undefined);

    const rowShortPt = extractShortStaffName(item.ptCode) || defaultShortPt;
    const matchedStaff =
      staffOptions.find(
        (s) => normalizeLookupKey(s.shortName) === normalizeLookupKey(rowShortPt)
      ) ||
      staffOptions.find(
        (s) => normalizeLookupKey(s.email) === normalizeLookupKey(user.email)
      );
    const resolvedEmail = matchedStaff?.email || user.email;
    const resolvedUid =
      normalizeLookupKey(resolvedEmail) === normalizeLookupKey(user.email)
        ? user.uid
        : resolvedEmail
          ? emailToKey(resolvedEmail)
          : user.uid;

    const existingProposal = resolveLatestProposalForExpiry(item);
    const initialQty = Math.max(1, Math.round(Number(item.quantity) || 1));
    const initialPrice =
      matchedCat && matchedCat.price > 0
        ? matchedCat.price
        : existingProposal?.regularPrice || 0;
    const initialOldBogo = Boolean(existingProposal?.isOldBuyOneGetOne);
    const initialOldRate = initialOldBogo ? 0 : existingProposal?.oldDiscountRate ?? 0;
    const initialParallel = existingProposal?.isParallelPromo ?? false;
    const todayYmd = formatYmd(new Date());

    const duplicateMatches = findMatchingPromoProposals(promoProposals, {
      productCode: item.productCode,
      expDate: item.expDate,
      oldDiscountRate: initialOldRate,
      isOldBuyOneGetOne: initialOldBogo,
      isParallelPromo: initialParallel,
      proposalDate: todayYmd,
      staffUid: resolvedUid,
      staffEmail: resolvedEmail,
      staffShortName: rowShortPt,
    });

    setPromoConfirmDuplicate(false);
    setPromoModalItem({
      ...item,
      barcode: matchedCat?.barcode || item.barcode,
      productName: matchedCat?.name || item.productName,
      unit: matchedCat?.unit || item.unit || 'Cái',
    });
    setPromoForm({
      staffUid: resolvedUid,
      staffEmail: resolvedEmail,
      staffShortName: rowShortPt,
      quantity: initialQty,
      oldDiscountRate: initialOldRate,
      isOldBuyOneGetOne: initialOldBogo,
      isParallelPromo: initialParallel,
      regularPrice: initialPrice,
      reason: item.expDate
        ? `Hàng cận date (HSD ${formatViDate(item.expDate)})`
        : 'Hàng cận date cần đẩy bán nhanh',
    });

    if (duplicateMatches.length > 0) {
      onNotify(
        'info',
        `Cảnh báo trùng lặp: Mã ${item.productCode}${item.expDate ? ` (HSD ${formatViDate(item.expDate)})` : ''} cùng tỷ lệ cũ, chế độ CTKM, ngày ${formatViDate(todayYmd)} và NV ${rowShortPt} đã có ${duplicateMatches.length} đề xuất trước đó.`
      );
    }

    if (!client) return;
    const token = promoModalTokenRef.current + 1;
    promoModalTokenRef.current = token;
    setPromoLookupLoading(true);
    void (async () => {
      try {
        const [directCat, activePromoRate] = await Promise.all([
          initialPrice > 0
            ? Promise.resolve(null)
            : lookupCatalogItemDirect(client, item.productCode || item.barcode),
          lookupActivePromotionRateByCode(client, item.productCode),
        ]);
        if (promoModalTokenRef.current !== token) return;

        if (directCat) {
          setCatalogCache((prev) =>
            prev.some((c) => c.id === directCat.id) ? prev : [...prev, directCat]
          );
          setPromoModalItem((prev) =>
            prev
              ? {
                  ...prev,
                  barcode: directCat.barcode || prev.barcode,
                  productName: directCat.name || prev.productName,
                  unit: directCat.unit || prev.unit,
                }
              : prev
          );
        }

        const nextOldBogo =
          activePromoRate !== null ? activePromoRate <= 0 : initialOldBogo;
        const nextOldRate =
          activePromoRate !== null
            ? activePromoRate <= 0
              ? 0
              : activePromoRate
            : initialOldRate;

        setPromoForm((prev) => ({
          ...prev,
          regularPrice:
            prev.regularPrice > 0
              ? prev.regularPrice
              : directCat?.price && directCat.price > 0
                ? directCat.price
                : prev.regularPrice,
          isOldBuyOneGetOne: nextOldBogo,
          oldDiscountRate: nextOldRate,
        }));

        if (activePromoRate !== null && duplicateMatches.length === 0) {
          const postLookupDupes = findMatchingPromoProposals(promoProposals, {
            productCode: item.productCode,
            expDate: item.expDate,
            oldDiscountRate: nextOldRate,
            isOldBuyOneGetOne: nextOldBogo,
            isParallelPromo: initialParallel,
            proposalDate: todayYmd,
            staffUid: resolvedUid,
            staffEmail: resolvedEmail,
            staffShortName: rowShortPt,
          });
          if (postLookupDupes.length > 0) {
            onNotify(
              'info',
              `Cảnh báo trùng lặp: Mã ${item.productCode}${item.expDate ? ` (HSD ${formatViDate(item.expDate)})` : ''} cùng tỷ lệ cũ, chế độ CTKM, ngày ${formatViDate(todayYmd)} và NV ${rowShortPt} đã có ${postLookupDupes.length} đề xuất trước đó.`
            );
          }
        }
      } finally {
        if (promoModalTokenRef.current === token) {
          setPromoLookupLoading(false);
        }
      }
    })();
  };

  const handleSubmitPromoProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!promoModalItem || promoSaving) return;

    const cleanCode = promoModalItem.productCode.trim();
    const cleanName = stripTrailingBadgeB(promoModalItem.productName) || cleanCode;
    const cleanReason = promoForm.reason.trim();
    if (!cleanCode) {
      onNotify('error', 'Thiếu Mã hàng để tạo đề xuất CTKM.');
      return;
    }
    if (!cleanReason) {
      onNotify('error', 'Vui lòng nhập Lý do chạy CTKM.');
      return;
    }
    if (promoDuplicateMatches.length > 0 && !promoConfirmDuplicate) {
      onNotify(
        'info',
        `Đề xuất mã ${cleanCode} bị trùng lặp (cùng Mã hàng, HSD, tỷ lệ cũ, chế độ CTKM, ngày gửi & nhân sự). Vui lòng tick xác nhận trùng lặp nếu vẫn muốn gửi.`
      );
      return;
    }

    const cleanQty = Math.max(1, Math.round(Number(promoForm.quantity) || 1));
    const isOldBogo = Boolean(promoForm.isOldBuyOneGetOne);
    const oldRate = isOldBogo
      ? 0
      : Math.max(0, Math.min(100, Number(promoForm.oldDiscountRate) || 0));
    const cleanPrice = Math.max(0, Math.round(Number(promoForm.regularPrice) || 0));

    setPromoSaving(true);
    try {
      const proposalId = await createPromoProposal({
        proposalDate: formatYmd(new Date()),
        staffUid: promoForm.staffUid || user.uid,
        staffEmail: promoForm.staffEmail || user.email,
        staffShortName: promoForm.staffShortName || defaultShortPt || 'NV',
        productCode: cleanCode,
        barcode: promoModalItem.barcode.trim(),
        productName: cleanName,
        isParallelPromo: Boolean(promoForm.isParallelPromo),
        unit: promoModalItem.unit.trim() || 'Cái',
        quantity: cleanQty,
        expDate: promoModalItem.expDate || '',
        oldDiscountRate: oldRate,
        isOldBuyOneGetOne: isOldBogo,
        newDiscountRate: 0,
        isBuyOneGetOne: false,
        regularPrice: cleanPrice,
        reason: cleanReason,
        status: 'pending',
        sourceExpiryId: promoModalItem.id,
        approvedBy: '',
        updatedBy: user.email,
      });

      if (client) {
        // Pending proposals must not appear as CTKM notes on Expiry Control until approved
        const noteRes = await updateExpiryPromoNoteById(
          client,
          promoModalItem.id,
          (curNote) => mergeExpiryPromoNote(curNote, 0, 'pending', '', false),
          user.email
        );
        if (!noteRes.error) {
          const updatedNote = noteRes.nextNote;
          if (typeof updatedNote === 'string') {
            setRows((prev) =>
              prev.map((r) =>
                r.id === promoModalItem.id ? { ...r, note: updatedNote } : r
              )
            );
          }
        } else {
          onNotify(
            'info',
            `Đã gửi đề xuất CTKM nhưng chưa cập nhật được ghi chú HSD: ${noteRes.error}`
          );
        }
      }

      const oldDiscountLabel = formatProposalDiscountLabel(oldRate, isOldBogo);
      captureScrollAnchor(promoModalItem.id);
      onNotify(
        'success',
        `Đã gửi đề xuất CTKM mã ${cleanCode} (TL cũ: ${oldDiscountLabel}) vào mục Chờ duyệt.`
      );
      onLogActivity(
        'create',
        proposalId,
        `Đề xuất CTKM từ HSD mã ${cleanCode} (SL ${cleanQty}, TL cũ: ${oldDiscountLabel})`
      );
      promoModalTokenRef.current += 1;
      setPromoModalItem(null);
      setPromoLookupLoading(false);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể gửi đề xuất CTKM.'
      );
    } finally {
      setPromoSaving(false);
    }
  };

  const resetForm = useCallback(() => {
    if (codeLookupTimerRef.current) window.clearTimeout(codeLookupTimerRef.current);
    if (supplierLookupTimerRef.current) window.clearTimeout(supplierLookupTimerRef.current);
    autoFilledFromLookupRef.current = false;
    latestCodeInputRef.current = '';
    latestSupplierInputRef.current = '';
    setLookupStatus('idle');
    setLookupHint('');
    setEditingId(null);
    setProductCode('');
    setBarcode('');
    setProductName('');
    setUnit('');
    setQuantity(1);
    setItemStatus('active');
    setSupplierSystemName('');
    setReturnPolicy('');
    setWarnMonthsBefore(0);
    setMfgDate('');
    setExpDate('');
    setPtCode(defaultShortPt);
    setNote('');
  }, [defaultShortPt]);

  const isFormModalOpen = formOpen || editingId !== null;

  const closeFormModal = useCallback(() => {
    resetForm();
    setFormOpen(false);
  }, [resetForm]);

  useEffect(() => {
    if (!isFormModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        closeFormModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFormModalOpen, saving, closeFormModal]);

  const startEditItem = (rawItem: ExpiryTrackingItem) => {
    if (codeLookupTimerRef.current) window.clearTimeout(codeLookupTimerRef.current);
    if (supplierLookupTimerRef.current) window.clearTimeout(supplierLookupTimerRef.current);
    const item = resolveLiveExpiryRow(rawItem);
    const qty = Math.max(0, Number(item.quantity ?? 1));
    autoFilledFromLookupRef.current = false;
    latestCodeInputRef.current = item.productCode;
    latestSupplierInputRef.current = item.supplierSystemName;
    setLookupStatus('idle');
    setLookupHint('');
    setFormOpen(false);
    setEditingId(item.id);
    setProductCode(item.productCode);
    setBarcode(item.barcode);
    setProductName(item.productName);
    setUnit(item.unit);
    setQuantity(qty);
    setItemStatus(qty <= 0 ? 'out_of_stock' : item.itemStatus || 'active');
    setSupplierSystemName(item.supplierSystemName);
    setReturnPolicy(item.returnPolicy);
    setWarnMonthsBefore(
      extractNoticeMonthsFromPolicy(item.returnPolicy, item.warnMonthsBefore)
    );
    setMfgDate(item.mfgDate);
    setExpDate(item.expDate);
    setPtCode(extractShortStaffName(item.ptCode) || defaultShortPt);
    setNote(item.note);
  };

  const applyCatalogAndPolicyMatch = useCallback(
    async (cat: ProductCatalogItem, rawCodeSnapshot: string) => {
      const catSup = cat.supplierName.trim();
      setBarcode(cat.barcode || '');
      setProductName(cat.name || '');
      setUnit(cat.unit || '');
      setSupplierSystemName(catSup);
      latestSupplierInputRef.current = catSup;
      autoFilledFromLookupRef.current = true;

      let matchedPol = lookupPolicyBySupplier(catSup, cat.name);
      if (!matchedPol && catSup && client) {
        setLookupStatus('found');
        setLookupHint(
          `Đã truy xuất "${cat.name}" · NCC: ${catSup} (đang tra chính sách đổi trả NCC...)`
        );
        matchedPol = await lookupPolicyBySupplierDirect(client, catSup, cat.name);
        if (latestCodeInputRef.current !== rawCodeSnapshot) return;
        if (matchedPol) {
          setPolicyCache((prev) =>
            prev.some((p) => p.id === matchedPol!.id) ? prev : [...prev, matchedPol!]
          );
        }
      }

      if (matchedPol) {
        const finalSup = catSup || matchedPol.supplierSystemName.trim();
        const polText = formatPolicyDisplayText(matchedPol);
        const warnM = extractNoticeMonthsFromPolicy(polText, matchedPol.warnMonthsBefore);
        setSupplierSystemName(finalSup);
        setReturnPolicy(polText);
        setWarnMonthsBefore(warnM);
        setLookupStatus('found');
        setLookupHint(
          `Đã truy xuất: ${cat.name} · NCC: ${finalSup}${polText ? ` · CS: ${polText}` : ''}`
        );
      } else {
        setReturnPolicy('');
        setWarnMonthsBefore(0);
        setLookupStatus('found');
        setLookupHint(
          catSup
            ? `Đã truy xuất: ${cat.name} · NCC: ${catSup} (chưa có chính sách đổi trả riêng trong kho)`
            : `Đã truy xuất: ${cat.name} (chưa có Tên NCC HT trong danh mục)`
        );
      }
    },
    [client, lookupPolicyBySupplier]
  );

  // Lookup catalog + supplier policy by Mã hàng or Barcode (cache first, Supabase direct fallback)
  const lookupMasterByCode = (rawCode: string) => {
    setProductCode(rawCode);
    latestCodeInputRef.current = rawCode;
    if (codeLookupTimerRef.current) {
      window.clearTimeout(codeLookupTimerRef.current);
      codeLookupTimerRef.current = null;
    }

    const clean = rawCode.trim();
    if (!clean) {
      if (!editingId && autoFilledFromLookupRef.current) {
        setBarcode('');
        setProductName('');
        setUnit('');
        setSupplierSystemName('');
        setReturnPolicy('');
        setWarnMonthsBefore(0);
        autoFilledFromLookupRef.current = false;
      }
      setLookupStatus('idle');
      setLookupHint('');
      return;
    }

    const resolved = resolveCatalogAndPolicy(rawCode);
    if (resolved) {
      // Normalize casing only when user typed productCode case-insensitively or barcode
      if (
        normalizeLookupKey(resolved.cat.productCode) === normalizeLookupKey(rawCode) &&
        resolved.cat.productCode !== rawCode
      ) {
        setProductCode(resolved.cat.productCode);
        latestCodeInputRef.current = resolved.cat.productCode;
      }
      void applyCatalogAndPolicyMatch(
        resolved.cat,
        normalizeLookupKey(resolved.cat.productCode) === normalizeLookupKey(rawCode)
          ? resolved.cat.productCode
          : rawCode
      );
      return;
    }

    if (!editingId && autoFilledFromLookupRef.current) {
      setBarcode('');
      setProductName('');
      setUnit('');
      setSupplierSystemName('');
      setReturnPolicy('');
      setWarnMonthsBefore(0);
      autoFilledFromLookupRef.current = false;
    }

    if (!client) return;
    setLookupStatus('searching');
    setLookupHint('Đang truy xuất từ Kho dữ liệu...');
    codeLookupTimerRef.current = window.setTimeout(() => {
      void (async () => {
        const directCat = await lookupCatalogItemDirect(client, clean);
        if (latestCodeInputRef.current !== rawCode) return;
        if (!directCat) {
          setLookupStatus('not_found');
          setLookupHint('Chưa tìm thấy mã này trong Danh mục hàng (có thể nhập thủ công).');
          return;
        }
        setCatalogCache((prev) =>
          prev.some((c) => c.id === directCat.id) ? prev : [...prev, directCat]
        );
        await applyCatalogAndPolicyMatch(directCat, rawCode);
      })();
    }, 220);
  };

  // Lookup supplier policy when Tên NCC HT changes directly (cache first, Supabase direct fallback)
  const handleSupplierInputChange = (rawSup: string) => {
    setSupplierSystemName(rawSup);
    latestSupplierInputRef.current = rawSup;
    if (supplierLookupTimerRef.current) {
      window.clearTimeout(supplierLookupTimerRef.current);
      supplierLookupTimerRef.current = null;
    }

    const cleanSup = rawSup.trim();
    if (!cleanSup) {
      if (!editingId) {
        setReturnPolicy('');
        setWarnMonthsBefore(0);
      }
      return;
    }

    const matchedPol = lookupPolicyBySupplier(rawSup, productName);
    if (matchedPol) {
      const polText = formatPolicyDisplayText(matchedPol);
      setReturnPolicy(polText);
      setWarnMonthsBefore(
        extractNoticeMonthsFromPolicy(polText, matchedPol.warnMonthsBefore)
      );
      return;
    }

    if (!client) return;
    supplierLookupTimerRef.current = window.setTimeout(() => {
      void (async () => {
        const directPol = await lookupPolicyBySupplierDirect(client, cleanSup, productName);
        if (latestSupplierInputRef.current !== rawSup) return;
        if (directPol) {
          setPolicyCache((prev) =>
            prev.some((p) => p.id === directPol.id) ? prev : [...prev, directPol]
          );
          const polText = formatPolicyDisplayText(directPol);
          setReturnPolicy(polText);
          setWarnMonthsBefore(
            extractNoticeMonthsFromPolicy(polText, directPol.warnMonthsBefore)
          );
        }
      })();
    }, 220);
  };

  // Auto-resolve if master caches finish loading after form input was already typed
  useEffect(() => {
    const isFormActive = formOpen || editingId !== null;
    if (!isFormActive || !productCode.trim()) return;
    if (productName.trim() && (returnPolicy.trim() || !supplierSystemName.trim())) return;
    const resolved = resolveCatalogAndPolicy(productCode);
    if (resolved) {
      if (!productName.trim()) {
        void applyCatalogAndPolicyMatch(resolved.cat, productCode);
      } else if (supplierSystemName.trim() && !returnPolicy.trim()) {
        const pol = lookupPolicyBySupplier(supplierSystemName, productName);
        if (pol) {
          const polText = formatPolicyDisplayText(pol);
          setReturnPolicy(polText);
          setWarnMonthsBefore(extractNoticeMonthsFromPolicy(polText, pol.warnMonthsBefore));
        }
      }
    }
  }, [
    formOpen,
    editingId,
    catalogCache,
    policyCache,
    productCode,
    productName,
    supplierSystemName,
    returnPolicy,
    resolveCatalogAndPolicy,
    applyCatalogAndPolicyMatch,
    lookupPolicyBySupplier,
  ]);

  const handleQuantityFormChange = (nextVal: number) => {
    const cleanQty = Math.max(0, Math.round(Number.isFinite(nextVal) ? nextVal : 0));
    setQuantity(cleanQty);
    if (cleanQty <= 0) {
      setItemStatus('out_of_stock');
    } else if (quantity === 0) {
      setItemStatus('active');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || saving) return;
    if (!productCode.trim() || !expDate) {
      onNotify('error', 'Nhập Mã hàng và Hạn sử dụng.');
      return;
    }
    const cleanQty = Math.max(0, Math.round(quantity));
    const finalStatus: ExpiryTrackingItem['itemStatus'] =
      cleanQty <= 0 ? 'out_of_stock' : itemStatus;
    const resolvedByCode = resolveCatalogAndPolicy(productCode);
    const finalBarcode = barcode.trim() || resolvedByCode?.cat.barcode || '';
    const finalProductName = productName.trim() || resolvedByCode?.cat.name || '';
    const finalUnit = unit.trim() || resolvedByCode?.cat.unit || '';
    const finalSupplier =
      supplierSystemName.trim() || resolvedByCode?.supplierSystemName || '';
    const matchedPolBySup = lookupPolicyBySupplier(finalSupplier, finalProductName);
    const finalReturnPolicy =
      returnPolicy.trim() ||
      matchedPolBySup?.returnPolicy?.trim() ||
      resolvedByCode?.returnPolicy ||
      '';
    const effectiveMonths = extractNoticeMonthsFromPolicy(
      finalReturnPolicy,
      warnMonthsBefore || matchedPolBySup?.warnMonthsBefore || resolvedByCode?.warnMonthsBefore || 0
    );
    const shortPt = extractShortStaffName(ptCode) || defaultShortPt;

    setSaving(true);
    try {
      const res = await upsertExpiryItem(client, {
        id: editingId || undefined,
        productCode: resolvedByCode?.cat.productCode || productCode,
        barcode: finalBarcode,
        productName: finalProductName,
        unit: finalUnit,
        quantity: cleanQty,
        itemStatus: finalStatus,
        supplierSystemName: finalSupplier,
        returnPolicy: finalReturnPolicy,
        warnMonthsBefore: effectiveMonths,
        mfgDate,
        expDate,
        ptCode: shortPt,
        note,
        updatedBy: user.email,
      });
      if (res.error) {
        onNotify('error', res.error);
        return;
      }
      onNotify(
        'success',
        editingId
          ? `Đã cập nhật thông tin HSD mã ${productCode}`
          : `Đã lưu hạn sử dụng cho mã ${productCode}`
      );
      onLogActivity(
        editingId ? 'update' : 'create',
        editingId || productCode,
        `${editingId ? 'Điều chỉnh' : 'Thêm mới'} HSD ${productCode} (SL ${cleanQty}, ${
          finalStatus === 'out_of_stock' ? 'Hết' : 'Đang KD'
        }, HSD ${formatViDate(expDate)})`
      );
      captureScrollAnchor(editingId);
      closeFormModal();
      void loadRows();
      if (client) {
        void fetchExpiryPtOptions(client).then(setTablePtCodes);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleInlineStatusChange = async (
    item: ExpiryTrackingItem,
    nextStatus: ExpiryTrackingItem['itemStatus']
  ) => {
    if (!client) return;
    const effectiveStatus: ExpiryTrackingItem['itemStatus'] =
      item.quantity <= 0 ? 'out_of_stock' : nextStatus;

    setUpdatingRowId(item.id);
    setRows((prev) =>
      prev.map((r) => (r.id === item.id ? { ...r, itemStatus: effectiveStatus } : r))
    );

    const res = await upsertExpiryItem(client, {
      ...item,
      itemStatus: effectiveStatus,
      updatedBy: user.email,
    });
    setUpdatingRowId(null);

    if (res.error) {
      onNotify('error', res.error);
      void loadRows();
      return;
    }
    onLogActivity(
      'update',
      item.id,
      `Cập nhật trạng thái ${item.productCode}: ${
        effectiveStatus === 'out_of_stock' ? 'Hết' : 'Đang KD'
      }`
    );
  };

  // Supports minimal 5-col template (STT, Mã hàng, NSX, HSD, Người PT) AND full sheets
  const handleImportExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !client) return;
    try {
      const sheet = await readExcelSheetRows(file);
      if (sheet.length <= 1) {
        onNotify('error', 'File Excel không có dòng dữ liệu.');
        return;
      }

      const headerRow = sheet[0];
      const isMinimal6Col = headerRow.length === 6;
      const isMinimalSheet = headerRow.length <= 6;
      const col = buildColumnIndexResolver(headerRow);

      const idxCode = col([/ma hang|product.?code/i, /^ma$/i], isMinimalSheet ? 1 : 2);
      const idxMfg = col([/^nsx$|ngay san xuat|mfg/i], isMinimalSheet ? 2 : 6);
      const idxExp = col([/^hsd$|han su dung|exp/i], isMinimalSheet ? 3 : 7);
      const idxQty = col([/so luong|^sl$/i], isMinimal6Col ? 4 : -1);
      const idxPt = col(
        [/nguoi pt|pt.?code|phu trach/i],
        isMinimal6Col ? 5 : isMinimalSheet ? 4 : 10
      );

      const idxSup = col([/ten ncc ht|ncc ht|nha cung cap/i], -1);
      const idxBar = col([/ma vach|barcode/i], -1);
      const idxName = col([/ten hang|san pham/i], -1);
      const idxUnit = col([/dvt|don vi/i], -1);
      const idxPol = col([/doi tra sp|chinh sach/i], -1);
      const idxNote = col([/ghi chu|note/i], -1);

      const toSave: Array<Omit<ExpiryTrackingItem, 'id' | 'createdAt' | 'updatedAt'>> = [];

      for (const r of sheet.slice(1)) {
        const rawCode = normalizeCellString(r[idxCode]);
        const exp = normalizeExcelDate(r[idxExp]);
        if (!rawCode || !exp) continue;

        const mfg = idxMfg >= 0 ? normalizeExcelDate(r[idxMfg]) : '';
        const rawPt = idxPt >= 0 ? normalizeCellString(r[idxPt]) : '';
        const shortPt = extractShortStaffName(rawPt) || defaultShortPt;

        const resolved = resolveCatalogAndPolicy(rawCode);
        const supInput = idxSup >= 0 ? normalizeCellString(r[idxSup]) : '';
        const barInput = idxBar >= 0 ? normalizeCellString(r[idxBar]) : '';
        const nameInput = idxName >= 0 ? normalizeCellString(r[idxName]) : '';
        const unitInput = idxUnit >= 0 ? normalizeCellString(r[idxUnit]) : '';
        const qtyInput =
          idxQty >= 0 ? Math.max(0, Math.round(normalizeCellNumber(r[idxQty], 1))) : 1;
        const polInput = idxPol >= 0 ? normalizeCellString(r[idxPol]) : '';
        const noteInput = idxNote >= 0 ? normalizeCellString(r[idxNote]) : '';

        const finalSup = resolved?.supplierSystemName || supInput;
        const finalName = resolved?.cat.name || nameInput;
        const matchedPolBySup = finalSup
          ? lookupPolicyBySupplier(finalSup, finalName)
          : null;
        const finalPolicy =
          resolved?.returnPolicy || matchedPolBySup?.returnPolicy || polInput || '';
        const finalNoticeMonths = extractNoticeMonthsFromPolicy(
          finalPolicy,
          resolved?.warnMonthsBefore || matchedPolBySup?.warnMonthsBefore || 0
        );

        toSave.push({
          productCode: resolved?.cat.productCode || rawCode,
          barcode: resolved?.cat.barcode || barInput,
          productName: finalName,
          unit: resolved?.cat.unit || unitInput,
          quantity: qtyInput,
          itemStatus: qtyInput <= 0 ? 'out_of_stock' : 'active',
          supplierSystemName: finalSup,
          returnPolicy: finalPolicy,
          warnMonthsBefore: finalNoticeMonths,
          mfgDate: mfg,
          expDate: exp,
          ptCode: shortPt,
          note: noteInput,
          updatedBy: user.email,
        });
      }

      if (toSave.length === 0) {
        onNotify('error', 'Không tìm thấy dòng hợp lệ (cần ít nhất Mã hàng và HSD).');
        return;
      }

      const batchRes = await batchUpsertExpiryItems(client, toSave);
      if (batchRes.error) {
        onNotify('error', batchRes.error);
        return;
      }
      onNotify(
        'success',
        `Đã import ${batchRes.saved} dòng HSD (tự truy xuất NCC, mã vạch, tên hàng, ĐVT & chính sách từ Kho dữ liệu).`
      );
      onLogActivity('update', 'expiry_import', `Import Excel HSD (${batchRes.saved} dòng)`);
      void loadRows();
      if (client) {
        void fetchExpiryPtOptions(client).then(setTablePtCodes);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lỗi import Excel HSD.');
    }
  };

  const visibleRows = useMemo(
    () => rows.map((r) => resolveLiveExpiryRow(r)),
    [rows, resolveLiveExpiryRow]
  );

  const handleFullExport = async (format: 'png' | 'pdf' | 'excel') => {
    if (!client) return;
    if (format === 'png' && !canExportImage) return;
    if (format === 'pdf' && !canExportPdf) return;
    if (format === 'excel' && !canExportExcel) return;

    setExporting(true);
    try {
      const hasPtFilter = debouncedPt.trim().length > 0;
      const res = await fetchAllExpiryForExport(client, {
        search: debouncedSearch,
        ptFilter: resolveDbPtFilter(debouncedPt),
        supplierFilter: debouncedSup,
        itemStatusFilter,
      });
      if (res.error) {
        onNotify('error', res.error);
        return;
      }
      const enrichedRows = dedupeRowsById(res.rows)
        .map((r) => resolveLiveExpiryRow(r))
        .filter((r) => !hasPtFilter || matchesPtFilter(r.ptCode, debouncedPt));
      const filteredExportRows =
        alertFilter === 'ALL'
          ? enrichedRows
          : enrichedRows.filter(
              (r) =>
                getExpiryAlertStatus(r.expDate, r.warnMonthsBefore, r.returnPolicy).code ===
                alertFilter
            );
      if (alertFilter === 'return_due') {
        filteredExportRows.sort(compareReturnDueRows);
      }

      if (filteredExportRows.length === 0) {
        onNotify('info', 'Không có dữ liệu hạn sử dụng phù hợp bộ lọc để xuất.');
        return;
      }

      const normalizedExportRows = filteredExportRows.map((r) => {
        const latestProp = resolveLatestProposalForExpiry(r);
        const baseNote = stripExpiryPromoNoteTag(r.note);
        const approvedTag =
          latestProp?.status === 'approved'
            ? buildExpiryPromoNoteTag(
                latestProp.newDiscountRate,
                'approved',
                '',
                latestProp.isBuyOneGetOne
              )
            : '';
        return {
          ...r,
          note: [baseNote, approvedTag].filter(Boolean).join(' · '),
        };
      });

      if (format === 'excel') {
        const f = await exportExpiryToExcel(normalizedExportRows, exportOrientation);
        onNotify('success', `Đã xuất ${f} (${normalizedExportRows.length} dòng)`);
        onLogActivity('export', f, `Xuất Excel HSD (${normalizedExportRows.length} dòng)`);
        return;
      }

      let expiredCount = 0;
      let returnDueCount = 0;
      let activeCount = 0;

      const exportRows: StructuredExportSpec['rows'] = normalizedExportRows.map((r, idx) => {
        const alert = getExpiryAlertStatus(r.expDate, r.warnMonthsBefore, r.returnPolicy);
        const effStatus = resolveEffectiveItemStatus(r);
        if (alert.code === 'expired') expiredCount += 1;
        else if (alert.code === 'return_due') returnDueCount += 1;
        if (effStatus === 'active') activeCount += 1;

        const rowTone =
          alert.code === 'expired'
            ? 'alert'
            : alert.code === 'return_due' || alert.code === 'soon'
              ? 'warn'
              : effStatus === 'out_of_stock'
                ? 'muted'
                : 'default';

        return {
          meta: {
            tone: rowTone,
            mobileTitle: `${r.productCode} · ${r.productName || 'Sản phẩm'}`,
            badge:
              alert.code === 'expired'
                ? { label: 'Đã hết hạn', tone: 'red' }
                : alert.code === 'return_due'
                  ? { label: 'Cảnh báo NCC', tone: 'amber' }
                  : effStatus === 'out_of_stock'
                    ? { label: 'Hết', tone: 'slate' }
                    : { label: 'Đang KD', tone: 'emerald' },
          },
          cells: [
            idx + 1,
            r.supplierSystemName || '—',
            {
              text: r.productCode,
              subText: r.barcode || undefined,
            },
            r.productName || '—',
            r.unit || '—',
            r.quantity,
            {
              text: '',
              badge:
                effStatus === 'out_of_stock'
                  ? { label: 'Hết', tone: 'red' }
                  : { label: 'Đang KD', tone: 'emerald' },
            },
            formatViDate(r.mfgDate),
            formatViDate(r.expDate),
            r.returnPolicy || '—',
            {
              text: alert.label,
              textTone:
                alert.code === 'expired'
                  ? 'danger'
                  : alert.code === 'return_due' || alert.code === 'soon'
                    ? 'warn'
                    : 'success',
              subText:
                [alert.subLabel, r.note ? `Ghi chú: ${r.note}` : '']
                  .filter(Boolean)
                  .join(' · ') || undefined,
            },
            extractShortStaffName(r.ptCode) || '—',
          ],
        };
      });

      const statusLabel =
        itemStatusFilter === 'active'
          ? 'Đang KD'
          : itemStatusFilter === 'out_of_stock'
            ? 'Hết'
            : 'Tất cả trạng thái';

      const spec: StructuredExportSpec = {
        title: 'KIỂM SOÁT HẠN SỬ DỤNG',
        subtitle: `Trạng thái: ${statusLabel} · Sắp xếp gần hạn nhất · ${filteredExportRows.length} dòng theo bộ lọc`,
        fileBaseName: 'kiem-soat-hsd',
        summaryChips: [
          { label: 'Tổng mặt hàng', value: String(filteredExportRows.length), tone: 'blue' },
          { label: 'Đang KD', value: String(activeCount), tone: 'emerald' },
          { label: 'Cần báo NCC', value: String(returnDueCount), tone: 'amber' },
          { label: 'Đã hết hạn', value: String(expiredCount), tone: 'red' },
        ],
        columns: [
          { header: 'STT', width: 38, align: 'center' },
          { header: 'Tên NCC HT', width: 105 },
          { header: 'Mã hàng', width: 92 },
          { header: 'Tên hàng', width: 170 },
          { header: 'ĐVT', width: 48 },
          { header: 'SL', width: 44, align: 'right' },
          { header: 'Trạng thái', width: 76, align: 'center' },
          { header: 'NSX', width: 78 },
          { header: 'HSD', width: 78 },
          { header: 'Đổi trả SP', width: 112 },
          { header: 'Cảnh báo báo NCC & Ghi chú', width: 185 },
          { header: 'Người PT', width: 72 },
        ],
        rows: exportRows,
        footerNote: `Kiểm soát HSD · ${filteredExportRows.length} mặt hàng`,
      };

      setPreviewState({
        open: true,
        mode: format === 'png' ? 'image' : 'pdf',
        spec,
      });
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xuất dữ liệu kiểm soát HSD.'
      );
    } finally {
      setExporting(false);
    }
  };

  const hasCustomPtOption = Boolean(
    ptCode && !staffOptions.some((s) => s.shortName.toLowerCase() === ptCode.toLowerCase())
  );
  const canShowAnyExport =
    canExport && (canExportImage || canExportPdf || canExportExcel);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                resetForm();
                setFormOpen(true);
                if (catalogCache.length === 0) void loadMasterCaches(false);
              }}
              className="min-h-[40px] px-3.5 py-2 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 inline-flex items-center gap-1.5"
            >
              <Plus className="h-4 w-4" />
              <span>Nhập hàng cận date</span>
            </button>

            <select
              value={itemStatusFilter}
              onChange={(e) => {
                setItemStatusFilter(e.target.value as typeof itemStatusFilter);
                setPage(1);
              }}
              aria-label="Lọc trạng thái kinh doanh"
              className="min-h-[40px] px-3 py-1.5 text-xs sm:text-sm font-medium border border-slate-300 rounded-lg bg-white text-slate-800"
            >
              <option value="active">Đang KD</option>
              <option value="out_of_stock">Hết hàng</option>
              <option value="ALL">Mọi trạng thái mã</option>
            </select>

            <button
              type="button"
              onClick={() => setFiltersOpen((v) => !v)}
              className={`min-h-[40px] px-3 py-2 rounded-lg border text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 ${
                filtersOpen || search || ptFilter || supplierFilter || alertFilter !== 'ALL'
                  ? 'border-blue-300 bg-blue-50 text-blue-700'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Filter className="h-3.5 w-3.5" />
              <span>Bộ lọc</span>
            </button>

            <button
              type="button"
              onClick={() =>
                void downloadExpiryTemplate(staffOptions.map((s) => s.shortName))
              }
              className="min-h-[40px] px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Mẫu Excel</span>
            </button>

            <label className="min-h-[40px] px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5 cursor-pointer">
              <Upload className="h-3.5 w-3.5 text-blue-600" />
              <span>Import Excel</span>
              <input type="file" accept=".xlsx" onChange={handleImportExcel} className="hidden" />
            </label>

            {canDelete && (
              <button
                type="button"
                disabled={deletingAll || loading || total === 0}
                onClick={() => setConfirmDeleteAll(true)}
                className="min-h-[40px] px-3 py-2 rounded-lg border border-red-200 bg-red-50 text-red-700 text-xs sm:text-sm font-medium hover:bg-red-100 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1.5"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{deletingAll ? 'Đang xóa...' : 'Xóa toàn bộ'}</span>
              </button>
            )}
          </div>

          {canShowAnyExport && (
            <ExportToolbar
              orientation={exportOrientation}
              onChangeOrientation={setExportOrientation}
              onExportPng={canExportImage ? () => void handleFullExport('png') : undefined}
              onExportPdf={canExportPdf ? () => void handleFullExport('pdf') : undefined}
              onExportExcel={canExportExcel ? () => void handleFullExport('excel') : undefined}
              busy={exporting}
              compact
            />
          )}
        </div>

        {/* Collapsible Filters */}
        {filtersOpen && (
          <div className="pt-3 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="relative">
              <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
                placeholder="Mã hàng, mã vạch, tên hàng..."
                className="w-full min-h-[40px] pl-9 pr-3 py-1.5 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <input
              type="text"
              value={supplierFilter}
              onChange={(e) => {
                setSupplierFilter(e.target.value);
                setPage(1);
              }}
              placeholder="Lọc Tên NCC HT..."
              className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
            />
            <div ref={ptComboRef} className="relative">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={ptFilter}
                onFocus={() => setPtComboOpen(true)}
                onClick={() => setPtComboOpen(true)}
                onChange={(e) => {
                  setPtFilter(e.target.value);
                  setPtComboOpen(true);
                  setPage(1);
                }}
                placeholder="Tìm / chọn Người PT..."
                aria-label="Lọc theo Người PT"
                className="w-full min-h-[40px] pl-8 pr-14 py-1.5 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                {ptFilter && (
                  <button
                    type="button"
                    onClick={() => {
                      setPtFilter('');
                      setPage(1);
                      setPtComboOpen(true);
                    }}
                    aria-label="Xóa lọc Người PT"
                    className="p-1 rounded text-slate-400 hover:text-slate-700"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setPtComboOpen((v) => !v)}
                  aria-label="Mở danh sách Người PT"
                  className="p-1 rounded text-slate-400 hover:text-slate-700"
                >
                  <ChevronDown className="h-4 w-4" />
                </button>
              </div>

              {ptComboOpen && (
                <div className="absolute left-0 right-0 top-full mt-1 z-30 max-h-60 overflow-y-auto bg-white border border-slate-200 rounded-lg shadow-lg py-1">
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setPtFilter('');
                      setPage(1);
                      setPtComboOpen(false);
                    }}
                    className={`w-full text-left px-3 py-2 text-xs sm:text-sm hover:bg-blue-50 ${
                      !ptFilter
                        ? 'font-semibold text-blue-700 bg-blue-50/70'
                        : 'text-slate-600'
                    }`}
                  >
                    Tất cả Người PT ({ptSuggestionOptions.length})
                  </button>
                  {filteredPtSuggestions.length === 0 ? (
                    <div className="px-3 py-2 text-xs text-slate-500">
                      Không có Người PT phù hợp
                    </div>
                  ) : (
                    filteredPtSuggestions.map((opt) => (
                      <button
                        key={opt.shortFold}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setPtFilter(opt.shortName);
                          setPage(1);
                          setPtComboOpen(false);
                        }}
                        className={`w-full text-left px-3 py-2 text-xs sm:text-sm hover:bg-blue-50 flex items-center justify-between gap-2 ${
                          normalizeSearchFold(ptFilter) === opt.shortFold
                            ? 'font-semibold text-blue-700 bg-blue-50/70'
                            : 'text-slate-800'
                        }`}
                      >
                        <span className="truncate">{opt.shortName}</span>
                        {opt.displayNames.length > 0 && (
                          <span className="text-[11px] text-slate-500 truncate max-w-[58%]">
                            {opt.displayNames.join(', ')}
                          </span>
                        )}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            <select
              value={itemStatusFilter}
              onChange={(e) => {
                setItemStatusFilter(e.target.value as typeof itemStatusFilter);
                setPage(1);
              }}
              className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="ALL">Mọi trạng thái mã</option>
              <option value="active">Đang KD</option>
              <option value="out_of_stock">Hết</option>
            </select>
            <select
              value={alertFilter}
              onChange={(e) => {
                setAlertFilter(e.target.value as typeof alertFilter);
                setPage(1);
              }}
              className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="ALL">Mọi cảnh báo HSD</option>
              <option value="expired">Đã hết hạn</option>
              <option value="return_due">Cảnh báo đổi trả NCC (Quá hạn → gần → xa)</option>
              <option value="soon">Cận hạn (≤ 45 ngày)</option>
            </select>
          </div>
        )}

      </div>

      {/* Data Table & Mobile Portrait Cards */}
      <div
        ref={tableCardRef}
        onMouseEnter={() => {
          if (zoomLeaveTimerRef.current) {
            window.clearTimeout(zoomLeaveTimerRef.current);
            zoomLeaveTimerRef.current = null;
          }
          scheduleZoomIdleReset();
        }}
        onMouseLeave={() => {
          if (tableZoom === 100 || editingId !== null || formOpen) return;
          if (zoomLeaveTimerRef.current) window.clearTimeout(zoomLeaveTimerRef.current);
          zoomLeaveTimerRef.current = window.setTimeout(() => {
            setTableZoom(100);
          }, 2200);
        }}
        onPointerDown={() => scheduleZoomIdleReset()}
        onTouchStart={() => scheduleZoomIdleReset()}
        onWheel={() => scheduleZoomIdleReset()}
        onKeyDown={() => scheduleZoomIdleReset()}
        className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        {/* Table View & Zoom Bar */}
        <div className="px-3.5 py-2.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span className="font-semibold text-slate-800">
              Hiển thị {visibleRows.length}/{total.toLocaleString('vi-VN')} mã hàng
            </span>
            {alertFilter === 'return_due' && (
              <span className="px-2 py-0.5 rounded border border-amber-300 bg-amber-50 text-amber-800 font-medium">
                Sắp xếp: Quá hạn đổi trả NCC → Báo trước gần tới xa
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {tableZoom !== 100 && (
              <span className="text-[11px] text-blue-700 font-medium hidden sm:inline">
                Tự về 100% khi ngừng thao tác
              </span>
            )}
            <div className="inline-flex items-center rounded-lg border border-slate-300 bg-white overflow-hidden">
              <button
                type="button"
                disabled={tableZoom <= TABLE_ZOOM_LEVELS[0]}
                onClick={() => stepTableZoom(-1)}
                title="Thu nhỏ bảng"
                aria-label="Thu nhỏ bảng"
                className="h-8 w-8 flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-40 border-r border-slate-200"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setTableZoom(100)}
                title="Đặt lại kích cỡ mặc định 100%"
                className="h-8 px-2.5 text-xs font-mono font-bold tabular-nums text-slate-800 hover:bg-slate-50"
              >
                {tableZoom}%
              </button>
              <button
                type="button"
                disabled={tableZoom >= TABLE_ZOOM_LEVELS[TABLE_ZOOM_LEVELS.length - 1]}
                onClick={() => stepTableZoom(1)}
                title="Phóng to bảng"
                aria-label="Phóng to bảng"
                className="h-8 w-8 flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-40 border-l border-slate-200"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setTableZoom((z) => (z === 100 ? 65 : 100))}
              className={`h-8 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1 transition-colors ${
                tableZoom !== 100
                  ? 'border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
              title={tableZoom === 100 ? 'Thu nhỏ để xem toàn bảng' : 'Trở lại kích cỡ mặc định'}
            >
              {tableZoom !== 100 ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5" />
                  <span>Mặc định</span>
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Xem toàn bảng</span>
                  <span className="sm:hidden">Thu gọn</span>
                </>
              )}
            </button>

            {tableZoom !== 100 && (
              <button
                type="button"
                onClick={() => setTableZoom(100)}
                aria-label="Khôi phục kích cỡ 100%"
                title="Khôi phục kích cỡ 100%"
                className="h-8 w-8 rounded-lg border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 inline-flex items-center justify-center"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {canDelete && selectedIds.size > 0 && (
          <div className="px-4 py-2.5 bg-red-50 border-b border-red-200 flex items-center justify-between">
            <span className="text-xs sm:text-sm font-medium text-red-800">
              Đã chọn {selectedIds.size} dòng hạn sử dụng
            </span>
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-medium inline-flex items-center gap-1"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Xóa đã chọn</span>
            </button>
          </div>
        )}

        {/* Desktop Table */}
        <div
          onScroll={() => scheduleZoomIdleReset()}
          className="hidden md:block overflow-x-auto"
        >
          <div className={`${TABLE_ZOOM_CLASS[tableZoom]} transition-all duration-200 origin-top-left`}>
            <table className="w-full min-w-[1220px] text-left border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                  {canDelete && <th className="py-3 px-3 w-10" />}
                  <th className="py-3 px-2.5 w-12 text-center">STT</th>
                  <th className="py-3 px-3 min-w-[135px]">Tên NCC HT</th>
                  <th className="py-3 px-3 min-w-[140px]">Mã hàng / Mã vạch</th>
                  <th className="py-3 px-3 min-w-[210px]">Tên hàng</th>
                  <th className="py-3 px-2.5 whitespace-nowrap">ĐVT</th>
                  <th className="py-3 px-2.5 text-center whitespace-nowrap">Số lượng</th>
                  <th className="py-3 px-2.5 whitespace-nowrap">Trạng thái</th>
                  <th className="py-3 px-2.5 whitespace-nowrap">NSX</th>
                  <th className="py-3 px-2.5 whitespace-nowrap">HSD</th>
                  <th className="py-3 px-3 min-w-[145px]">Đổi trả SP</th>
                  <th className="py-3 px-3 min-w-[240px]">Cảnh báo &amp; Ghi chú</th>
                  <th className="py-3 px-2.5 whitespace-nowrap">Người PT</th>
                  <th className="py-3 px-3 text-center whitespace-nowrap">Điều chỉnh</th>
                </tr>
              </thead>
              <tbody
                className={`divide-y divide-slate-100 transition-opacity duration-150 ${
                  refreshing ? 'opacity-80' : 'opacity-100'
                }`}
              >
                {loading && visibleRows.length === 0 ? (
                  <tr>
                    <td colSpan={canDelete ? 14 : 13} className="py-8 text-center text-slate-500">
                      Đang tải dữ liệu hạn sử dụng...
                    </td>
                  </tr>
                ) : visibleRows.length === 0 ? (
                  <tr>
                    <td colSpan={canDelete ? 14 : 13} className="py-10 text-center text-slate-500">
                      Chưa có hàng hóa nào trong bảng kiểm soát hạn sử dụng.
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((item, idx) => {
                    const alert = getExpiryAlertStatus(
                      item.expDate,
                      item.warnMonthsBefore,
                      item.returnPolicy
                    );
                    const matchedPol = lookupPolicyBySupplier(
                      item.supplierSystemName,
                      item.productName
                    );
                    const effStatus = resolveEffectiveItemStatus(item);
                    const isBusy = updatingRowId === item.id;
                    const isEditingRow = editingId === item.id;
                    const rowHighlight = isEditingRow
                      ? 'bg-blue-50/70'
                      : alert.code === 'expired'
                        ? 'bg-red-50/45 hover:bg-red-50/80'
                        : alert.code === 'return_due'
                          ? 'bg-amber-50/45 hover:bg-amber-50/80'
                          : 'hover:bg-slate-50/80';
                    const expToneCls =
                      alert.code === 'expired' || alert.code === 'return_due'
                        ? 'text-red-700'
                        : alert.code === 'soon'
                          ? 'text-amber-700'
                          : 'text-slate-900';
                    return (
                      <tr key={item.id} data-sync-row-id={item.id} className={rowHighlight}>
                        {canDelete && (
                          <td className="py-3 px-3 align-top">
                            <input
                              type="checkbox"
                              checked={selectedIds.has(item.id)}
                              onChange={(e) => {
                                setSelectedIds((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(item.id);
                                  else next.delete(item.id);
                                  return next;
                                });
                              }}
                              className="h-4 w-4 mt-0.5 rounded border-slate-300"
                            />
                          </td>
                        )}
                        <td className="py-3 px-2.5 text-center font-mono text-xs text-slate-500 tabular-nums align-top">
                          {(page - 1) * pageSize + idx + 1}
                        </td>
                        <td className="py-3 px-3 text-xs font-semibold text-slate-800 align-top">
                          {item.supplierSystemName || '—'}
                        </td>
                        <td className="py-3 px-3 align-top">
                          <p className="font-mono text-xs font-bold text-blue-700">
                            {item.productCode}
                          </p>
                          <p className="font-mono text-[11px] text-slate-500 mt-0.5">
                            MV: {item.barcode || '—'}
                          </p>
                        </td>
                        <td className="py-3 px-3 text-slate-900 font-medium leading-snug align-top">
                          {item.productName || '—'}
                        </td>
                        <td className="py-3 px-2.5 text-xs text-slate-700 whitespace-nowrap align-top">
                          {item.unit || '—'}
                        </td>
                        <td className="py-3 px-2.5 text-center whitespace-nowrap align-top">
                          <span
                            className={`inline-flex items-center justify-center min-w-[34px] px-2 py-0.5 rounded-md font-mono text-xs font-bold tabular-nums border ${
                              item.quantity <= 0
                                ? 'bg-red-50 border-red-200 text-red-700'
                                : 'bg-slate-100 border-slate-200 text-slate-900'
                            }`}
                          >
                            {item.quantity}
                          </span>
                        </td>
                        <td className="py-3 px-2.5 whitespace-nowrap align-top">
                          <select
                            value={effStatus}
                            disabled={isBusy || item.quantity <= 0}
                            onChange={(e) =>
                              void handleInlineStatusChange(
                                item,
                                e.target.value as ExpiryTrackingItem['itemStatus']
                              )
                            }
                            className={`min-h-[30px] px-2 py-0.5 rounded-md border text-xs font-semibold ${
                              effStatus === 'out_of_stock'
                                ? 'bg-red-50 border-red-200 text-red-700'
                                : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                            }`}
                          >
                            <option value="active">Đang KD</option>
                            <option value="out_of_stock">Hết</option>
                          </select>
                        </td>
                        <td className="py-3 px-2.5 font-mono text-xs tabular-nums text-slate-600 whitespace-nowrap align-top">
                          {formatViDate(item.mfgDate)}
                        </td>
                        <td
                          className={`py-3 px-2.5 font-mono text-xs font-bold tabular-nums whitespace-nowrap align-top ${expToneCls}`}
                        >
                          {formatViDate(item.expDate)}
                        </td>
                        <td className="py-3 px-3 text-xs text-slate-700 leading-snug align-top">
                          {item.returnPolicy || '—'}
                        </td>
                        <td className="py-3 px-3 text-xs align-top space-y-0.5">
                          {(() => {
                            const linkedProp = latestProposalByExpiryId.get(item.id);
                            const cleanUserNote = stripExpiryPromoNoteTag(item.note);
                            return (
                              <>
                                <p className={alert.cls}>{alert.label}</p>
                                {alert.subLabel && (
                                  <p className="text-[11px] text-slate-600 leading-snug">{alert.subLabel}</p>
                                )}
                                {matchedPol?.category && (
                                  <p className="text-[11px] text-slate-600 leading-snug">
                                    Ngành hàng NCC: {matchedPol.category}
                                  </p>
                                )}
                                {cleanUserNote && (
                                  <p className="text-slate-700 italic leading-snug">
                                    Ghi chú: {cleanUserNote}
                                  </p>
                                )}
                                {linkedProp?.status === 'approved' && (
                                  <p className="text-[11px] font-semibold leading-snug text-emerald-700">
                                    CTKM đã duyệt:{' '}
                                    {linkedProp.isBuyOneGetOne
                                      ? 'Mua 1 tặng 1'
                                      : `KM ${linkedProp.newDiscountRate}%`}{' '}
                                    ({linkedProp.approvedBy || 'QL'})
                                  </p>
                                )}
                              </>
                            );
                          })()}
                        </td>
                        <td className="py-3 px-2.5 text-xs font-semibold text-slate-800 whitespace-nowrap align-top">
                          {extractShortStaffName(item.ptCode) || '—'}
                        </td>
                        <td className="py-3 px-3 text-center whitespace-nowrap align-top">
                          {(() => {
                            const linkedProp = latestProposalByExpiryId.get(item.id);
                            return (
                              <div className="inline-flex items-center justify-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => openPromoProposalModal(item)}
                                  title="Đề xuất CTKM cho mã hàng này"
                                  aria-label={`Đề xuất CTKM mã ${item.productCode}`}
                                  className={`h-8 px-2.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors ${
                                    linkedProp?.status === 'approved'
                                      ? 'border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                      : 'border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100'
                                  }`}
                                >
                                  <Tag className="h-3.5 w-3.5" />
                                  <span>ĐX CTKM</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => startEditItem(item)}
                                  title="Điều chỉnh thông tin & số lượng"
                                  aria-label="Điều chỉnh"
                                  className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center cursor-pointer ${
                                    isEditingRow
                                      ? 'border-blue-600 bg-blue-600 text-white'
                                      : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                                  }`}
                                >
                                  <Pencil className="h-4 w-4" />
                                </button>
                              </div>
                            );
                          })()}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Mobile Portrait Vertical Cards (Compact by default; tap to expand full details) */}
        <div
          onScroll={() => scheduleZoomIdleReset()}
          className={`md:hidden divide-y divide-slate-200 ${TABLE_ZOOM_CLASS[tableZoom]} transition-all duration-200 origin-top-left ${
            refreshing ? 'opacity-80' : 'opacity-100'
          }`}
        >
          {loading && visibleRows.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-500">
              Đang tải dữ liệu hạn sử dụng...
            </div>
          ) : visibleRows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Chưa có hàng hóa nào trong bảng kiểm soát hạn sử dụng.
            </div>
          ) : (
            visibleRows.map((item, idx) => {
              const alert = getExpiryAlertStatus(
                item.expDate,
                item.warnMonthsBefore,
                item.returnPolicy
              );
              const matchedPol = lookupPolicyBySupplier(
                item.supplierSystemName,
                item.productName
              );
              const effStatus = resolveEffectiveItemStatus(item);
              const isExpanded = expandedMobileIds.has(item.id);
              const isEditingRow = editingId === item.id;
              const isBusy = updatingRowId === item.id;
              const alertBoxCls =
                alert.code === 'expired'
                  ? 'border-red-200 bg-red-50/70'
                  : alert.code === 'return_due' || alert.code === 'soon'
                    ? 'border-amber-200 bg-amber-50/70'
                    : 'border-emerald-200 bg-emerald-50/50';
              const expToneCls =
                alert.code === 'expired' || alert.code === 'return_due'
                  ? 'text-red-700'
                  : alert.code === 'soon'
                    ? 'text-amber-700'
                    : 'text-slate-900';

              return (
                <div
                  key={item.id}
                  data-sync-row-id={item.id}
                  onClick={() => toggleMobileCardExpand(item.id)}
                  className={`p-3.5 space-y-2.5 text-[15px] cursor-pointer transition-colors ${
                    isEditingRow ? 'bg-blue-50/40' : 'active:bg-slate-50'
                  }`}
                >
                  {/* Top Row: Mã hàng + Điều chỉnh */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      {canDelete && (
                        <input
                          type="checkbox"
                          checked={selectedIds.has(item.id)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => {
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(item.id);
                              else next.delete(item.id);
                              return next;
                            });
                          }}
                          className="h-4 w-4 rounded border-slate-300 shrink-0"
                        />
                      )}
                      <span className="font-mono text-xs text-slate-500 tabular-nums">
                        #{(page - 1) * pageSize + idx + 1}
                      </span>
                      <span className="font-mono text-sm font-bold text-blue-700">
                        {item.productCode}
                      </span>
                      <span className="font-mono text-xs text-slate-500">
                        MV: {item.barcode || '—'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openPromoProposalModal(item);
                        }}
                        title="Đề xuất CTKM"
                        aria-label={`Đề xuất CTKM mã ${item.productCode}`}
                        className={`h-8 px-2 rounded-lg border text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 ${
                          latestProposalByExpiryId.get(item.id)?.status === 'approved'
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                            : 'border-sky-200 bg-sky-50 text-sky-700'
                        }`}
                      >
                        <Tag className="h-3.5 w-3.5" />
                        <span>CTKM</span>
                      </button>
                      <span
                        className="h-8 w-8 rounded-lg border border-slate-200 bg-slate-50 text-slate-500 inline-flex items-center justify-center"
                        aria-hidden="true"
                      >
                        {isExpanded ? (
                          <ChevronUp className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          startEditItem(item);
                        }}
                        title="Điều chỉnh thông tin & số lượng"
                        aria-label="Điều chỉnh"
                        className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center shrink-0 ${
                          isEditingRow
                            ? 'border-blue-600 bg-blue-600 text-white'
                            : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                        }`}
                      >
                        <Pencil className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  {/* Tên hàng */}
                  <p className="font-bold text-slate-900 leading-snug text-sm">
                    {item.productName || '—'}
                  </p>

                  {/* Compact Summary: Số lượng + HSD */}
                  <div className="grid grid-cols-2 gap-2 rounded-lg bg-slate-50 border border-slate-200/80 px-3 py-2 text-xs">
                    <div>
                      <span className="text-slate-500 block">Số lượng</span>
                      <span
                        className={`font-mono text-sm font-bold tabular-nums ${
                          item.quantity <= 0 ? 'text-red-700' : 'text-slate-900'
                        }`}
                      >
                        {item.quantity}
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-500 block">HSD</span>
                      <span className={`font-mono text-sm font-bold tabular-nums ${expToneCls}`}>
                        {formatViDate(item.expDate)}
                      </span>
                    </div>
                  </div>

                  {/* Compact Cảnh báo & Ghi chú */}
                  <div className={`rounded-xl border px-3 py-2 text-xs space-y-0.5 ${alertBoxCls}`}>
                    <p className={`text-sm ${alert.cls}`}>{alert.label}</p>
                    {isExpanded && alert.subLabel && (
                      <p className="text-slate-700">{alert.subLabel}</p>
                    )}
                    {isExpanded && matchedPol?.category && (
                      <p className="text-slate-600">Ngành hàng NCC: {matchedPol.category}</p>
                    )}
                    {(() => {
                      const cleanUserNote = stripExpiryPromoNoteTag(item.note);
                      const linkedProp = latestProposalByExpiryId.get(item.id);
                      return (
                        <>
                          {cleanUserNote && (
                            <p className="text-slate-700 italic">Ghi chú: {cleanUserNote}</p>
                          )}
                          {linkedProp?.status === 'approved' && (
                            <p className="font-semibold text-emerald-700">
                              CTKM đã duyệt:{' '}
                              {linkedProp.isBuyOneGetOne
                                ? 'Mua 1 tặng 1'
                                : `KM ${linkedProp.newDiscountRate}%`}
                            </p>
                          )}
                        </>
                      );
                    })()}
                  </div>

                  {/* Expanded Full Details (shown only when card is tapped) */}
                  {isExpanded && (
                    <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3 space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-500">Trạng thái:</span>
                        <select
                          value={effStatus}
                          disabled={isBusy || item.quantity <= 0}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) =>
                            void handleInlineStatusChange(
                              item,
                              e.target.value as ExpiryTrackingItem['itemStatus']
                            )
                          }
                          className={`min-h-[30px] px-2 py-0.5 rounded-md border text-xs font-semibold ${
                            effStatus === 'out_of_stock'
                              ? 'bg-red-50 border-red-200 text-red-700'
                              : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                          }`}
                        >
                          <option value="active">Đang KD</option>
                          <option value="out_of_stock">Hết</option>
                        </select>
                      </div>
                      <div className="flex items-start justify-between gap-2 pt-1 border-t border-slate-200/70">
                        <span className="text-slate-500 shrink-0">Tên NCC HT:</span>
                        <span className="font-semibold text-slate-900 text-right">
                          {item.supplierSystemName || '—'}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-200/70">
                        <div>
                          <span className="text-slate-500 block">ĐVT</span>
                          <span className="font-semibold text-slate-800">{item.unit || '—'}</span>
                        </div>
                        <div className="text-right">
                          <span className="text-slate-500 block">NSX</span>
                          <span className="font-mono font-semibold text-slate-800 tabular-nums">
                            {formatViDate(item.mfgDate)}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-start justify-between gap-2 pt-1 border-t border-slate-200/70">
                        <span className="text-slate-500 shrink-0">Đổi trả SP:</span>
                        <span className="font-medium text-slate-800 text-right">
                          {item.returnPolicy || '—'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-200/70">
                        <span className="text-slate-500">Người PT:</span>
                        <span className="font-semibold text-slate-900">
                          {extractShortStaffName(item.ptCode) || '—'}
                        </span>
                      </div>
                    </div>
                  )}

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

      {/* Modal: Nhập hàng cận date mới / Điều chỉnh thông tin hàng cận date */}
      {isFormModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          onClick={() => {
            if (!saving) closeFormModal();
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="expiry-form-modal-title"
        >
          <form
            onSubmit={handleSave}
            onClick={(e) => e.stopPropagation()}
            className="bg-white border border-slate-200 rounded-xl max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-xl"
          >
            {/* Modal Header */}
            <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  {editingId ? (
                    <Pencil className="h-4 w-4 text-blue-600 shrink-0" />
                  ) : (
                    <Plus className="h-4 w-4 text-blue-600 shrink-0" />
                  )}
                  <h3
                    id="expiry-form-modal-title"
                    className="text-base font-bold text-slate-900 truncate"
                  >
                    {editingId
                      ? 'Điều chỉnh thông tin hàng cận date'
                      : 'Nhập hàng cận date mới'}
                  </h3>
                </div>
                <p className="mt-0.5 text-xs text-slate-500 truncate">
                  {editingId
                    ? `${productCode || 'Mã hàng'}${productName ? ` · ${productName}` : ''}`
                    : 'Nhập mã hàng hoặc mã vạch để tự truy xuất danh mục & chính sách đổi trả NCC'}
                </p>
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={closeFormModal}
                aria-label="Đóng cửa sổ"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 disabled:opacity-50 shrink-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-4">
              {lookupHint && (
                <div
                  className={`rounded-lg border px-3.5 py-2 text-xs font-medium ${
                    lookupStatus === 'found'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : lookupStatus === 'searching'
                        ? 'border-blue-200 bg-blue-50 text-blue-800'
                        : 'border-amber-200 bg-amber-50 text-amber-800'
                  }`}
                >
                  {lookupHint}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Mã hàng / Mã vạch (nhập để tự truy xuất) *
                  </label>
                  <input
                    type="text"
                    required
                    autoFocus
                    value={productCode}
                    onChange={(e) => lookupMasterByCode(e.target.value)}
                    placeholder="Nhập mã hàng hoặc mã vạch..."
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Mã vạch (từ Danh mục hàng)
                  </label>
                  <input
                    type="text"
                    value={barcode}
                    onChange={(e) => setBarcode(e.target.value)}
                    placeholder="Tự điền theo mã hàng..."
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tên hàng (từ Danh mục hàng)
                  </label>
                  <input
                    type="text"
                    value={productName}
                    onChange={(e) => setProductName(e.target.value)}
                    placeholder="Tự điền theo mã hàng..."
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="grid grid-cols-12 gap-2.5">
                  <div className="col-span-5">
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      ĐVT
                    </label>
                    <input
                      type="text"
                      value={unit}
                      onChange={(e) => setUnit(e.target.value)}
                      placeholder="Từ kho..."
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>
                  <div className="col-span-7">
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Số lượng (0 = Hết)
                    </label>
                    <div className="flex items-center rounded-lg border border-slate-300 bg-white overflow-hidden min-h-[42px]">
                      <button
                        type="button"
                        disabled={quantity <= 0}
                        onClick={() => handleQuantityFormChange(quantity - 1)}
                        aria-label="Giảm số lượng"
                        className="h-[40px] w-10 flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-40 border-r border-slate-200 shrink-0"
                      >
                        <Minus className="h-4 w-4" />
                      </button>
                      <input
                        type="number"
                        min={0}
                        value={quantity}
                        onChange={(e) => handleQuantityFormChange(Number(e.target.value))}
                        className="w-full min-w-0 px-2 py-1.5 text-center text-sm font-mono font-bold bg-transparent focus:outline-none tabular-nums"
                      />
                      <button
                        type="button"
                        onClick={() => handleQuantityFormChange(quantity + 1)}
                        aria-label="Tăng số lượng"
                        className="h-[40px] w-10 flex items-center justify-center text-slate-700 hover:bg-slate-100 border-l border-slate-200 shrink-0"
                      >
                        <Plus className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Trạng thái mã hàng (0 = Hết)
                  </label>
                  <select
                    value={quantity <= 0 ? 'out_of_stock' : itemStatus}
                    onChange={(e) =>
                      setItemStatus(e.target.value as ExpiryTrackingItem['itemStatus'])
                    }
                    disabled={quantity <= 0}
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    <option value="active">Đang KD</option>
                    <option value="out_of_stock">Hết</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Người PT (tên rút gọn phân quyền)
                  </label>
                  {staffOptions.length > 0 ? (
                    <select
                      value={ptCode}
                      onChange={(e) => setPtCode(e.target.value)}
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    >
                      <option value="">-- Chọn người phụ trách --</option>
                      {hasCustomPtOption && (
                        <option value={ptCode}>{ptCode} (giá trị hiện tại)</option>
                      )}
                      {staffOptions.map((opt) => (
                        <option key={opt.email || opt.shortName} value={opt.shortName}>
                          {opt.shortName}
                          {opt.displayName && opt.displayName !== opt.shortName
                            ? ` (${opt.displayName})`
                            : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={ptCode}
                      onChange={(e) => setPtCode(e.target.value)}
                      placeholder={defaultShortPt || 'Tên rút gọn PT'}
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tên NCC HT (từ Danh mục hàng)
                  </label>
                  <input
                    type="text"
                    list="expiry-supplier-options-modal"
                    value={supplierSystemName}
                    onChange={(e) => handleSupplierInputChange(e.target.value)}
                    placeholder="Tự điền theo mã hàng..."
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                  <datalist id="expiry-supplier-options-modal">
                    {Array.from(
                      new Set(
                        [
                          ...policyCache.map((p) => p.supplierSystemName.trim()),
                          ...catalogCache.map((c) => c.supplierName.trim()),
                        ].filter(Boolean)
                      )
                    )
                      .sort((a, b) => a.localeCompare(b, 'vi'))
                      .slice(0, 120)
                      .map((sup) => (
                        <option key={sup} value={sup} />
                      ))}
                  </datalist>
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Chính sách đổi trả NCC (theo Tên NCC HT)
                  </label>
                  <input
                    type="text"
                    value={returnPolicy}
                    onChange={(e) => {
                      const nextPol = e.target.value;
                      setReturnPolicy(nextPol);
                      setWarnMonthsBefore(extractNoticeMonthsFromPolicy(nextPol, warnMonthsBefore));
                    }}
                    placeholder="Tự truy xuất theo Tên NCC HT..."
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Ngày sản xuất
                  </label>
                  <input
                    type="date"
                    value={mfgDate}
                    onChange={(e) => setMfgDate(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Hạn sử dụng *
                  </label>
                  <input
                    type="date"
                    required
                    value={expDate}
                    onChange={(e) => setExpDate(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="sm:col-span-2 lg:col-span-1">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Ghi chú
                  </label>
                  <input
                    type="text"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Ghi chú lô hàng..."
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>

              {(expDate || supplierSystemName || returnPolicy) && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    {(() => {
                      const previewAlert = getExpiryAlertStatus(
                        expDate,
                        warnMonthsBefore,
                        returnPolicy
                      );
                      const previewPol = lookupPolicyBySupplier(
                        supplierSystemName,
                        productName
                      );
                      return (
                        <>
                          <p className={previewAlert.cls}>
                            Xem trước cảnh báo: {previewAlert.label}
                          </p>
                          {(previewAlert.subLabel || previewPol?.category) && (
                            <p className="text-slate-600">
                              {[
                                previewAlert.subLabel,
                                previewPol?.category
                                  ? `Ngành hàng NCC: ${previewPol.category}`
                                  : '',
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </p>
                          )}
                        </>
                      );
                    })()}
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded border text-[11px] font-bold ${
                      quantity <= 0 || itemStatus === 'out_of_stock'
                        ? 'bg-red-50 border-red-200 text-red-700'
                        : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    }`}
                  >
                    {quantity <= 0 || itemStatus === 'out_of_stock'
                      ? 'Trạng thái: Hết'
                      : 'Trạng thái: Đang KD'}
                  </span>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                disabled={saving}
                onClick={closeFormModal}
                className="min-h-[40px] px-4 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={saving}
                className="min-h-[40px] px-5 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap"
              >
                {saving
                  ? 'Đang lưu...'
                  : editingId
                    ? 'Cập nhật thông tin'
                    : 'Lưu hàng cận date'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Đề xuất CTKM trực tiếp từ dòng hàng Kiểm soát HSD */}
      {promoModalItem && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          onClick={closePromoModal}
          role="dialog"
          aria-modal="true"
          aria-labelledby="expiry-promo-modal-title"
        >
          <form
            onSubmit={(e) => void handleSubmitPromoProposal(e)}
            onClick={(e) => e.stopPropagation()}
            className="bg-white border border-slate-200 rounded-2xl max-w-2xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-xl"
          >
            <div className="px-5 py-4 border-b border-slate-200 bg-slate-50/70 flex items-start justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Tag className="h-4 w-4 text-sky-600 shrink-0" />
                  <h3
                    id="expiry-promo-modal-title"
                    className="text-base font-bold text-slate-900 truncate"
                  >
                    Đề xuất CTKM từ hàng cận date
                  </h3>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  Thông tin sản phẩm được lấy trực tiếp từ dòng đang chọn và chuyển sang chờ duyệt ở Đề xuất CTKM. Tỷ lệ mới sẽ được thiết lập khi duyệt đề xuất.
                </p>
              </div>
              <button
                type="button"
                disabled={promoSaving}
                onClick={closePromoModal}
                aria-label="Đóng cửa sổ"
                className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X className="h-4.5 w-4.5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              {/* Pre-filled SKU summary */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-sky-700 bg-white border border-sky-200 px-2 py-0.5 rounded">
                      {promoModalItem.productCode}
                    </span>
                    {promoModalItem.barcode && (
                      <span className="font-mono text-slate-600">
                        MV: {promoModalItem.barcode}
                      </span>
                    )}
                    <span className="text-slate-600">
                      ĐVT: <strong>{promoModalItem.unit || 'Cái'}</strong>
                    </span>
                  </div>
                  <div className="flex items-center gap-3 text-slate-600">
                    <span>
                      HSD:{' '}
                      <strong className="font-mono tabular-nums text-red-700">
                        {promoModalItem.expDate ? formatViDate(promoModalItem.expDate) : '—'}
                      </strong>
                    </span>
                    <span>
                      NV PT: <strong className="text-slate-900">{promoForm.staffShortName}</strong>
                    </span>
                  </div>
                </div>
                <p className="text-sm font-bold text-slate-900">
                  {promoPreviewDisplayName || promoModalItem.productCode}
                </p>
                {promoLookupLoading && (
                  <p className="text-[11px] text-sky-700">
                    Đang đối chiếu giá bán &amp; tỷ lệ KM hiện hành từ kho dữ liệu...
                  </p>
                )}
              </div>

              {promoDuplicateMatches.length > 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2 text-xs text-amber-900">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1">
                      <p className="font-bold">
                        Cảnh báo trùng lặp: Mã {promoModalItem.productCode}
                        {promoModalItem.expDate
                          ? ` (HSD ${formatViDate(promoModalItem.expDate)})`
                          : ''}{' '}
                        · TL cũ{' '}
                        {formatProposalDiscountLabel(
                          promoForm.oldDiscountRate,
                          promoForm.isOldBuyOneGetOne
                        )}{' '}
                        · {promoForm.isParallelPromo ? 'Song song (B)' : 'Thường'}{' '}
                        · NV {promoForm.staffShortName} trong hôm nay đã có{' '}
                        {promoDuplicateMatches.length} đề xuất trùng!
                      </p>
                      <ul className="space-y-0.5 text-[11px] text-amber-800">
                        {promoDuplicateMatches.slice(0, 3).map((dup) => (
                          <li key={dup.id}>
                            · {formatViDate(dup.proposalDate)} · NV:{' '}
                            <strong>{dup.staffShortName}</strong> ·{' '}
                            {dup.sourceExpiryId
                              ? 'Kiểm soát HSD'
                              : 'Đề xuất CTKM / CTKM'}{' '}
                            ·{' '}
                            <strong>
                              {dup.status === 'approved'
                                ? `Đã duyệt (${formatProposalDiscountLabel(dup.newDiscountRate, dup.isBuyOneGetOne)})`
                                : dup.status === 'rejected'
                                  ? 'Từ chối'
                                  : `Chờ duyệt (${formatProposalDiscountLabel(dup.oldDiscountRate, dup.isOldBuyOneGetOne)})`}
                            </strong>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                  <label className="inline-flex items-center gap-2 pt-1 cursor-pointer select-none font-semibold text-amber-950">
                    <input
                      type="checkbox"
                      checked={promoConfirmDuplicate}
                      onChange={(e) => setPromoConfirmDuplicate(e.target.checked)}
                      className="h-4 w-4 rounded border-amber-400 text-amber-600 focus:ring-amber-600"
                    />
                    <span>
                      Xác nhận vẫn gửi đề xuất mới (thay thế khi được duyệt)
                    </span>
                  </label>
                </div>
              )}

              {/* Parallel promo checkbox */}
              <div className="flex flex-wrap items-center gap-2.5">
                <label className="inline-flex items-center gap-2.5 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100/80 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={promoForm.isParallelPromo}
                    onChange={(e) =>
                      setPromoForm((prev) => ({
                        ...prev,
                        isParallelPromo: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-600"
                  />
                  <Sparkles className="h-4 w-4 text-sky-600 shrink-0" />
                  <span className="text-xs font-semibold text-slate-800">
                    Chế độ CTKM song song (thêm{' '}
                    <span className="font-mono text-sky-700">(B)</span>)
                  </span>
                </label>
              </div>

              {/* Editable Fields: Số lượng, Tỷ lệ cũ, Giá bán */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Số lượng *
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={999999}
                    required
                    value={promoForm.quantity}
                    onChange={(e) =>
                      setPromoForm((prev) => ({
                        ...prev,
                        quantity: Math.max(1, Math.round(Number(e.target.value) || 1)),
                      }))
                    }
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    {promoForm.isOldBuyOneGetOne ? 'Tỷ lệ cũ' : 'Tỷ lệ cũ (%)'}
                  </label>
                  {promoForm.isOldBuyOneGetOne ? (
                    <div className="w-full min-h-[42px] px-2.5 py-2 text-xs font-bold text-amber-800 bg-amber-50 border border-amber-300 rounded-lg flex items-center justify-between gap-1">
                      <span>Mua 1 tặng 1</span>
                      <button
                        type="button"
                        onClick={() =>
                          setPromoForm((prev) => ({
                            ...prev,
                            isOldBuyOneGetOne: false,
                            oldDiscountRate: 0,
                          }))
                        }
                        title="Đổi sang nhập %"
                        aria-label="Tắt Mua 1 tặng 1 tỷ lệ cũ"
                        className="text-amber-700 hover:text-amber-950 p-0.5 rounded cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step="0.5"
                        value={promoForm.oldDiscountRate}
                        onChange={(e) =>
                          setPromoForm((prev) => ({
                            ...prev,
                            oldDiscountRate: Math.max(
                              0,
                              Math.min(100, Number(e.target.value) || 0)
                            ),
                          }))
                        }
                        className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setPromoForm((prev) => ({
                            ...prev,
                            isOldBuyOneGetOne: true,
                            oldDiscountRate: 0,
                          }))
                        }
                        className="w-full inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 text-[11px] font-semibold cursor-pointer"
                      >
                        <Tag className="h-3 w-3 shrink-0" />
                        <span>CTKM Mua 1 tặng 1</span>
                      </button>
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Giá bán (VNĐ)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    value={promoForm.regularPrice}
                    onChange={(e) =>
                      setPromoForm((prev) => ({
                        ...prev,
                        regularPrice: Math.max(0, Number(e.target.value) || 0),
                      }))
                    }
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>
              </div>

              {/* Price Summary */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3">
                <div>
                  <p className="text-[11px] font-medium text-slate-600">
                    Đơn giá bán
                  </p>
                  <p className="mt-0.5 text-sm font-bold text-slate-900 font-mono tabular-nums">
                    {Math.round(promoForm.regularPrice).toLocaleString('vi-VN')} đ
                  </p>
                </div>
                <div>
                  <p className="text-[11px] font-medium text-slate-600">
                    Tổng giá bán
                  </p>
                  <p className="mt-0.5 text-sm font-bold text-slate-900 font-mono tabular-nums">
                    {Math.round(promoTotalRegularPrice).toLocaleString('vi-VN')} đ
                  </p>
                </div>
                <div>
                  <p className="text-[11px] font-medium text-slate-600">
                    Tỷ lệ mới &amp; Giá KM
                  </p>
                  <p className="mt-0.5 text-xs font-semibold text-amber-700">
                    Thiết lập khi duyệt đề xuất
                  </p>
                </div>
              </div>

              {/* Lý do chạy CTKM */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Lý do chạy CTKM *
                </label>
                <textarea
                  required
                  rows={2}
                  maxLength={500}
                  value={promoForm.reason}
                  onChange={(e) =>
                    setPromoForm((prev) => ({ ...prev, reason: e.target.value }))
                  }
                  placeholder="Ví dụ: Hàng cận date cần đẩy bán nhanh..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>

              <p className="text-[11px] text-slate-500">
                Ghi chú đề xuất CTKM chỉ hiển thị trên Kiểm soát HSD sau khi được duyệt, và sẽ tự động thay thế theo đề xuất mới nhất.
              </p>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                disabled={promoSaving}
                onClick={closePromoModal}
                className="min-h-[40px] px-4 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={
                  promoSaving ||
                  (promoDuplicateMatches.length > 0 && !promoConfirmDuplicate)
                }
                className="min-h-[40px] px-5 py-2 rounded-lg bg-sky-600 text-white text-sm font-semibold hover:bg-sky-700 disabled:opacity-60 whitespace-nowrap cursor-pointer"
              >
                {promoSaving ? 'Đang gửi...' : 'Gửi đề xuất CTKM'}
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="Xóa bản ghi hạn sử dụng"
        description={`Xác nhận xóa ${selectedIds.size} bản ghi đã chọn?`}
        confirmLabel="Xóa"
        variant="danger"
        onConfirm={async () => {
          if (!client) return;
          const res = await deleteExpiryBatch(client, Array.from(selectedIds));
          if (res.error) onNotify('error', res.error);
          else {
            onNotify('success', `Đã xóa ${selectedIds.size} bản ghi.`);
            onLogActivity('delete', 'expiry_batch', `Xóa ${selectedIds.size} dòng HSD`);
            setSelectedIds(new Set());
            void loadRows();
          }
          setConfirmDelete(false);
        }}
        onCancel={() => setConfirmDelete(false)}
      />

      <ConfirmDialog
        open={confirmDeleteAll}
        title="Xóa toàn bộ dữ liệu Kiểm soát hạn sử dụng"
        description={`Bạn sắp xóa toàn bộ ${total.toLocaleString('vi-VN')} dòng kiểm soát hạn sử dụng hiện có trên hệ thống. Chỉ tài khoản Giám sát / Quản lý mới thực hiện được thao tác này và không thể hoàn tác.`}
        confirmLabel="Xóa toàn bộ"
        variant="danger"
        onConfirm={async () => {
          if (!client) return;
          setDeletingAll(true);
          const res = await deleteAllExpiryRecords(client);
          setDeletingAll(false);
          setConfirmDeleteAll(false);
          if (res.error) {
            onNotify('error', res.error);
            if (res.deleted > 0) void loadRows();
            return;
          }
          setSelectedIds(new Set());
          setPage(1);
          onNotify(
            'success',
            res.deleted > 0
              ? `Đã xóa toàn bộ ${res.deleted} bản ghi kiểm soát hạn sử dụng.`
              : 'Bảng kiểm soát hạn sử dụng hiện đang trống.'
          );
          if (res.deleted > 0) {
            onLogActivity(
              'delete',
              'expiry_all',
              `Xóa toàn bộ ${res.deleted} dòng Kiểm soát HSD`
            );
          }
          void loadRows();
        }}
        onCancel={() => {
          if (!deletingAll) setConfirmDeleteAll(false);
        }}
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
            `Xuất ${mode === 'image' ? 'ảnh' : 'PDF'} HSD (${count} dòng)`
          );
        }}
      />
    </div>
  );
}

