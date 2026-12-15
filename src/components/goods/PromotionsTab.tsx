import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AlertTriangle,
  CalendarCheck,
  CheckCircle2,
  ChevronDown,
  Download,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useDebouncedValue } from '../../lib/cache';
import { useScrollAnchor } from '../../lib/useScrollAnchor';
import {
  buildColumnIndexResolver,
  downloadPromotionTemplate,
  exportPromotionsToExcel,
  normalizeCellNumber,
  normalizeCellString,
  normalizeExcelDate,
  parseTrailingBadgeB,
  readExcelSheetRows,
} from '../../lib/excel';
import type { ExportOrientation } from '../../lib/media';
import type { StructuredExportSpec } from '../../lib/exportEngine';
import { emailToKey, extractShortStaffName } from '../../lib/permissions';
import {
  createPromoProposal,
  subscribePromoProposals,
} from '../../lib/promoProposalFirestore';
import {
  BUY_1_GET_1_RATE,
  calcPromoPrice,
  findMatchingPromoProposals,
  formatDiscountRateLabel,
  formatProposalDiscountLabel,
  formatProposalProductName,
  isBuyOneGetOneRate,
  parsePromotionDiscountRate,
  stripTrailingBadgeB,
} from '../../lib/promoUtils';
import { formatViDate, formatYmd } from '../../lib/scheduleMeta';
import {
  batchSyncActivePromotions,
  deleteAllPromotions,
  deletePromotionsBatch,
  fetchAllCatalogForCache,
  fetchAllPromotionsForExport,
  fetchAllPromotionsForSync,
  fetchAuthorizedStaffOptions,
  fetchLastManualSyncTime,
  fetchPromotionsPage,
  fetchPromotionSummaryStats,
  lookupCatalogItemDirect,
  saveManualSyncTime,
  upsertPromotionItem,
  useScopedRealtime,
  type AuthorizedStaffOption,
  type PromotionSummaryStats,
} from '../../lib/supabaseOps';
import type {
  AuthenticatedUser,
  AuthorizedEmail,
  ProductCatalogItem,
  PromoProposalItem,
  PromotionItem,
} from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';
import { ExportPreviewModal, type ExportPreviewMode } from '../ExportPreviewModal';
import { ExportToolbar } from '../ExportToolbar';
import { PaginationBar } from '../PaginationBar';

interface PromotionsTabProps {
  client: SupabaseClient | null;
  user: AuthenticatedUser;
  authorizedMembers?: AuthorizedEmail[];
  canEdit: boolean;
  canProposePromo?: boolean;
  canDelete: boolean;
  canExport: boolean;
  canExportImage?: boolean;
  canExportPdf?: boolean;
  canExportExcel?: boolean;
  autoResetIdle: boolean;
  defaultPageSize: 20 | 50 | 100;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onLogActivity: (
    action: 'create' | 'update' | 'delete' | 'export',
    targetId: string,
    summary: string
  ) => void;
}

function normalizePromoLookupKey(val: string | undefined | null): string {
  return (val || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeAccentedLower(val: string | undefined | null): string {
  return (val || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeSearchFold(val: string | undefined | null): string {
  return (val || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ');
}

function splitWords(val: string): string[] {
  return val.split(' ').filter(Boolean);
}

function dedupePromotionsById(items: PromotionItem[]): PromotionItem[] {
  const seen = new Set<string>();
  const unique: PromotionItem[] = [];
  for (const item of items) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

interface PtSuggestionOption {
  shortName: string;
  shortAccented: string;
  shortFold: string;
  displayNames: string[];
  wordsFold: string[];
  wordsAccented: string[];
}

function matchesPtSuggestion(opt: PtSuggestionOption, query: string): boolean {
  const qFold = normalizeSearchFold(query);
  if (!qFold) return true;
  const qAccented = normalizeAccentedLower(query);
  const hasDiacritics = qAccented !== qFold;
  const qTokens = splitWords(qFold);
  if (!qTokens.every((qt) => opt.wordsFold.some((w) => w.startsWith(qt)))) {
    return false;
  }
  if (hasDiacritics) {
    const accTokens = splitWords(qAccented);
    return accTokens.every((at) => opt.wordsAccented.some((w) => w.startsWith(at)));
  }
  return true;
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

interface PromoSyncUpdateItem {
  id: string;
  productCode: string;
  barcode: string;
  productName: string;
  hasBBadge: boolean;
  unit: string;
  expDate: string;
  oldDiscountRate: number;
  discountRate: number;
  quantity: number;
  ptCode: string;
  regularPrice: number;
  promoPrice: number;
}

interface PromoSyncPreview {
  fileName: string;
  totalRows: number;
  toInsert: Array<Omit<PromotionItem, 'id' | 'promoPrice' | 'createdAt' | 'updatedAt'>>;
  toUpdate: PromoSyncUpdateItem[];
  skippedCount: number;
}

const PROMOS_SYNC_TIME_STORAGE_KEY = 'tpcn_promotions_manual_sync_at';

function loadSavedPromoSyncTime(): Date | null {
  try {
    const raw = localStorage.getItem(PROMOS_SYNC_TIME_STORAGE_KEY);
    if (!raw) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

export function PromotionsTab({
  client,
  user,
  authorizedMembers = [],
  canEdit,
  canProposePromo = true,
  canDelete,
  canExport,
  canExportImage = canExport,
  canExportPdf = canExport,
  canExportExcel = canExport,
  autoResetIdle,
  defaultPageSize,
  onNotify,
  onLogActivity,
}: PromotionsTabProps) {
  const defaultShortPt = useMemo(
    () => extractShortStaffName(user.displayName, user.email),
    [user.displayName, user.email]
  );

  const [rows, setRows] = useState<PromotionItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<20 | 50 | 100>(defaultPageSize);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const hasLoadedOnceRef = useRef(false);

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 380);
  const [ptFilter, setPtFilter] = useState('');
  const debouncedPt = useDebouncedValue(ptFilter, 260);
  const [ptComboOpen, setPtComboOpen] = useState(false);
  const ptComboRef = useRef<HTMLDivElement | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'active' | 'scheduled' | 'ended'>('active');
  const [bBadgeFilter, setBBadgeFilter] = useState<'ALL' | 'YES' | 'NO'>('ALL');

  const [exportOrientation, setExportOrientation] = useState<ExportOrientation>('landscape');
  const [exporting, setExporting] = useState(false);
  const [previewState, setPreviewState] = useState<{
    open: boolean;
    mode: ExportPreviewMode;
    spec: StructuredExportSpec | null;
  }>({ open: false, mode: 'image', spec: null });

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const captureScrollAnchor = useScrollAnchor([rows, editingId], editingId);
  const [catalogCache, setCatalogCache] = useState<ProductCatalogItem[]>([]);
  const [staffOptions, setStaffOptions] = useState<AuthorizedStaffOption[]>([]);
  const [form, setForm] = useState({
    productCode: '',
    barcode: '',
    rawName: '',
    unit: 'Hộp',
    expDate: '',
    quantity: 1,
    discountRate: 10,
    regularPrice: 0,
    ptCode: defaultShortPt,
    status: 'active' as PromotionItem['status'],
  });

  const [promoSyncPreview, setPromoSyncPreview] = useState<PromoSyncPreview | null>(null);
  const [syncingPromo, setSyncingPromo] = useState(false);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);
  const [promoStats, setPromoStats] = useState<PromotionSummaryStats | null>(null);
  const [realtimeRefreshing, setRealtimeRefreshing] = useState(false);
  const [lastRealtimeSyncedAt, setLastRealtimeSyncedAt] = useState<Date | null>(() =>
    loadSavedPromoSyncTime()
  );

  // Synced Promo Proposals (Đề xuất CTKM) & Duplicate Detection
  const [promoProposals, setPromoProposals] = useState<PromoProposalItem[]>([]);
  const [proposalModalItem, setProposalModalItem] = useState<PromotionItem | null>(null);
  const [proposalSaving, setProposalSaving] = useState(false);
  const [proposalConfirmDuplicate, setProposalConfirmDuplicate] = useState(false);
  const [proposalForm, setProposalForm] = useState({
    staffUid: user.uid,
    staffEmail: user.email,
    staffShortName: defaultShortPt || 'NV',
    quantity: 1,
    expDate: '',
    oldDiscountRate: 0,
    isOldBuyOneGetOne: false,
    isParallelPromo: false,
    regularPrice: 0,
    reason: '',
  });

  // Close Người PT suggestion dropdown on outside click
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (ptComboRef.current && !ptComboRef.current.contains(e.target as Node)) {
        setPtComboOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // Idle auto-reset filters ONLY when user is NOT actively viewing/editing or returning from another view
  const lastInteractionRef = useRef<number>(Date.now());
  const markInteraction = () => {
    lastInteractionRef.current = Date.now();
  };

  useEffect(() => {
    const bump = () => {
      lastInteractionRef.current = Date.now();
    };
    const handleVisibility = () => {
      if (!document.hidden) {
        lastInteractionRef.current = Date.now();
      }
    };
    window.addEventListener('scroll', bump, { passive: true });
    window.addEventListener('pointerdown', bump, { passive: true });
    window.addEventListener('keydown', bump, { passive: true });
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('scroll', bump);
      window.removeEventListener('pointerdown', bump);
      window.removeEventListener('keydown', bump);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  useEffect(() => {
    if (!autoResetIdle || editingId !== null || formOpen) return;
    const hasFilter =
      search.trim() !== '' ||
      ptFilter.trim() !== '' ||
      statusFilter !== 'active' ||
      bBadgeFilter !== 'ALL';
    if (!hasFilter) return;

    const timer = window.setInterval(() => {
      if (document.hidden) {
        lastInteractionRef.current = Date.now();
        return;
      }
      if (Date.now() - lastInteractionRef.current > 60_000) {
        setSearch('');
        setPtFilter('');
        setStatusFilter('active');
        setBBadgeFilter('ALL');
        setPage(1);
      }
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [autoResetIdle, editingId, formOpen, search, ptFilter, statusFilter, bBadgeFilter]);

  const latestCodeInputRef = useRef('');
  const codeLookupTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (codeLookupTimerRef.current) window.clearTimeout(codeLookupTimerRef.current);
    };
  }, []);

  const loadAuxCaches = useCallback(async () => {
    if (!client) return;
    const [cats, staff, statsRes] = await Promise.all([
      fetchAllCatalogForCache(client),
      fetchAuthorizedStaffOptions(client, authorizedMembers),
      fetchPromotionSummaryStats(client),
    ]);
    setCatalogCache(cats);
    setStaffOptions(staff);
    setPromoStats(statsRes);
  }, [client, authorizedMembers]);

  useEffect(() => {
    void loadAuxCaches();
  }, [loadAuxCaches]);

  const catalogMaps = useMemo(() => {
    const byCode = new Map<string, ProductCatalogItem>();
    const byBarcode = new Map<string, ProductCatalogItem>();
    for (const c of catalogCache) {
      const codeKey = normalizePromoLookupKey(c.productCode);
      const barKey = normalizePromoLookupKey(c.barcode);
      if (codeKey) byCode.set(codeKey, c);
      if (barKey) byBarcode.set(barKey, c);
    }
    return { byCode, byBarcode };
  }, [catalogCache]);

  const resolveLivePromotionRow = useCallback(
    (item: PromotionItem): PromotionItem => {
      const cat =
        catalogMaps.byCode.get(normalizePromoLookupKey(item.productCode)) ||
        (item.barcode
          ? catalogMaps.byBarcode.get(normalizePromoLookupKey(item.barcode))
          : undefined);
      if (!cat) return item;

      const liveRegularPrice = cat.price > 0 ? cat.price : item.regularPrice;
      const livePromoPrice = calcPromoPrice(liveRegularPrice, item.discountRate);
      return {
        ...item,
        barcode: cat.barcode || item.barcode,
        unit: cat.unit || item.unit,
        regularPrice: liveRegularPrice,
        promoPrice: livePromoPrice,
      };
    },
    [catalogMaps]
  );

  const visibleRows = useMemo(
    () => rows.map((r) => resolveLivePromotionRow(r)),
    [rows, resolveLivePromotionRow]
  );

  // Deduplicated shortened-name suggestions derived strictly from authorized users
  const ptSuggestionOptions = useMemo<PtSuggestionOption[]>(() => {
    const grouped = new Map<
      string,
      { shortName: string; shortAccented: string; shortFold: string; displayNames: Set<string> }
    >();

    const register = (rawShort: string, rawDisplay?: string) => {
      const cleanShort = (extractShortStaffName(rawShort) || rawShort).trim().replace(/\s+/g, ' ');
      const shortAccented = normalizeAccentedLower(cleanShort);
      const shortFold = normalizeSearchFold(cleanShort);
      if (!shortAccented || !shortFold) return;

      let entry = grouped.get(shortAccented);
      if (!entry) {
        entry = {
          shortName: cleanShort,
          shortAccented,
          shortFold,
          displayNames: new Set(),
        };
        grouped.set(shortAccented, entry);
      }
      const cleanDisplay = (rawDisplay || '').trim().replace(/\s+/g, ' ');
      if (cleanDisplay && normalizeAccentedLower(cleanDisplay) !== shortAccented) {
        entry.displayNames.add(cleanDisplay);
      }
    };

    for (const s of staffOptions) {
      register(s.shortName, s.displayName);
    }
    const userEmailNorm = user.email.trim().toLowerCase();
    const userIncluded = staffOptions.some(
      (s) => s.email.trim().toLowerCase() === userEmailNorm
    );
    if (!userIncluded && defaultShortPt) {
      register(defaultShortPt, user.displayName);
    }

    return Array.from(grouped.values())
      .map((entry) => {
        const displayNames = Array.from(entry.displayNames).sort((a, b) =>
          a.localeCompare(b, 'vi')
        );
        const combined = [entry.shortName, ...displayNames].join(' ');
        return {
          shortName: entry.shortName,
          shortAccented: entry.shortAccented,
          shortFold: entry.shortFold,
          displayNames,
          wordsFold: splitWords(normalizeSearchFold(combined)),
          wordsAccented: splitWords(normalizeAccentedLower(combined)),
        };
      })
      .sort((a, b) => a.shortName.localeCompare(b.shortName, 'vi'));
  }, [staffOptions, defaultShortPt, user.email, user.displayName]);

  const staffNameOptions = useMemo(
    () => ptSuggestionOptions.map((opt) => opt.shortName),
    [ptSuggestionOptions]
  );

  const filteredPtSuggestions = useMemo(() => {
    if (!ptFilter.trim()) return ptSuggestionOptions;
    return ptSuggestionOptions.filter((opt) => matchesPtSuggestion(opt, ptFilter));
  }, [ptSuggestionOptions, ptFilter]);

  const ptMatchMeta = useMemo(() => {
    const byAccented = new Map<string, PtSuggestionOption>();
    const byFold = new Map<string, PtSuggestionOption[]>();
    const byDisplayNameFold = new Map<string, PtSuggestionOption>();

    for (const opt of ptSuggestionOptions) {
      byAccented.set(opt.shortAccented, opt);
      const list = byFold.get(opt.shortFold) || [];
      list.push(opt);
      byFold.set(opt.shortFold, list);
      for (const dn of opt.displayNames) {
        const dnFold = normalizeSearchFold(dn);
        if (dnFold && !byDisplayNameFold.has(dnFold)) {
          byDisplayNameFold.set(dnFold, opt);
        }
      }
    }
    return { byAccented, byFold, byDisplayNameFold };
  }, [ptSuggestionOptions]);

  const matchesPtFilter = useCallback(
    (rowPtCode: string, query: string): boolean => {
      const qAccented = normalizeAccentedLower(query);
      const qFold = normalizeSearchFold(query);
      if (!qFold) return true;
      const hasDiacritics = qAccented !== qFold;

      const rowShort = extractShortStaffName(rowPtCode);
      const rowShortAccented = normalizeAccentedLower(rowShort);
      const rowShortFold = normalizeSearchFold(rowShort);
      if (!rowShortFold) return false;

      // 1) Exact match against known authorized user shortName or displayName
      const exactOpt =
        (hasDiacritics ? ptMatchMeta.byAccented.get(qAccented) : undefined) ||
        ptMatchMeta.byDisplayNameFold.get(qFold) ||
        (!hasDiacritics && (ptMatchMeta.byFold.get(qFold)?.length ?? 0) === 1
          ? ptMatchMeta.byFold.get(qFold)![0]
          : undefined);

      if (exactOpt) {
        if (hasDiacritics) {
          if (rowShortAccented === exactOpt.shortAccented) return true;
          // Allow unaccented stored PT codes (e.g. "Ha") when no tone collision exists
          const sameFoldOpts = ptMatchMeta.byFold.get(exactOpt.shortFold) || [];
          const rowIsUnaccented = rowShortAccented === rowShortFold;
          return sameFoldOpts.length <= 1 && rowIsUnaccented && rowShortFold === exactOpt.shortFold;
        }
        return rowShortFold === exactOpt.shortFold;
      }

      // 2) Fallback exact match when query matches a shortName not in authorized list
      const sameFoldList = ptMatchMeta.byFold.get(qFold) || [];
      if (sameFoldList.length > 0 && !hasDiacritics) {
        return rowShortFold === qFold;
      }

      // 3) Partial query: word-prefix matching only (never substring .includes, preventing "Hà" from matching "Nhàn")
      const qTokensFold = splitWords(qFold);
      const rowWordsFold = splitWords(normalizeSearchFold(`${rowShort} ${rowPtCode}`));
      const wordPrefixFold = qTokensFold.every((qt) =>
        rowWordsFold.some((w) => w.startsWith(qt))
      );
      if (wordPrefixFold) {
        if (!hasDiacritics) return true;
        const qTokensAcc = splitWords(qAccented);
        const rowWordsAcc = splitWords(normalizeAccentedLower(`${rowShort} ${rowPtCode}`));
        if (qTokensAcc.every((at) => rowWordsAcc.some((w) => w.startsWith(at)))) {
          return true;
        }
      }

      // 4) Match by authorized user full name prefix (e.g. typing "Nguyễn" finds rows of "Hà")
      return ptSuggestionOptions.some(
        (opt) => opt.shortFold === rowShortFold && matchesPtSuggestion(opt, query)
      );
    },
    [ptMatchMeta, ptSuggestionOptions]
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

    if (!hasPtFilter) {
      const res = await fetchPromotionsPage(client, {
        page,
        pageSize,
        search: debouncedSearch,
        statusFilter,
        onlyBBadge: bBadgeFilter,
      });
      if (res.error) onNotify('error', res.error);
      else {
        captureScrollAnchor();
        hasLoadedOnceRef.current = true;
        setRows(dedupePromotionsById(res.rows));
        setTotal(res.total);
        if (res.clampedPage && res.clampedPage !== page) {
          setPage(res.clampedPage);
        }
      }
    } else {
      const res = await fetchAllPromotionsForExport(client, {
        search: debouncedSearch,
        statusFilter,
        onlyBBadge: bBadgeFilter,
      });
      if (res.error) {
        onNotify('error', res.error);
      } else {
        const filtered = dedupePromotionsById(res.rows).filter((r) =>
          matchesPtFilter(r.ptCode, debouncedPt)
        );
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
    statusFilter,
    bBadgeFilter,
    matchesPtFilter,
    captureScrollAnchor,
    onNotify,
  ]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  useEffect(() => {
    if (!client) return;
    let active = true;
    void fetchLastManualSyncTime(client, 'promotions').then((remoteDate) => {
      if (!active || !remoteDate) return;
      setLastRealtimeSyncedAt((prev) => {
        if (prev && prev.getTime() >= remoteDate.getTime()) return prev;
        try {
          localStorage.setItem(PROMOS_SYNC_TIME_STORAGE_KEY, remoteDate.toISOString());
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
      localStorage.setItem(PROMOS_SYNC_TIME_STORAGE_KEY, clickedAt.toISOString());
    } catch {
      // Ignore storage errors
    }
    setRealtimeRefreshing(true);
    try {
      await Promise.all([
        loadAuxCaches(),
        loadRows(),
        saveManualSyncTime(client, 'promotions', clickedAt, user.email),
      ]);
      onLogActivity(
        'update',
        'manual_sync_promotions',
        `Cập nhật thủ công Chương trình khuyến mãi lúc ${formatRealtimeStamp(clickedAt)}`
      );
      onNotify(
        'success',
        `Đã cập nhật chương trình khuyến mãi theo thời gian thực lúc ${formatRealtimeStamp(clickedAt)}`
      );
    } finally {
      setRealtimeRefreshing(false);
    }
  };

  useScopedRealtime(client, Boolean(client), ['promotions', 'product_catalog'], () => {
    void loadAuxCaches();
    void loadRows();
  });

  const resetForm = useCallback(() => {
    if (codeLookupTimerRef.current) window.clearTimeout(codeLookupTimerRef.current);
    latestCodeInputRef.current = '';
    setEditingId(null);
    setForm({
      productCode: '',
      barcode: '',
      rawName: '',
      unit: 'Hộp',
      expDate: '',
      quantity: 1,
      discountRate: 10,
      regularPrice: 0,
      ptCode: defaultShortPt,
      status: 'active',
    });
  }, [defaultShortPt]);

  const isFormModalOpen = (formOpen || editingId !== null) && canEdit;

  const closeFormModal = useCallback(() => {
    setFormOpen(false);
    resetForm();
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

  const handleCodeLookup = (codeVal: string) => {
    setForm((p) => ({ ...p, productCode: codeVal }));
    latestCodeInputRef.current = codeVal;
    if (codeLookupTimerRef.current) {
      window.clearTimeout(codeLookupTimerRef.current);
      codeLookupTimerRef.current = null;
    }

    const key = normalizePromoLookupKey(codeVal);
    if (!key) return;

    const cat = catalogMaps.byCode.get(key) || catalogMaps.byBarcode.get(key);
    if (cat) {
      setForm((p) => ({
        ...p,
        productCode: cat.productCode,
        barcode: cat.barcode,
        rawName: cat.name,
        unit: cat.unit || p.unit,
        regularPrice: cat.price > 0 ? cat.price : p.regularPrice,
      }));
      return;
    }

    if (!client) return;
    codeLookupTimerRef.current = window.setTimeout(() => {
      void (async () => {
        const directCat = await lookupCatalogItemDirect(client, codeVal.trim());
        if (!directCat || latestCodeInputRef.current !== codeVal) return;
        setCatalogCache((prev) =>
          prev.some((c) => c.id === directCat.id) ? prev : [...prev, directCat]
        );
        setForm((p) => ({
          ...p,
          productCode: directCat.productCode,
          barcode: directCat.barcode,
          rawName: directCat.name,
          unit: directCat.unit || p.unit,
          regularPrice: directCat.price > 0 ? directCat.price : p.regularPrice,
        }));
      })();
    }, 220);
  };

  const startEditItem = (rawItem: PromotionItem) => {
    const item = resolveLivePromotionRow(rawItem);
    setFormOpen(false);
    setEditingId(item.id);
    setForm({
      productCode: item.productCode,
      barcode: item.barcode,
      rawName: item.hasBBadge ? `${item.productName} (B)` : item.productName,
      unit: item.unit || 'Hộp',
      expDate: item.expDate,
      quantity: item.quantity,
      discountRate: item.discountRate,
      regularPrice: item.regularPrice,
      ptCode: extractShortStaffName(item.ptCode) || defaultShortPt,
      status: item.status,
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || saving) return;
    if (!form.productCode.trim() || !form.rawName.trim()) {
      onNotify('error', 'Nhập Mã hàng và Tên hàng.');
      return;
    }
    const parsed = parseTrailingBadgeB(form.rawName);
    const shortPt = extractShortStaffName(form.ptCode) || defaultShortPt;
    setSaving(true);
    try {
      const res = await upsertPromotionItem(client, {
        id: editingId || undefined,
        productCode: form.productCode,
        barcode: form.barcode,
        productName: parsed.cleanName,
        hasBBadge: parsed.hasBBadge,
        unit: form.unit,
        expDate: form.expDate,
        quantity: form.quantity,
        discountRate: form.discountRate,
        regularPrice: form.regularPrice,
        ptCode: shortPt,
        status: form.status,
        updatedBy: user.email,
      });
      if (res.error) {
        onNotify('error', res.error);
        return;
      }
      onNotify(
        'success',
        editingId
          ? `Đã cập nhật khuyến mãi mã ${form.productCode}`
          : `Đã lưu khuyến mãi cho mã ${form.productCode}`
      );
      onLogActivity(
        editingId ? 'update' : 'create',
        form.productCode,
        `${editingId ? 'Sửa' : 'Thêm'} KM ${form.productCode} (${formatDiscountRateLabel(form.discountRate)})`
      );
      captureScrollAnchor(editingId);
      closeFormModal();
      void loadRows();
      void loadAuxCaches();
    } finally {
      setSaving(false);
    }
  };

  const handleInlineStatusChange = async (
    item: PromotionItem,
    nextStatus: PromotionItem['status']
  ) => {
    if (!client || !canEdit || item.status === nextStatus) return;
    setRows((prev) =>
      prev.map((row) => (row.id === item.id ? { ...row, status: nextStatus } : row))
    );
    const res = await upsertPromotionItem(client, {
      ...item,
      status: nextStatus,
      updatedBy: user.email,
    });
    if (res.error) {
      onNotify('error', res.error);
      void loadRows();
      return;
    }
    const label =
      nextStatus === 'active'
        ? 'Đang áp dụng'
        : nextStatus === 'ended'
          ? 'Đã kết thúc'
          : 'Sắp diễn ra';
    onNotify('success', `Đã chuyển trạng thái mã ${item.productCode} sang "${label}".`);
    onLogActivity('update', item.id, `Đổi trạng thái KM ${item.productCode} -> ${label}`);
    void loadRows();
    void loadAuxCaches();
  };

  const handlePromoSyncUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !client) return;

    setSyncingPromo(true);
    try {
      const sheet = await readExcelSheetRows(file);
      if (sheet.length <= 1) {
        onNotify('error', 'File Excel không có dòng dữ liệu nào.');
        return;
      }

      const resolve = buildColumnIndexResolver(sheet[0]);
      const codeCol = resolve([/^ma hang$/, /product.?code|sku/], 1);
      const barcodeCol = resolve([/^ma vach$/, /barcode/], -1);
      const nameCol = resolve([/^ten hang/, /ten sp|ten san pham|product.?name/], -1);
      const badgeCol = resolve([/bieu tuong|badge/], -1);
      const unitCol = resolve([/^dvt$/, /don vi|^unit$/], -1);
      const expCol = resolve([/^hsd$/, /han su dung|exp/], nameCol === 2 ? 3 : 2);
      const qtyCol = resolve([/^so luong$/, /^sl$/, /quantity|qty/], nameCol === 2 ? 4 : 3);
      const rateCol = resolve([/ty le km|khuyen mai|% km|discount/], nameCol === 2 ? 5 : 4);
      const priceCol = resolve([/gia ban|gia goc|regular.?price/], -1);
      const ptCol = resolve([/nguoi pt|phu trach|pt/], nameCol === 2 ? 6 : 5);

      let latestCatalogList = catalogCache;
      if (latestCatalogList.length === 0) {
        latestCatalogList = await fetchAllCatalogForCache(client);
        if (latestCatalogList.length > 0) {
          setCatalogCache(latestCatalogList);
        }
      }
      const syncCatalogByCode = new Map<string, ProductCatalogItem>();
      const syncCatalogByBarcode = new Map<string, ProductCatalogItem>();
      for (const c of latestCatalogList) {
        const ck = normalizePromoLookupKey(c.productCode);
        const bk = normalizePromoLookupKey(c.barcode);
        if (ck) syncCatalogByCode.set(ck, c);
        if (bk) syncCatalogByBarcode.set(bk, c);
      }

      const syncRes = await fetchAllPromotionsForSync(client);
      if (syncRes.error) {
        onNotify('error', syncRes.error);
        return;
      }

      const existingByCode = new Map<string, PromotionItem[]>();
      for (const p of syncRes.rows) {
        const key = normalizePromoLookupKey(p.productCode);
        const list = existingByCode.get(key) || [];
        list.push(p);
        existingByCode.set(key, list);
      }

      const toInsert: PromoSyncPreview['toInsert'] = [];
      const toUpdate: PromoSyncPreview['toUpdate'] = [];
      const queuedInsertKeys = new Set<string>();
      const queuedUpdateIds = new Set<string>();
      let skippedCount = 0;
      let totalRows = 0;

      for (const r of sheet.slice(1)) {
        const rawCode = normalizeCellString(r[codeCol]);
        if (!rawCode) continue;
        totalRows += 1;

        const codeKey = normalizePromoLookupKey(rawCode);
        let cat = syncCatalogByCode.get(codeKey) || syncCatalogByBarcode.get(codeKey);
        if (!cat) {
          const directCat = await lookupCatalogItemDirect(client, rawCode);
          if (directCat) {
            cat = directCat;
            syncCatalogByCode.set(normalizePromoLookupKey(directCat.productCode), directCat);
            if (directCat.barcode) {
              syncCatalogByBarcode.set(normalizePromoLookupKey(directCat.barcode), directCat);
            }
          }
        }
        const code = cat?.productCode || rawCode;

        const excelBarcode = barcodeCol >= 0 ? normalizeCellString(r[barcodeCol]) : '';
        const excelRawName = nameCol >= 0 ? normalizeCellString(r[nameCol]) : '';
        const excelBadge = badgeCol >= 0 ? normalizeCellString(r[badgeCol]) : '';
        const excelUnit = unitCol >= 0 ? normalizeCellString(r[unitCol]) : '';
        const expDate = normalizeExcelDate(r[expCol]);
        const quantity = Math.max(0, Math.round(normalizeCellNumber(r[qtyCol], 1)));
        const discountRate = parsePromotionDiscountRate(r[rateCol]);
        const excelPrice = priceCol >= 0 ? normalizeCellNumber(r[priceCol], 0) : 0;
        const rawPt = ptCol >= 0 ? normalizeCellString(r[ptCol]) : '';
        const ptCode = extractShortStaffName(rawPt) || defaultShortPt;

        const combinedRawName = excelRawName || cat?.name || code;
        const parsed = parseTrailingBadgeB(combinedRawName);
        const hasBBadge =
          parsed.hasBBadge || excelBadge.trim().toUpperCase() === 'B';
        const barcode = cat?.barcode || excelBarcode || '';
        const unit = cat?.unit || excelUnit || 'Hộp';
        const catalogPrice = cat && cat.price > 0 ? cat.price : 0;
        const regularPrice = catalogPrice > 0 ? catalogPrice : excelPrice;

        const sameCodeRows = existingByCode.get(normalizePromoLookupKey(code)) || [];
        if (sameCodeRows.length === 0) {
          // New product code not yet in Promotions -> add as Đang áp dụng
          const insKey = `${normalizePromoLookupKey(code)}|${expDate}|${discountRate}`;
          if (!queuedInsertKeys.has(insKey)) {
            queuedInsertKeys.add(insKey);
            toInsert.push({
              productCode: code,
              barcode,
              productName: parsed.cleanName,
              hasBBadge,
              unit,
              expDate,
              quantity,
              discountRate,
              regularPrice,
              ptCode,
              status: 'active',
              updatedBy: user.email,
            });
          } else {
            skippedCount += 1;
          }
          continue;
        }

        const sameExpRow = sameCodeRows.find((p) => p.expDate === expDate);
        if (!sameExpRow) {
          // Product code exists, but with a DIFFERENT HSD -> insert as new active row
          const insKey = `${normalizePromoLookupKey(code)}|${expDate}|${discountRate}`;
          if (!queuedInsertKeys.has(insKey)) {
            queuedInsertKeys.add(insKey);
            toInsert.push({
              productCode: code,
              barcode,
              productName: parsed.cleanName,
              hasBBadge,
              unit,
              expDate,
              quantity,
              discountRate,
              regularPrice: regularPrice || sameCodeRows[0].regularPrice || 0,
              ptCode,
              status: 'active',
              updatedBy: user.email,
            });
          } else {
            skippedCount += 1;
          }
          continue;
        }

        // Same product code + same HSD: update discountRate if changed (guard unique key collision)
        if (sameExpRow.discountRate !== discountRate) {
          const collides = sameCodeRows.some(
            (other) =>
              other.id !== sameExpRow.id &&
              other.expDate === expDate &&
              other.discountRate === discountRate
          );
          if (!collides && !queuedUpdateIds.has(sameExpRow.id)) {
            queuedUpdateIds.add(sameExpRow.id);
            const finalRegularPrice =
              regularPrice > 0 ? regularPrice : sameExpRow.regularPrice;
            toUpdate.push({
              id: sameExpRow.id,
              productCode: sameExpRow.productCode,
              barcode: barcode || sameExpRow.barcode,
              productName: parsed.cleanName || sameExpRow.productName,
              hasBBadge: hasBBadge || sameExpRow.hasBBadge,
              unit: unit || sameExpRow.unit,
              expDate,
              oldDiscountRate: sameExpRow.discountRate,
              discountRate,
              quantity,
              ptCode,
              regularPrice: finalRegularPrice,
              promoPrice: calcPromoPrice(finalRegularPrice, discountRate),
            });
          } else {
            skippedCount += 1;
          }
        } else {
          skippedCount += 1;
        }
      }

      setPromoSyncPreview({
        fileName: file.name,
        totalRows,
        toInsert,
        toUpdate,
        skippedCount,
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lỗi đọc file Excel CTKM.');
    } finally {
      setSyncingPromo(false);
    }
  };

  const handleConfirmPromoSync = async () => {
    if (!client || !promoSyncPreview) return;
    setSyncingPromo(true);
    const res = await batchSyncActivePromotions(client, {
      toInsert: promoSyncPreview.toInsert,
      toUpdate: promoSyncPreview.toUpdate.map((u) => ({
        id: u.id,
        discountRate: u.discountRate,
        quantity: u.quantity,
        ptCode: u.ptCode,
        regularPrice: u.regularPrice,
      })),
    });
    setSyncingPromo(false);

    if (res.error) {
      onNotify('error', res.error);
      return;
    }

    onNotify(
      'success',
      `Đã cập nhật CTKM (Đang áp dụng): Thêm mới ${res.inserted} dòng, cập nhật tỷ lệ KM ${res.updated} dòng, bỏ qua ${promoSyncPreview.skippedCount} dòng không đổi.`
    );
    onLogActivity(
      'update',
      'promo_smart_sync',
      `Cập nhật CTKM (+${res.inserted} mới, ~${res.updated} đổi tỷ lệ KM)`
    );
    setPromoSyncPreview(null);
    void loadRows();
    void loadAuxCaches();
  };

  const previewPromoPrice = calcPromoPrice(form.regularPrice, form.discountRate);

  const handleFullExport = async (format: 'png' | 'pdf' | 'excel') => {
    if (!client) return;
    if (format === 'png' && !canExportImage) return;
    if (format === 'pdf' && !canExportPdf) return;
    if (format === 'excel' && !canExportExcel) return;

    setExporting(true);
    try {
      const res = await fetchAllPromotionsForExport(client, {
        search: debouncedSearch,
        statusFilter,
        onlyBBadge: bBadgeFilter,
      });
      if (res.error) {
        onNotify('error', res.error);
        return;
      }
      const hasPtFilter = debouncedPt.trim().length > 0;
      const filteredRows = dedupePromotionsById(res.rows).filter(
        (r) => !hasPtFilter || matchesPtFilter(r.ptCode, debouncedPt)
      );

      if (filteredRows.length === 0) {
        onNotify('info', 'Không có dòng khuyến mãi nào khớp bộ lọc để xuất.');
        return;
      }

      const exportList = filteredRows.map((r) => resolveLivePromotionRow(r));

      if (format === 'excel') {
        const f = await exportPromotionsToExcel(exportList, exportOrientation);
        onNotify('success', `Đã xuất ${f} (${exportList.length} dòng)`);
        onLogActivity('export', f, `Xuất Excel Khuyến mãi (${exportList.length} dòng)`);
        return;
      }

      let activeCount = 0;
      let scheduledCount = 0;
      let endedCount = 0;

      const exportRows: StructuredExportSpec['rows'] = exportList.map((r, idx) => {
        if (r.status === 'active') activeCount += 1;
        else if (r.status === 'scheduled') scheduledCount += 1;
        else endedCount += 1;

        const isEnded = r.status === 'ended';
        const statusBadge =
          r.status === 'active'
            ? { label: 'Đang áp dụng', tone: 'emerald' as const }
            : r.status === 'scheduled'
              ? { label: 'Sắp diễn ra', tone: 'blue' as const }
              : { label: 'Đã kết thúc', tone: 'slate' as const };

        return {
          meta: {
            tone: isEnded ? 'muted' : 'default',
            strikethrough: isEnded,
            mobileTitle: `${r.productCode} · ${r.productName}`,
            badge: statusBadge,
          },
          cells: [
            idx + 1,
            {
              text: r.productCode,
              subText: r.barcode || undefined,
            },
            {
              text: r.productName,
              badge: r.hasBBadge ? { label: 'Biểu tượng B', tone: 'amber' } : undefined,
            },
            r.unit || '—',
            formatViDate(r.expDate),
            r.quantity,
            {
              text: formatDiscountRateLabel(r.discountRate),
              textTone: isEnded ? 'muted' : 'default',
            },
            {
              text: r.regularPrice.toLocaleString('vi-VN'),
              strikethrough: !isBuyOneGetOneRate(r.discountRate),
              textTone: 'muted',
            },
            {
              text: r.promoPrice.toLocaleString('vi-VN'),
              textTone: isEnded ? 'muted' : 'success',
            },
            extractShortStaffName(r.ptCode) || '—',
            {
              text: '',
              badge: statusBadge,
            },
          ],
        };
      });

      const statusText =
        statusFilter === 'active'
          ? 'Đang áp dụng'
          : statusFilter === 'scheduled'
            ? 'Sắp diễn ra'
            : statusFilter === 'ended'
              ? 'Đã kết thúc'
              : 'Mọi trạng thái';

      const ptSubtitle = hasPtFilter ? ` · Người PT: ${debouncedPt.trim()}` : '';

      const spec: StructuredExportSpec = {
        title: 'CHƯƠNG TRÌNH KHUYẾN MÃI',
        subtitle: `Trạng thái: ${statusText}${ptSubtitle} · Mua 1 tặng 1: Giá KM = Giá bán · Tổng ${exportList.length} dòng`,
        fileBaseName: 'chuong-trinh-khuyen-mai',
        summaryChips: [
          { label: 'Tổng dòng', value: String(exportList.length), tone: 'blue' },
          { label: 'Đang áp dụng', value: String(activeCount), tone: 'emerald' },
          ...(scheduledCount > 0
            ? [{ label: 'Sắp diễn ra', value: String(scheduledCount), tone: 'blue' as const }]
            : []),
          ...(endedCount > 0
            ? [{ label: 'Đã kết thúc', value: String(endedCount), tone: 'slate' as const }]
            : []),
        ],
        columns: [
          { header: 'STT', width: 38, align: 'center' },
          { header: 'Mã hàng', width: 92 },
          { header: 'Tên hàng', width: 195 },
          { header: 'ĐVT', width: 48 },
          { header: 'HSD', width: 78 },
          { header: 'SL', width: 42, align: 'right' },
          { header: 'Tỷ lệ KM', width: 74, align: 'right' },
          { header: 'Giá bán', width: 82, align: 'right' },
          { header: 'Giá KM', width: 82, align: 'right' },
          { header: 'Người PT', width: 72 },
          { header: 'Trạng thái', width: 92, align: 'center' },
        ],
        rows: exportRows,
        footerNote: `Chương trình khuyến mãi · ${exportList.length} sản phẩm`,
      };

      setPreviewState({
        open: true,
        mode: format === 'png' ? 'image' : 'pdf',
        spec,
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lỗi xuất dữ liệu khuyến mãi.');
    } finally {
      setExporting(false);
    }
  };

  const canShowAnyExport =
    canExport && (canExportImage || canExportPdf || canExportExcel);

  const hasCustomPtOption = Boolean(
    form.ptCode &&
      !staffNameOptions.some((name) => name.toLowerCase() === form.ptCode.toLowerCase())
  );
  const isModalBogo = isBuyOneGetOneRate(form.discountRate);

  useEffect(() => {
    const unsub = subscribePromoProposals(
      (items) => {
        setPromoProposals(items);
      },
      (err) => {
        console.error('subscribePromoProposals error in PromotionsTab:', err);
      }
    );
    return () => unsub();
  }, []);

  const resolveProposalStaff = useCallback(
    (ptCode: string) => {
      const rowShortPt = extractShortStaffName(ptCode) || defaultShortPt || 'NV';
      const matchedStaff =
        staffOptions.find(
          (s) => normalizePromoLookupKey(s.shortName) === normalizePromoLookupKey(rowShortPt)
        ) ||
        staffOptions.find(
          (s) => normalizePromoLookupKey(s.email) === normalizePromoLookupKey(user.email)
        );
      const resolvedEmail = matchedStaff?.email || user.email;
      const resolvedUid =
        normalizePromoLookupKey(resolvedEmail) === normalizePromoLookupKey(user.email)
          ? user.uid
          : resolvedEmail
            ? emailToKey(resolvedEmail)
            : user.uid;
      return { rowShortPt, resolvedEmail, resolvedUid };
    },
    [staffOptions, defaultShortPt, user.email, user.uid]
  );

  const proposalDuplicateMatches = useMemo(() => {
    if (!proposalModalItem) return [];
    return findMatchingPromoProposals(promoProposals, {
      productCode: proposalModalItem.productCode,
      expDate: proposalForm.expDate,
      oldDiscountRate: proposalForm.oldDiscountRate,
      isOldBuyOneGetOne: proposalForm.isOldBuyOneGetOne,
      isParallelPromo: proposalForm.isParallelPromo,
      proposalDate: formatYmd(new Date()),
      staffUid: proposalForm.staffUid,
      staffEmail: proposalForm.staffEmail,
      staffShortName: proposalForm.staffShortName,
    });
  }, [
    promoProposals,
    proposalModalItem,
    proposalForm.expDate,
    proposalForm.oldDiscountRate,
    proposalForm.isOldBuyOneGetOne,
    proposalForm.isParallelPromo,
    proposalForm.staffUid,
    proposalForm.staffEmail,
    proposalForm.staffShortName,
  ]);

  useEffect(() => {
    setProposalConfirmDuplicate(false);
  }, [
    proposalModalItem?.id,
    proposalForm.expDate,
    proposalForm.oldDiscountRate,
    proposalForm.isOldBuyOneGetOne,
    proposalForm.isParallelPromo,
  ]);

  const closeProposalModal = useCallback(() => {
    if (proposalSaving) return;
    setProposalModalItem(null);
    setProposalConfirmDuplicate(false);
  }, [proposalSaving]);

  useEffect(() => {
    if (!proposalModalItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !proposalSaving) {
        closeProposalModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [proposalModalItem, proposalSaving, closeProposalModal]);

  const openProposalModal = (item: PromotionItem) => {
    markInteraction();
    const { rowShortPt, resolvedEmail, resolvedUid } = resolveProposalStaff(item.ptCode);

    const isOldBogo = isBuyOneGetOneRate(item.discountRate);
    const oldRate = isOldBogo
      ? 0
      : Math.max(0, Math.min(100, Number(item.discountRate) || 0));
    const isParallel = Boolean(item.hasBBadge);
    const todayYmd = formatYmd(new Date());

    const existingMatches = findMatchingPromoProposals(promoProposals, {
      productCode: item.productCode,
      expDate: item.expDate,
      oldDiscountRate: oldRate,
      isOldBuyOneGetOne: isOldBogo,
      isParallelPromo: isParallel,
      proposalDate: todayYmd,
      staffUid: resolvedUid,
      staffEmail: resolvedEmail,
      staffShortName: rowShortPt,
    });

    setProposalConfirmDuplicate(false);
    setProposalModalItem(item);
    setProposalForm({
      staffUid: resolvedUid,
      staffEmail: resolvedEmail,
      staffShortName: rowShortPt,
      quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
      expDate: item.expDate || '',
      oldDiscountRate: oldRate,
      isOldBuyOneGetOne: isOldBogo,
      isParallelPromo: isParallel,
      regularPrice: Math.max(0, Math.round(Number(item.regularPrice) || 0)),
      reason: '',
    });

    if (existingMatches.length > 0) {
      onNotify(
        'info',
        `Cảnh báo trùng lặp: Mã ${item.productCode}${item.expDate ? ` (HSD ${formatViDate(item.expDate)})` : ''} cùng tỷ lệ cũ, chế độ CTKM, ngày ${formatViDate(todayYmd)} và NV ${rowShortPt} đã được đề xuất (${existingMatches.length} dòng).`
      );
    }
  };

  const handleSubmitProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!proposalModalItem || proposalSaving) return;

    const cleanCode = proposalModalItem.productCode.trim();
    const cleanName = stripTrailingBadgeB(proposalModalItem.productName) || cleanCode;
    const cleanReason = proposalForm.reason.trim();
    if (!cleanCode) {
      onNotify('error', 'Thiếu Mã hàng để tạo đề xuất CTKM.');
      return;
    }
    if (!cleanReason) {
      onNotify('error', 'Vui lòng nhập Lý do chạy CTKM.');
      return;
    }
    if (proposalDuplicateMatches.length > 0 && !proposalConfirmDuplicate) {
      onNotify(
        'info',
        `Đề xuất mã ${cleanCode}${proposalForm.expDate ? ` (HSD ${formatViDate(proposalForm.expDate)})` : ''} bị trùng lặp (cùng Mã hàng, HSD, tỷ lệ cũ, chế độ CTKM, ngày gửi & nhân sự). Vui lòng tick xác nhận trùng lặp nếu vẫn muốn gửi.`
      );
      return;
    }

    const cleanQty = Math.max(1, Math.round(Number(proposalForm.quantity) || 1));
    const isOldBogo = Boolean(proposalForm.isOldBuyOneGetOne);
    const oldRate = isOldBogo
      ? 0
      : Math.max(0, Math.min(100, Number(proposalForm.oldDiscountRate) || 0));
    const cleanPrice = Math.max(0, Math.round(Number(proposalForm.regularPrice) || 0));

    setProposalSaving(true);
    try {
      const proposalId = await createPromoProposal({
        proposalDate: formatYmd(new Date()),
        staffUid: proposalForm.staffUid || user.uid,
        staffEmail: proposalForm.staffEmail || user.email,
        staffShortName: proposalForm.staffShortName || defaultShortPt || 'NV',
        productCode: cleanCode,
        barcode: proposalModalItem.barcode.trim(),
        productName: cleanName,
        isParallelPromo: Boolean(proposalForm.isParallelPromo),
        unit: proposalModalItem.unit.trim() || 'Hộp',
        quantity: cleanQty,
        expDate: proposalForm.expDate.trim(),
        oldDiscountRate: oldRate,
        isOldBuyOneGetOne: isOldBogo,
        newDiscountRate: 0,
        isBuyOneGetOne: false,
        regularPrice: cleanPrice,
        reason: cleanReason,
        status: 'pending',
        sourceExpiryId: null,
        approvedBy: '',
        updatedBy: user.email,
      });

      const oldRateText = formatProposalDiscountLabel(oldRate, isOldBogo);
      onNotify(
        'success',
        `Đã gửi đề xuất CTKM mã ${cleanCode} (Tỷ lệ cũ: ${oldRateText}) vào mục Chờ duyệt.`
      );
      onLogActivity(
        'create',
        proposalId,
        `Đề xuất CTKM từ Chương trình KM mã ${cleanCode} (SL ${cleanQty}, TL cũ ${oldRateText})`
      );
      setProposalModalItem(null);
      setProposalConfirmDuplicate(false);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể gửi đề xuất CTKM.'
      );
    } finally {
      setProposalSaving(false);
    }
  };

  return (
    <div className="space-y-4" onMouseMove={markInteraction} onKeyDown={markInteraction}>
      {/* Top Realtime Status Banner */}
      <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="h-2.5 w-2.5 rounded-full bg-emerald-500 shrink-0 animate-pulse" />
          <p className="text-xs sm:text-sm font-medium text-emerald-950">
            {lastRealtimeSyncedAt ? (
              <>
                Đã cập nhật chương trình khuyến mãi theo thời gian thực lúc{' '}
                <span className="font-mono font-bold tabular-nums text-emerald-800">
                  {formatRealtimeStamp(lastRealtimeSyncedAt)}
                </span>
              </>
            ) : (
              <>
                Nhấn &quot;Cập nhật ngay&quot; để cập nhật chương trình khuyến mãi lúc{' '}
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

      {/* Weekly / Monthly Promotion Alert Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <button
          type="button"
          onClick={() => {
            markInteraction();
            setStatusFilter('active');
            setPage(1);
          }}
          className={`text-left rounded-xl border p-3.5 transition-colors flex items-center justify-between gap-3 ${
            statusFilter === 'active'
              ? 'border-emerald-300 bg-emerald-50/90 ring-1 ring-emerald-200'
              : 'border-emerald-200 bg-emerald-50/50 hover:bg-emerald-50'
          }`}
        >
          <div className="min-w-0">
            <p className="text-xs font-semibold text-emerald-800">
              CTKM Đang áp dụng
            </p>
            <p className="mt-0.5 text-2xl font-bold text-emerald-900 tabular-nums">
              {promoStats ? promoStats.activeTotal : '—'}
              <span className="ml-1.5 text-xs font-medium text-emerald-700">mã</span>
            </p>
            <p className="mt-0.5 text-[11px] text-emerald-800/80 tabular-nums">
              Tuần này: {promoStats ? promoStats.activeThisWeek : '—'} · Tháng{' '}
              {promoStats?.monthLabel || ''}: {promoStats ? promoStats.activeThisMonth : '—'}
              {promoStats && promoStats.activeExpiringThisWeek > 0
                ? ` · HSD tuần này: ${promoStats.activeExpiringThisWeek}`
                : ''}
            </p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
            <Tag className="h-5 w-5" />
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            markInteraction();
            setStatusFilter('ended');
            setPage(1);
          }}
          className={`text-left rounded-xl border p-3.5 transition-colors flex items-center justify-between gap-3 ${
            statusFilter === 'ended'
              ? 'border-amber-300 bg-amber-50/90 ring-1 ring-amber-200'
              : 'border-amber-200 bg-amber-50/50 hover:bg-amber-50'
          }`}
        >
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber-800">
              CTKM đã kết thúc (Tuần)
            </p>
            <p className="mt-0.5 text-2xl font-bold text-amber-900 tabular-nums">
              {promoStats ? promoStats.endedThisWeek : '—'}
              <span className="ml-1.5 text-xs font-medium text-amber-700">mã</span>
            </p>
            <p className="mt-0.5 text-[11px] text-amber-800/80 tabular-nums">
              {promoStats
                ? `${formatViDate(promoStats.weekStart)} – ${formatViDate(promoStats.weekEnd)}`
                : 'Tuần hiện tại'}
            </p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
            <CheckCircle2 className="h-5 w-5" />
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            markInteraction();
            setStatusFilter('ended');
            setPage(1);
          }}
          className="text-left rounded-xl border border-slate-200 bg-slate-50/80 hover:bg-slate-100/80 p-3.5 transition-colors flex items-center justify-between gap-3"
        >
          <div className="min-w-0">
            <p className="text-xs font-semibold text-slate-700">
              CTKM đã kết thúc (Tháng)
            </p>
            <p className="mt-0.5 text-2xl font-bold text-slate-900 tabular-nums">
              {promoStats ? promoStats.endedThisMonth : '—'}
              <span className="ml-1.5 text-xs font-medium text-slate-600">mã</span>
            </p>
            <p className="mt-0.5 text-[11px] text-slate-600 tabular-nums">
              Tháng {promoStats?.monthLabel || 'hiện tại'} · Tổng đã kết thúc:{' '}
              {promoStats ? promoStats.endedTotal : '—'}
            </p>
          </div>
          <div className="h-10 w-10 rounded-lg bg-slate-200/80 text-slate-700 flex items-center justify-center shrink-0">
            <CalendarCheck className="h-5 w-5" />
          </div>
        </button>
      </div>

      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    resetForm();
                    setFormOpen(true);
                  }}
                  className="min-h-[40px] px-3.5 py-2 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 inline-flex items-center gap-1.5"
                >
                  <Plus className="h-4 w-4" />
                  <span>Thêm KM mới</span>
                </button>
                <label className="min-h-[40px] px-3 py-2 rounded-lg border border-blue-200 bg-blue-50 text-xs sm:text-sm font-medium text-blue-800 hover:bg-blue-100 inline-flex items-center gap-1.5 cursor-pointer">
                  <Upload className="h-3.5 w-3.5 text-blue-600" />
                  <span>{syncingPromo ? 'Đang lọc...' : 'Cập nhật CTKM (Đang áp dụng)'}</span>
                  <input
                    type="file"
                    accept=".xlsx"
                    disabled={syncingPromo}
                    onChange={handlePromoSyncUpload}
                    className="hidden"
                  />
                </label>
              </>
            )}

            <button
              type="button"
              onClick={() =>
                void downloadPromotionTemplate(staffNameOptions)
              }
              className="min-h-[40px] px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Mẫu Excel</span>
            </button>

            {canDelete && total > 0 && (
              <button
                type="button"
                onClick={() => setConfirmDeleteAll(true)}
                className="min-h-[40px] px-3 py-2 rounded-lg border border-red-200 bg-red-50 text-xs sm:text-sm font-medium text-red-700 hover:bg-red-100 inline-flex items-center gap-1.5"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Xóa toàn bộ</span>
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
              disabled={total === 0}
              compact
            />
          )}
        </div>

        {/* Filter Bar */}
        <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => {
                markInteraction();
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Tìm mã hàng, mã vạch, tên hàng..."
              className="w-full min-h-[40px] pl-9 pr-3 py-1.5 text-sm border border-slate-300 rounded-lg"
            />
          </div>

          {/* Dedicated Người PT Filter with Authorized-User Short-Name Suggestions */}
          <div ref={ptComboRef} className="relative min-w-[200px] sm:w-56">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={ptFilter}
              onFocus={() => {
                markInteraction();
                setPtComboOpen(true);
              }}
              onClick={() => {
                markInteraction();
                setPtComboOpen(true);
              }}
              onChange={(e) => {
                markInteraction();
                setPtFilter(e.target.value);
                setPtComboOpen(true);
                setPage(1);
              }}
              placeholder="Lọc Người PT..."
              aria-label="Lọc theo Người PT"
              className="w-full min-h-[40px] pl-8 pr-14 py-1.5 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
              {ptFilter && (
                <button
                  type="button"
                  onClick={() => {
                    markInteraction();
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
                onClick={() => {
                  markInteraction();
                  setPtComboOpen((v) => !v);
                }}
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
                    markInteraction();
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
                      key={opt.shortAccented}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        markInteraction();
                        setPtFilter(opt.shortName);
                        setPage(1);
                        setPtComboOpen(false);
                      }}
                      className={`w-full text-left px-3 py-2 text-xs sm:text-sm hover:bg-blue-50 flex items-center justify-between gap-2 ${
                        normalizeAccentedLower(ptFilter) === opt.shortAccented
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
            value={statusFilter}
            onChange={(e) => {
              markInteraction();
              setStatusFilter(e.target.value as typeof statusFilter);
              setPage(1);
            }}
            className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
          >
            <option value="ALL">Mọi trạng thái</option>
            <option value="active">Đang áp dụng</option>
            <option value="scheduled">Sắp diễn ra</option>
            <option value="ended">Đã kết thúc</option>
          </select>

          <select
            value={bBadgeFilter}
            onChange={(e) => {
              markInteraction();
              setBBadgeFilter(e.target.value as typeof bBadgeFilter);
              setPage(1);
            }}
            className="min-h-[40px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
          >
            <option value="ALL">Tất cả biểu tượng</option>
            <option value="YES">Chứa biểu tượng B</option>
            <option value="NO">Không có biểu tượng B</option>
          </select>
        </div>

        {/* Smart Active Promotion Diff Preview */}
        {promoSyncPreview && (
          <div className="pt-4 border-t border-blue-200 bg-blue-50/70 -mx-4 px-4 pb-3 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <Sparkles className="h-5 w-5 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    Kết quả lọc thông minh CTKM (Trạng thái: Đang áp dụng) — {promoSyncPreview.fileName}
                  </h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Tổng {promoSyncPreview.totalRows} dòng đọc được: thêm mới{' '}
                    <strong className="text-emerald-700">{promoSyncPreview.toInsert.length}</strong>{' '}
                    mã/HSD mới · cập nhật tỷ lệ KM{' '}
                    <strong className="text-blue-700">{promoSyncPreview.toUpdate.length}</strong>{' '}
                    dòng · bỏ qua{' '}
                    <strong className="text-slate-700">{promoSyncPreview.skippedCount}</strong>{' '}
                    dòng không thay đổi.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPromoSyncPreview(null)}
                className="p-1 text-slate-500 hover:text-slate-800"
                aria-label="Đóng xem trước"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {(promoSyncPreview.toInsert.length > 0 || promoSyncPreview.toUpdate.length > 0) && (
              <>
                <div className="hidden md:block max-h-80 overflow-auto bg-white border border-slate-200 rounded-lg">
                  <table className="w-full min-w-[980px] text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-slate-50 z-10">
                      <tr className="border-b border-slate-200 text-slate-600 font-semibold">
                        <th className="py-2 px-3 whitespace-nowrap">Thao tác</th>
                        <th className="py-2 px-3 whitespace-nowrap">Mã hàng</th>
                        <th className="py-2 px-3 whitespace-nowrap">Mã vạch</th>
                        <th className="py-2 px-3 min-w-[180px]">Tên hàng</th>
                        <th className="py-2 px-3 text-right whitespace-nowrap">SL</th>
                        <th className="py-2 px-3 whitespace-nowrap">HSD</th>
                        <th className="py-2 px-3 text-right whitespace-nowrap">Tỷ lệ KM</th>
                        <th className="py-2 px-3 text-right whitespace-nowrap">Giá bán</th>
                        <th className="py-2 px-3 text-right whitespace-nowrap">Giá KM</th>
                        <th className="py-2 px-3 whitespace-nowrap">Người PT</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {promoSyncPreview.toInsert.map((ins, i) => {
                        const insPromoPrice = calcPromoPrice(
                          ins.regularPrice,
                          ins.discountRate
                        );
                        return (
                          <tr key={`ins-${i}`} className="hover:bg-emerald-50/30">
                            <td className="py-2 px-3 font-semibold text-emerald-700 whitespace-nowrap">
                              + Thêm mới
                            </td>
                            <td className="py-2 px-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                              {ins.productCode}
                            </td>
                            <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">
                              {ins.barcode || '—'}
                            </td>
                            <td className="py-2 px-3 text-slate-800 font-medium">
                              <span>{ins.productName}</span>
                              {ins.hasBBadge && (
                                <span className="ml-1 inline-flex items-center justify-center h-4 min-w-[16px] px-1 rounded bg-amber-100 border border-amber-300 text-[10px] font-bold text-amber-900">
                                  B
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                              {ins.quantity}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums whitespace-nowrap">
                              {formatViDate(ins.expDate)}
                            </td>
                            <td className="py-2 px-3 text-right font-mono font-bold text-emerald-700 whitespace-nowrap">
                              {formatDiscountRateLabel(ins.discountRate)}
                            </td>
                            <td
                              className={`py-2 px-3 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap ${
                                isBuyOneGetOneRate(ins.discountRate) ? '' : 'line-through'
                              }`}
                            >
                              {ins.regularPrice.toLocaleString('vi-VN')} đ
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums font-bold text-emerald-700 whitespace-nowrap">
                              {insPromoPrice.toLocaleString('vi-VN')} đ
                            </td>
                            <td className="py-2 px-3 font-semibold text-slate-800 whitespace-nowrap">
                              {extractShortStaffName(ins.ptCode) || '—'}
                            </td>
                          </tr>
                        );
                      })}
                      {promoSyncPreview.toUpdate.map((upd) => (
                        <tr key={`upd-${upd.id}`} className="hover:bg-blue-50/30">
                          <td className="py-2 px-3 font-semibold text-blue-700 whitespace-nowrap">
                            ~ Cập nhật % KM
                          </td>
                          <td className="py-2 px-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                            {upd.productCode}
                          </td>
                          <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">
                            {upd.barcode || '—'}
                          </td>
                          <td className="py-2 px-3 text-slate-800 font-medium">
                            <span>{upd.productName}</span>
                            {upd.hasBBadge && (
                              <span className="ml-1 inline-flex items-center justify-center h-4 min-w-[16px] px-1 rounded bg-amber-100 border border-amber-300 text-[10px] font-bold text-amber-900">
                                B
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            {upd.quantity}
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums whitespace-nowrap">
                            {formatViDate(upd.expDate)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono whitespace-nowrap">
                            <span className="text-slate-400 line-through mr-1">
                              {formatDiscountRateLabel(upd.oldDiscountRate)}
                            </span>
                            <span className="font-bold text-blue-700">
                              {formatDiscountRateLabel(upd.discountRate)}
                            </span>
                          </td>
                          <td
                            className={`py-2 px-3 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap ${
                              isBuyOneGetOneRate(upd.discountRate) ? '' : 'line-through'
                            }`}
                          >
                            {upd.regularPrice.toLocaleString('vi-VN')} đ
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums font-bold text-emerald-700 whitespace-nowrap">
                            {upd.promoPrice.toLocaleString('vi-VN')} đ
                          </td>
                          <td className="py-2 px-3 font-semibold text-slate-800 whitespace-nowrap">
                            {extractShortStaffName(upd.ptCode) || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="md:hidden space-y-2 max-h-80 overflow-y-auto">
                  {promoSyncPreview.toInsert.map((ins, i) => {
                    const insPromoPrice = calcPromoPrice(ins.regularPrice, ins.discountRate);
                    return (
                      <div key={`m-ins-${i}`} className="bg-white border border-slate-200 rounded-lg p-3 text-xs space-y-1.5">
                        <div className="flex items-center justify-between gap-2 font-bold">
                          <span className="text-emerald-700">+ Thêm mới</span>
                          <span className="font-mono text-blue-700">{ins.productCode}</span>
                        </div>
                        <p className="text-slate-900 font-semibold leading-snug">
                          {ins.productName}
                          {ins.hasBBadge && (
                            <span className="ml-1 inline-flex items-center justify-center h-4 min-w-[16px] px-1 rounded bg-amber-100 border border-amber-300 text-[10px] font-bold text-amber-900">
                              B
                            </span>
                          )}
                        </p>
                        <p className="font-mono text-slate-500">
                          Mã vạch: {ins.barcode || '—'}
                        </p>
                        <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1 border-t border-slate-100">
                          <div>
                            <span className="text-slate-500">SL: </span>
                            <strong className="font-mono tabular-nums text-slate-900">{ins.quantity}</strong>
                          </div>
                          <div className="text-right">
                            <span className="text-slate-500">HSD: </span>
                            <strong className="font-mono tabular-nums text-slate-900">{formatViDate(ins.expDate)}</strong>
                          </div>
                          <div>
                            <span className="text-slate-500">Tỷ lệ KM: </span>
                            <strong className="font-mono text-emerald-700">
                              {formatDiscountRateLabel(ins.discountRate)}
                            </strong>
                          </div>
                          <div className="text-right">
                            <span className="text-slate-500">Người PT: </span>
                            <strong className="text-slate-900">{extractShortStaffName(ins.ptCode) || '—'}</strong>
                          </div>
                          <div>
                            <span className="text-slate-500">Giá bán: </span>
                            <span
                              className={`font-mono text-slate-400 tabular-nums ${
                                isBuyOneGetOneRate(ins.discountRate) ? '' : 'line-through'
                              }`}
                            >
                              {ins.regularPrice.toLocaleString('vi-VN')} đ
                            </span>
                          </div>
                          <div className="text-right">
                            <span className="text-slate-500">Giá KM: </span>
                            <strong className="font-mono text-emerald-700 tabular-nums">
                              {insPromoPrice.toLocaleString('vi-VN')} đ
                            </strong>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {promoSyncPreview.toUpdate.map((upd) => (
                    <div key={`m-upd-${upd.id}`} className="bg-white border border-slate-200 rounded-lg p-3 text-xs space-y-1.5">
                      <div className="flex items-center justify-between gap-2 font-bold">
                        <span className="text-blue-700">~ Đổi tỷ lệ KM</span>
                        <span className="font-mono text-blue-700">{upd.productCode}</span>
                      </div>
                      <p className="text-slate-900 font-semibold leading-snug">
                        {upd.productName}
                        {upd.hasBBadge && (
                          <span className="ml-1 inline-flex items-center justify-center h-4 min-w-[16px] px-1 rounded bg-amber-100 border border-amber-300 text-[10px] font-bold text-amber-900">
                            B
                          </span>
                        )}
                      </p>
                      <p className="font-mono text-slate-500">
                        Mã vạch: {upd.barcode || '—'}
                      </p>
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1 border-t border-slate-100">
                        <div>
                          <span className="text-slate-500">SL: </span>
                          <strong className="font-mono tabular-nums text-slate-900">{upd.quantity}</strong>
                        </div>
                        <div className="text-right">
                          <span className="text-slate-500">HSD: </span>
                          <strong className="font-mono tabular-nums text-slate-900">{formatViDate(upd.expDate)}</strong>
                        </div>
                        <div>
                          <span className="text-slate-500">Tỷ lệ KM: </span>
                          <span className="font-mono text-slate-400 line-through mr-1">
                            {formatDiscountRateLabel(upd.oldDiscountRate)}
                          </span>
                          <strong className="font-mono text-blue-700">
                            {formatDiscountRateLabel(upd.discountRate)}
                          </strong>
                        </div>
                        <div className="text-right">
                          <span className="text-slate-500">Người PT: </span>
                          <strong className="text-slate-900">{extractShortStaffName(upd.ptCode) || '—'}</strong>
                        </div>
                        <div>
                          <span className="text-slate-500">Giá bán: </span>
                          <span
                            className={`font-mono text-slate-400 tabular-nums ${
                              isBuyOneGetOneRate(upd.discountRate) ? '' : 'line-through'
                            }`}
                          >
                            {upd.regularPrice.toLocaleString('vi-VN')} đ
                          </span>
                        </div>
                        <div className="text-right">
                          <span className="text-slate-500">Giá KM: </span>
                          <strong className="font-mono text-emerald-700 tabular-nums">
                            {upd.promoPrice.toLocaleString('vi-VN')} đ
                          </strong>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setPromoSyncPreview(null)}
                className="min-h-[38px] px-4 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm text-slate-700"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={
                  syncingPromo ||
                  (promoSyncPreview.toInsert.length === 0 &&
                    promoSyncPreview.toUpdate.length === 0)
                }
                onClick={() => void handleConfirmPromoSync()}
                className="min-h-[38px] px-4 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                <CheckCircle2 className="h-4 w-4" />
                <span>
                  {syncingPromo
                    ? 'Đang cập nhật...'
                    : `Xác nhận cập nhật (${promoSyncPreview.toInsert.length + promoSyncPreview.toUpdate.length} dòng)`}
                </span>
              </button>
            </div>
          </div>
        )}

      </div>

      {/* Desktop Table & Mobile Vertical Cards */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {canDelete && selectedIds.size > 0 && (
          <div className="px-4 py-2.5 bg-red-50 border-b border-red-200 flex items-center justify-between">
            <span className="text-xs sm:text-sm font-medium text-red-800">
              Đã chọn {selectedIds.size} dòng khuyến mãi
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
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                {canDelete && <th className="py-3 px-3 w-8" />}
                <th className="py-3 px-3">STT</th>
                <th className="py-3 px-3">Mã hàng</th>
                <th className="py-3 px-3">Mã vạch</th>
                <th className="py-3 px-3">Tên hàng</th>
                <th className="py-3 px-3">ĐVT</th>
                <th className="py-3 px-3">HSD</th>
                <th className="py-3 px-3 text-right">SL</th>
                <th className="py-3 px-3 text-right">Tỷ lệ KM</th>
                <th className="py-3 px-3 text-right">Giá bán</th>
                <th className="py-3 px-3 text-right">Giá KM</th>
                <th className="py-3 px-3">Người PT</th>
                <th className="py-3 px-3">Trạng thái</th>
                {(canProposePromo || canEdit) && (
                  <th className="py-3 px-3 text-right">Thao tác</th>
                )}
              </tr>
            </thead>
            <tbody
              className={`divide-y divide-slate-100 transition-opacity duration-150 ${
                refreshing ? 'opacity-80' : 'opacity-100'
              }`}
            >
              {loading && visibleRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={12 + (canDelete ? 1 : 0) + (canProposePromo || canEdit ? 1 : 0)}
                    className="py-8 text-center text-slate-500"
                  >
                    Đang tải chương trình khuyến mãi...
                  </td>
                </tr>
              ) : visibleRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={12 + (canDelete ? 1 : 0) + (canProposePromo || canEdit ? 1 : 0)}
                    className="py-10 text-center text-slate-500"
                  >
                    Chưa có sản phẩm khuyến mãi nào.
                  </td>
                </tr>
              ) : (
                visibleRows.map((item, idx) => {
                  const isEditingRow = editingId === item.id;
                  const isBogo = isBuyOneGetOneRate(item.discountRate);
                  return (
                    <tr
                      key={item.id}
                      data-sync-row-id={item.id}
                      className={isEditingRow ? 'bg-blue-50/40' : 'hover:bg-slate-50/70'}
                    >
                      {canDelete && (
                        <td className="py-3 px-3">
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
                            className="h-4 w-4 rounded border-slate-300"
                          />
                        </td>
                      )}
                      <td className="py-3 px-3 font-mono text-xs text-slate-500 tabular-nums">
                        {(page - 1) * pageSize + idx + 1}
                      </td>
                      <td className="py-3 px-3 font-mono text-xs font-bold text-slate-900">
                        {item.productCode}
                      </td>
                      <td className="py-3 px-3 font-mono text-xs text-slate-600">
                        {item.barcode || '—'}
                      </td>
                      <td className="py-3 px-3 text-slate-900 font-medium">
                        <span>{item.productName}</span>
                        {item.hasBBadge && (
                          <span
                            className="ml-1.5 inline-flex items-center justify-center h-5 min-w-[20px] px-1 rounded bg-amber-100 border border-amber-300 text-[11px] font-bold text-amber-900 align-middle"
                            title="Biểu tượng (B)"
                          >
                            B
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-xs text-slate-600">{item.unit}</td>
                      <td className="py-3 px-3 font-mono text-xs tabular-nums text-slate-800 whitespace-nowrap">
                        {formatViDate(item.expDate)}
                      </td>
                      <td className="py-3 px-3 font-mono text-xs text-right tabular-nums">
                        {item.quantity}
                      </td>
                      <td className="py-3 px-3 text-xs text-right whitespace-nowrap">
                        {isBogo ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 font-semibold">
                            Mua 1 tặng 1
                          </span>
                        ) : (
                          <span className="font-mono tabular-nums text-blue-700 font-bold">
                            {item.discountRate}%
                          </span>
                        )}
                      </td>
                      <td
                        className={`py-3 px-3 font-mono text-xs text-right tabular-nums text-slate-500 whitespace-nowrap ${
                          isBogo ? '' : 'line-through'
                        }`}
                      >
                        {item.regularPrice.toLocaleString('vi-VN')}
                      </td>
                      <td className="py-3 px-3 font-mono text-xs text-right tabular-nums font-bold text-emerald-700 whitespace-nowrap">
                        {item.promoPrice.toLocaleString('vi-VN')}
                      </td>
                      <td className="py-3 px-3 text-xs font-semibold text-slate-800 whitespace-nowrap">
                        {extractShortStaffName(item.ptCode) || '—'}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <select
                          value={item.status}
                          disabled={!canEdit}
                          onChange={(e) =>
                            void handleInlineStatusChange(
                              item,
                              e.target.value as PromotionItem['status']
                            )
                          }
                          aria-label={`Trạng thái ${item.productCode}`}
                          className={`min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer disabled:cursor-default ${
                            item.status === 'active'
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                              : item.status === 'scheduled'
                                ? 'bg-blue-50 border-blue-200 text-blue-800'
                                : 'bg-slate-100 border-slate-200 text-slate-600'
                          }`}
                        >
                          <option value="active">Đang áp dụng</option>
                          {item.status === 'scheduled' && (
                            <option value="scheduled">Sắp diễn ra</option>
                          )}
                          <option value="ended">Đã kết thúc</option>
                        </select>
                      </td>
                      {(canProposePromo || canEdit) && (
                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {canProposePromo &&
                              (() => {
                                const staffMeta = resolveProposalStaff(item.ptCode);
                                const rowOldBogo = isBuyOneGetOneRate(item.discountRate);
                                const dupList = findMatchingPromoProposals(promoProposals, {
                                  productCode: item.productCode,
                                  expDate: item.expDate,
                                  oldDiscountRate: rowOldBogo ? 0 : Number(item.discountRate) || 0,
                                  isOldBuyOneGetOne: rowOldBogo,
                                  isParallelPromo: Boolean(item.hasBBadge),
                                  proposalDate: formatYmd(new Date()),
                                  staffUid: staffMeta.resolvedUid,
                                  staffEmail: staffMeta.resolvedEmail,
                                  staffShortName: staffMeta.rowShortPt,
                                });
                                const hasDuplicate = dupList.length > 0;
                                return (
                                  <button
                                    type="button"
                                    onClick={() => openProposalModal(item)}
                                    title={
                                      hasDuplicate
                                        ? `Đã có ${dupList.length} đề xuất CTKM trùng lặp hôm nay (nhấn để xem hoặc đề xuất thêm)`
                                        : 'Đề xuất CTKM cho mã hàng này'
                                    }
                                    aria-label={`Đề xuất CTKM mã ${item.productCode}`}
                                    className={`min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors ${
                                      hasDuplicate
                                        ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                                        : 'border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100'
                                    }`}
                                  >
                                    <Tag className="h-3.5 w-3.5" />
                                    <span>ĐX CTKM</span>
                                  </button>
                                );
                              })()}
                            {canEdit && (
                              <button
                                type="button"
                                onClick={() => startEditItem(item)}
                                title="Sửa thông tin khuyến mãi"
                                className={`min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-medium inline-flex items-center gap-1 cursor-pointer ${
                                  isEditingRow
                                    ? 'border-blue-600 bg-blue-600 text-white'
                                    : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                                }`}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                                <span>Sửa</span>
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Portrait Vertical Cards */}
        <div
          className={`md:hidden divide-y divide-slate-200 transition-opacity duration-150 ${
            refreshing ? 'opacity-80' : 'opacity-100'
          }`}
        >
          {loading && visibleRows.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-500">
              Đang tải chương trình khuyến mãi...
            </div>
          ) : visibleRows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Chưa có sản phẩm khuyến mãi nào.
            </div>
          ) : (
            visibleRows.map((item, idx) => {
              const isEditingRow = editingId === item.id;
              const isBogo = isBuyOneGetOneRate(item.discountRate);
              return (
                <div
                  key={item.id}
                  data-sync-row-id={item.id}
                  className={`p-4 space-y-2.5 text-[15px] transition-colors ${
                    isEditingRow ? 'bg-blue-50/40' : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      {canDelete && (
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
                          className="h-4 w-4 rounded border-slate-300 shrink-0"
                        />
                      )}
                      <span className="font-mono text-xs text-slate-500 tabular-nums">
                        #{(page - 1) * pageSize + idx + 1}
                      </span>
                      <span className="font-mono text-sm font-bold text-blue-700">
                        {item.productCode}
                      </span>
                    </div>

                    <select
                      value={item.status}
                      disabled={!canEdit}
                      onChange={(e) =>
                        void handleInlineStatusChange(
                          item,
                          e.target.value as PromotionItem['status']
                        )
                      }
                      aria-label={`Trạng thái ${item.productCode}`}
                      className={`min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-bold shrink-0 ${
                        item.status === 'active'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : item.status === 'scheduled'
                            ? 'bg-blue-50 border-blue-200 text-blue-800'
                            : 'bg-slate-100 border-slate-200 text-slate-600'
                      }`}
                    >
                      <option value="active">Đang áp dụng</option>
                      {item.status === 'scheduled' && (
                        <option value="scheduled">Sắp diễn ra</option>
                      )}
                      <option value="ended">Đã kết thúc</option>
                    </select>
                  </div>

                  <div>
                    <p className="font-bold text-slate-900 leading-snug">
                      {item.productName}
                      {item.hasBBadge && (
                        <span className="ml-1.5 inline-flex items-center justify-center h-5 min-w-[20px] px-1 rounded bg-amber-100 border border-amber-300 text-[11px] font-bold text-amber-900 align-middle">
                          B
                        </span>
                      )}
                    </p>
                    <p className="font-mono text-xs text-slate-500 mt-0.5">
                      Mã vạch: {item.barcode || '—'}
                    </p>
                  </div>

                  <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                    <div>
                      <span className="text-slate-500 block">ĐVT</span>
                      <span className="font-semibold text-slate-900">{item.unit || '—'}</span>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-500 block">SL</span>
                      <span className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                        {item.quantity}
                      </span>
                    </div>
                    <div className="pt-1 border-t border-slate-200/70">
                      <span className="text-slate-500 block">HSD</span>
                      <span className="font-mono font-semibold text-slate-900 tabular-nums">
                        {formatViDate(item.expDate)}
                      </span>
                    </div>
                    <div className="text-right pt-1 border-t border-slate-200/70">
                      <span className="text-slate-500 block">Tỷ lệ KM</span>
                      <span
                        className={`font-bold tabular-nums ${
                          isBogo ? 'text-amber-700' : 'font-mono text-blue-700'
                        }`}
                      >
                        {formatDiscountRateLabel(item.discountRate)}
                      </span>
                    </div>
                    <div className="pt-1 border-t border-slate-200/70">
                      <span className="text-slate-500 block">Giá bán</span>
                      <span
                        className={`font-mono text-slate-500 tabular-nums ${
                          isBogo ? '' : 'line-through'
                        }`}
                      >
                        {item.regularPrice.toLocaleString('vi-VN')} đ
                      </span>
                    </div>
                    <div className="text-right pt-1 border-t border-slate-200/70">
                      <span className="text-slate-500 block">Giá KM</span>
                      <span className="font-mono text-sm font-bold text-emerald-700 tabular-nums">
                        {item.promoPrice.toLocaleString('vi-VN')} đ
                      </span>
                    </div>
                    <div className="pt-1 border-t border-slate-200/70">
                      <span className="text-slate-500 block">Người PT</span>
                      <span className="font-semibold text-slate-900">
                        {extractShortStaffName(item.ptCode) || '—'}
                      </span>
                    </div>
                    <div className="text-right pt-1 border-t border-slate-200/70">
                      <span className="text-slate-500 block">Trạng thái</span>
                      <span
                        className={`font-semibold ${
                          item.status === 'active'
                            ? 'text-emerald-700'
                            : item.status === 'scheduled'
                              ? 'text-blue-700'
                              : 'text-slate-600'
                        }`}
                      >
                        {item.status === 'active'
                          ? 'Đang áp dụng'
                          : item.status === 'scheduled'
                            ? 'Sắp diễn ra'
                            : 'Đã kết thúc'}
                      </span>
                    </div>
                  </div>

                  {(canProposePromo || canEdit) && (
                    <div className="flex justify-end gap-2 pt-1">
                      {canProposePromo &&
                        (() => {
                          const staffMeta = resolveProposalStaff(item.ptCode);
                          const rowOldBogo = isBuyOneGetOneRate(item.discountRate);
                          const dupList = findMatchingPromoProposals(promoProposals, {
                            productCode: item.productCode,
                            expDate: item.expDate,
                            oldDiscountRate: rowOldBogo ? 0 : Number(item.discountRate) || 0,
                            isOldBuyOneGetOne: rowOldBogo,
                            isParallelPromo: Boolean(item.hasBBadge),
                            proposalDate: formatYmd(new Date()),
                            staffUid: staffMeta.resolvedUid,
                            staffEmail: staffMeta.resolvedEmail,
                            staffShortName: staffMeta.rowShortPt,
                          });
                          const hasDuplicate = dupList.length > 0;
                          return (
                            <button
                              type="button"
                              onClick={() => openProposalModal(item)}
                              aria-label={`Đề xuất CTKM mã ${item.productCode}`}
                              className={`min-h-[38px] px-3 py-1.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1 ${
                                hasDuplicate
                                  ? 'border-amber-300 bg-amber-50 text-amber-800'
                                  : 'border-sky-200 bg-sky-50 text-sky-700'
                              }`}
                            >
                              <Tag className="h-3.5 w-3.5" />
                              <span>ĐX CTKM</span>
                            </button>
                          );
                        })()}
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => startEditItem(item)}
                          className={`min-h-[38px] px-3 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1 ${
                            isEditingRow
                              ? 'border-blue-600 bg-blue-600 text-white'
                              : 'border-blue-200 bg-blue-50 text-blue-700'
                          }`}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          <span>Điều chỉnh</span>
                        </button>
                      )}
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

      {/* Modal: Thêm KM mới / Sửa thông tin Chương trình khuyến mãi */}
      {isFormModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          onClick={() => {
            if (!saving) closeFormModal();
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="promo-form-modal-title"
        >
          <form
            onSubmit={handleSave}
            onClick={(e) => e.stopPropagation()}
            className="bg-white border border-slate-200 rounded-xl max-w-3xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-xl"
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
                    id="promo-form-modal-title"
                    className="text-base font-bold text-slate-900 truncate"
                  >
                    {editingId
                      ? 'Điều chỉnh chương trình khuyến mãi'
                      : 'Thêm sản phẩm khuyến mãi mới'}
                  </h3>
                </div>
                <p className="mt-0.5 text-xs text-slate-500 truncate">
                  {editingId
                    ? `${form.productCode || 'Mã hàng'}${form.rawName ? ` · ${form.rawName}` : ''}`
                    : 'Nhập mã hàng để tự động tra cứu thông tin sản phẩm từ kho dữ liệu'}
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
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Mã hàng (tự tra kho) *
                  </label>
                  <input
                    type="text"
                    required
                    autoFocus
                    placeholder="Nhập mã hàng..."
                    value={form.productCode}
                    onChange={(e) => handleCodeLookup(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Mã vạch
                  </label>
                  <input
                    type="text"
                    placeholder="Tự điền hoặc nhập"
                    value={form.barcode}
                    onChange={(e) => setForm((p) => ({ ...p, barcode: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    ĐVT
                  </label>
                  <input
                    type="text"
                    placeholder="Hộp"
                    value={form.unit}
                    onChange={(e) => setForm((p) => ({ ...p, unit: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="sm:col-span-2 lg:col-span-3">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tên hàng * (đuôi (B) tự tách thành icon B)
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="VD: Vitamin C 500mg (B)"
                    value={form.rawName}
                    onChange={(e) => setForm((p) => ({ ...p, rawName: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Hạn sử dụng (HSD)
                  </label>
                  <input
                    type="date"
                    value={form.expDate}
                    onChange={(e) => setForm((p) => ({ ...p, expDate: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Số lượng
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.quantity}
                    onChange={(e) => setForm((p) => ({ ...p, quantity: Number(e.target.value) }))}
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tỷ lệ KM
                  </label>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={isModalBogo ? 'bogo' : 'percent'}
                      onChange={(e) => {
                        const nextMode = e.target.value;
                        setForm((p) => ({
                          ...p,
                          discountRate:
                            nextMode === 'bogo'
                              ? BUY_1_GET_1_RATE
                              : isBuyOneGetOneRate(p.discountRate)
                                ? 10
                                : p.discountRate,
                        }));
                      }}
                      aria-label="Chọn hình thức khuyến mãi"
                      className="min-h-[42px] px-2.5 py-2 text-xs sm:text-sm font-medium border border-slate-300 rounded-lg bg-white flex-1 min-w-0 focus:outline-none focus:ring-2 focus:ring-blue-600"
                    >
                      <option value="percent">Giảm %</option>
                      <option value="bogo">Mua 1 tặng 1</option>
                    </select>
                    {!isModalBogo && (
                      <div className="relative w-20 shrink-0">
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={form.discountRate}
                          onChange={(e) => {
                            const val = Math.max(0, Math.min(100, Number(e.target.value) || 0));
                            setForm((p) => ({ ...p, discountRate: val }));
                          }}
                          aria-label="Tỷ lệ phần trăm khuyến mãi"
                          className="w-full min-h-[42px] pl-2.5 pr-6 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                        <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs font-semibold text-slate-500 pointer-events-none">
                          %
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Giá bán gốc (đ)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.regularPrice}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, regularPrice: Number(e.target.value) }))
                    }
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    {isModalBogo ? 'Giá KM (= Giá bán)' : 'Giá sau KM (tự tính)'}
                  </label>
                  <div className="min-h-[42px] px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-sm flex items-center justify-between gap-2">
                    <span className="text-emerald-800 text-xs font-medium">
                      {isModalBogo ? 'M1T1:' : 'Còn:'}
                    </span>
                    <strong className="font-mono text-emerald-900 tabular-nums">
                      {previewPromoPrice.toLocaleString('vi-VN')} đ
                    </strong>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Người PT
                  </label>
                  {staffNameOptions.length > 0 ? (
                    <select
                      value={form.ptCode}
                      onChange={(e) => setForm((p) => ({ ...p, ptCode: e.target.value }))}
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    >
                      <option value="">-- Chọn PT --</option>
                      {hasCustomPtOption && (
                        <option value={form.ptCode}>{form.ptCode} (giá trị hiện tại)</option>
                      )}
                      {staffNameOptions.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={form.ptCode}
                      onChange={(e) => setForm((p) => ({ ...p, ptCode: e.target.value }))}
                      placeholder="Tên Người PT"
                      className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  )}
                </div>

                <div className="sm:col-span-2 lg:col-span-3">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Trạng thái
                  </label>
                  <select
                    value={form.status}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, status: e.target.value as PromotionItem['status'] }))
                    }
                    className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    <option value="active">Đang áp dụng</option>
                    {form.status === 'scheduled' && (
                      <option value="scheduled">Sắp diễn ra</option>
                    )}
                    <option value="ended">Đã kết thúc</option>
                  </select>
                </div>
              </div>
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
                    ? 'Lưu điều chỉnh'
                    : 'Lưu khuyến mãi'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Đề xuất CTKM từ Chương trình khuyến mãi */}
      {proposalModalItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="promo-tab-proposal-modal-title"
          onClick={closeProposalModal}
        >
          <form
            onSubmit={(e) => void handleSubmitProposal(e)}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[92vh]"
          >
            <div className="px-5 py-4 border-b border-slate-200 bg-slate-50/70 flex items-start justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Tag className="h-4 w-4 text-sky-600 shrink-0" />
                  <h3
                    id="promo-tab-proposal-modal-title"
                    className="text-base font-bold text-slate-900 truncate"
                  >
                    Đề xuất CTKM từ Chương trình khuyến mãi
                  </h3>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  Thông tin được lấy từ mã hàng đang chọn và đồng bộ trực tiếp vào bảng chờ duyệt Đề xuất CTKM. Tỷ lệ mới sẽ được thiết lập khi duyệt.
                </p>
              </div>
              <button
                type="button"
                disabled={proposalSaving}
                onClick={closeProposalModal}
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
                      {proposalModalItem.productCode}
                    </span>
                    {proposalModalItem.barcode && (
                      <span className="font-mono text-slate-600">
                        MV: {proposalModalItem.barcode}
                      </span>
                    )}
                    <span className="text-slate-600">
                      ĐVT: <strong>{proposalModalItem.unit || 'Hộp'}</strong>
                    </span>
                  </div>
                  <div className="flex items-center gap-3 text-slate-600">
                    <span>
                      HSD:{' '}
                      <strong className="font-mono tabular-nums text-slate-900">
                        {proposalForm.expDate
                          ? formatViDate(proposalForm.expDate)
                          : '—'}
                      </strong>
                    </span>
                    <span>
                      NV PT:{' '}
                      <strong className="text-slate-900">
                        {proposalForm.staffShortName}
                      </strong>
                    </span>
                  </div>
                </div>
                <p className="text-sm font-bold text-slate-900">
                  {formatProposalProductName(
                    stripTrailingBadgeB(proposalModalItem.productName),
                    proposalForm.isParallelPromo
                  ) || proposalModalItem.productCode}
                </p>
              </div>

              {/* Duplicate Warning Banner */}
              {proposalDuplicateMatches.length > 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2 text-xs text-amber-900">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1">
                      <p className="font-bold">
                        Cảnh báo trùng lặp: Mã {proposalModalItem.productCode}
                        {proposalForm.expDate
                          ? ` (HSD ${formatViDate(proposalForm.expDate)})`
                          : ''}{' '}
                        · TL cũ{' '}
                        {formatProposalDiscountLabel(
                          proposalForm.oldDiscountRate,
                          proposalForm.isOldBuyOneGetOne
                        )}{' '}
                        · {proposalForm.isParallelPromo ? 'Song song (B)' : 'Thường'}{' '}
                        · NV {proposalForm.staffShortName} trong hôm nay đã có{' '}
                        {proposalDuplicateMatches.length} đề xuất trùng!
                      </p>
                      <ul className="space-y-0.5 text-[11px] text-amber-800">
                        {proposalDuplicateMatches.slice(0, 3).map((dup) => (
                          <li key={dup.id}>
                            · {formatViDate(dup.proposalDate)} · NV:{' '}
                            <strong>{dup.staffShortName}</strong> ·{' '}
                            {dup.sourceExpiryId
                              ? 'Từ Kiểm soát HSD'
                              : 'Từ Đề xuất CTKM'}{' '}
                            ·{' '}
                            <strong>
                              {dup.status === 'approved'
                                ? `Đã duyệt (${formatProposalDiscountLabel(dup.newDiscountRate, dup.isBuyOneGetOne)})`
                                : dup.status === 'rejected'
                                  ? 'Từ chối'
                                  : `Chờ duyệt (TL cũ: ${formatProposalDiscountLabel(dup.oldDiscountRate, dup.isOldBuyOneGetOne)})`}
                            </strong>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                  <label className="inline-flex items-center gap-2 pt-1 cursor-pointer select-none font-semibold text-amber-950">
                    <input
                      type="checkbox"
                      checked={proposalConfirmDuplicate}
                      onChange={(e) => setProposalConfirmDuplicate(e.target.checked)}
                      className="h-4 w-4 rounded border-amber-400 text-amber-600 focus:ring-amber-600"
                    />
                    <span>
                      Xác nhận vẫn gửi đề xuất trùng mã hàng &amp; hạn sử dụng này
                    </span>
                  </label>
                </div>
              )}

              {/* Parallel promo checkbox */}
              <div className="flex flex-wrap items-center gap-2.5">
                <label className="inline-flex items-center gap-2.5 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100/80 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={proposalForm.isParallelPromo}
                    onChange={(e) =>
                      setProposalForm((prev) => ({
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

              {/* Fields: Số lượng, Hạn sử dụng, Tỷ lệ cũ (only), Giá bán */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Số lượng *
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={999999}
                    required
                    value={proposalForm.quantity}
                    onChange={(e) =>
                      setProposalForm((prev) => ({
                        ...prev,
                        quantity: Math.max(1, Math.round(Number(e.target.value) || 1)),
                      }))
                    }
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Hạn sử dụng
                  </label>
                  <input
                    type="date"
                    value={proposalForm.expDate}
                    onChange={(e) =>
                      setProposalForm((prev) => ({ ...prev, expDate: e.target.value }))
                    }
                    className="w-full min-h-[42px] px-2.5 py-2 text-xs font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    {proposalForm.isOldBuyOneGetOne ? 'Tỷ lệ cũ' : 'Tỷ lệ cũ (%)'}
                  </label>
                  {proposalForm.isOldBuyOneGetOne ? (
                    <div className="w-full min-h-[42px] px-2.5 py-2 text-xs font-bold text-amber-800 bg-amber-50 border border-amber-300 rounded-lg flex items-center justify-between gap-1">
                      <span>Mua 1 tặng 1</span>
                      <button
                        type="button"
                        onClick={() =>
                          setProposalForm((prev) => ({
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
                        value={proposalForm.oldDiscountRate}
                        onChange={(e) =>
                          setProposalForm((prev) => ({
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
                          setProposalForm((prev) => ({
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
                    value={proposalForm.regularPrice}
                    onChange={(e) =>
                      setProposalForm((prev) => ({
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
                    {Math.round(proposalForm.regularPrice).toLocaleString('vi-VN')} đ
                  </p>
                </div>
                <div>
                  <p className="text-[11px] font-medium text-slate-600">
                    Tổng giá bán
                  </p>
                  <p className="mt-0.5 text-sm font-bold text-slate-900 font-mono tabular-nums">
                    {Math.round(
                      Math.max(1, proposalForm.quantity) *
                        Math.max(0, proposalForm.regularPrice)
                    ).toLocaleString('vi-VN')}{' '}
                    đ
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
                  value={proposalForm.reason}
                  onChange={(e) =>
                    setProposalForm((prev) => ({ ...prev, reason: e.target.value }))
                  }
                  placeholder="Ví dụ: Đề xuất gia hạn hoặc điều chỉnh tỷ lệ khuyến mãi..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                disabled={proposalSaving}
                onClick={closeProposalModal}
                className="min-h-[40px] px-4 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={
                  proposalSaving ||
                  (proposalDuplicateMatches.length > 0 &&
                    !proposalConfirmDuplicate)
                }
                className="min-h-[40px] px-5 py-2 rounded-lg bg-sky-600 text-white text-sm font-semibold hover:bg-sky-700 disabled:opacity-60 whitespace-nowrap cursor-pointer"
              >
                {proposalSaving ? 'Đang gửi...' : 'Gửi đề xuất CTKM'}
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="Xóa sản phẩm khuyến mãi"
        description={`Xóa ${selectedIds.size} dòng khuyến mãi đã chọn?`}
        confirmLabel="Xóa"
        variant="danger"
        onConfirm={async () => {
          if (!client) return;
          const res = await deletePromotionsBatch(client, Array.from(selectedIds));
          if (res.error) onNotify('error', res.error);
          else {
            onNotify('success', `Đã xóa ${selectedIds.size} dòng khuyến mãi.`);
            onLogActivity('delete', 'promo_batch', `Xóa ${selectedIds.size} dòng KM`);
            setSelectedIds(new Set());
            void loadRows();
            void loadAuxCaches();
          }
          setConfirmDelete(false);
        }}
        onCancel={() => setConfirmDelete(false)}
      />

      <ConfirmDialog
        open={confirmDeleteAll}
        title="Xóa toàn bộ Chương trình khuyến mãi"
        description={`Thao tác này sẽ xóa toàn bộ ${total} dòng khuyến mãi hiện có trên hệ thống. Không thể hoàn tác. Bạn chắc chắn muốn tiếp tục?`}
        confirmLabel={deletingAll ? 'Đang xóa...' : 'Xóa toàn bộ'}
        variant="danger"
        onConfirm={async () => {
          if (!client || deletingAll) return;
          setDeletingAll(true);
          const res = await deleteAllPromotions(client);
          setDeletingAll(false);
          if (res.error) {
            onNotify('error', res.error);
          } else {
            onNotify(
              'success',
              `Đã xóa toàn bộ ${res.deleted} dòng Chương trình khuyến mãi.`
            );
            onLogActivity(
              'delete',
              'promotions_all',
              `Xóa toàn bộ CTKM (${res.deleted} dòng)`
            );
            setSelectedIds(new Set());
            setPage(1);
            void loadRows();
            void loadAuxCaches();
          }
          setConfirmDeleteAll(false);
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
            `Xuất ${mode === 'image' ? 'ảnh' : 'PDF'} Khuyến mãi (${count} dòng)`
          );
        }}
      />
    </div>
  );
}

