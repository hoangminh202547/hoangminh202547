import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Clock,
  FileSpreadsheet,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Tag,
  Trash2,
  UserCheck,
  Users,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { exportPromoProposalsToExcel } from '../../lib/excel';
import {
  emailToKey,
  extractShortStaffName,
} from '../../lib/permissions';
import {
  approvePromoProposalsBatch,
  createPromoProposal,
  deletePromoProposal,
  deletePromoProposalsBatch,
  reviewPromoProposal,
  subscribePromoProposals,
  updatePromoProposal,
} from '../../lib/promoProposalFirestore';
import {
  calcProposalLineTotals,
  findMatchingPromoProposals,
  formatProposalDiscountLabel,
  formatProposalProductName,
  mergeExpiryPromoNote,
  normalizePromoCodeKey,
  stripTrailingBadgeB,
} from '../../lib/promoUtils';
import { useDebouncedValue } from '../../lib/cache';
import {
  formatViDate,
  formatYmd,
  getWeekBoundsYmd,
} from '../../lib/scheduleMeta';
import {
  fetchAllCatalogForCache,
  fetchAuthorizedStaffOptions,
  lookupCatalogItemDirect,
  updateExpiryPromoNoteById,
  updateExpiryPromoNotesByCodeAndExp,
  type AuthorizedStaffOption,
} from '../../lib/supabaseOps';
import { useScrollAnchor } from '../../lib/useScrollAnchor';
import type {
  ActivityAction,
  AuthenticatedUser,
  AuthorizedEmail,
  ProductCatalogItem,
  PromoProposalItem,
  PromoProposalStatus,
} from '../../types';

interface PromoProposalsTabProps {
  client: SupabaseClient | null;
  user: AuthenticatedUser;
  authorizedMembers: AuthorizedEmail[];
  canApprove: boolean;
  canDeleteAny: boolean;
  canExportExcel: boolean;
  defaultPageSize: 20 | 50 | 100;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onLogActivity: (
    action: ActivityAction,
    targetId: string,
    summary: string
  ) => void;
}

type TimeScope = 'all' | 'day' | 'week' | 'month';

function formatMoney(value: number): string {
  return `${Math.round(Number(value) || 0).toLocaleString('vi-VN')} đ`;
}

function normalizeLookupKey(val: string): string {
  return val.trim().toLowerCase();
}

function normalizeAccentedLower(val: string): string {
  return val.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeSearchFold(val: string): string {
  return val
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

interface StaffOptionEntry {
  uid: string;
  email: string;
  shortName: string;
  shortAccented: string;
  shortFold: string;
  wordsFold: string[];
  wordsAccented: string[];
}

function matchesStaffOption(opt: StaffOptionEntry, query: string): boolean {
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
    return accTokens.every((at) =>
      opt.wordsAccented.some((w) => w.startsWith(at))
    );
  }
  return true;
}

function formatMonthLabel(ymd: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
  const [y, m] = ymd.split('-');
  return `${m}/${y}`;
}

type TableZoomLevel = 75 | 85 | 100;
const TABLE_ZOOM_LEVELS: TableZoomLevel[] = [75, 85, 100];
const TABLE_ZOOM_CLASS: Record<TableZoomLevel, string> = {
  75: '[zoom:0.75]',
  85: '[zoom:0.85]',
  100: '[zoom:1]',
};

export function PromoProposalsTab({
  client,
  user,
  authorizedMembers = [],
  canApprove,
  canDeleteAny,
  canExportExcel,
  defaultPageSize,
  onNotify,
  onLogActivity,
}: PromoProposalsTabProps) {
  const defaultShortName = useMemo(
    () => extractShortStaffName(user.displayName, user.email) || 'NV',
    [user.displayName, user.email]
  );

  const [rows, setRows] = useState<PromoProposalItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusTab, setStatusTab] = useState<PromoProposalStatus>('pending');
  const hasAutoSelectedTabRef = useRef(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<20 | 50 | 100>(defaultPageSize);

  const [timeScope, setTimeScope] = useState<TimeScope>('all');
  const [anchorDate, setAnchorDate] = useState<string>(() =>
    formatYmd(new Date())
  );
  const [staffFilter, setStaffFilter] = useState('');
  const [staffComboOpen, setStaffComboOpen] = useState(false);
  const staffComboRef = useRef<HTMLDivElement | null>(null);

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 250);

  const [catalogCache, setCatalogCache] = useState<ProductCatalogItem[]>([]);
  const [supaStaffOptions, setSupaStaffOptions] = useState<
    AuthorizedStaffOption[]
  >([]);
  const [skuSuggestionsOpen, setSkuSuggestionsOpen] = useState(false);
  const skuBoxRef = useRef<HTMLDivElement | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<PromoProposalItem | null>(
    null
  );
  const [approvingItem, setApprovingItem] = useState<PromoProposalItem | null>(
    null
  );
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [rejectingItem, setRejectingItem] = useState<PromoProposalItem | null>(
    null
  );
  const [rejectionNote, setRejectionNote] = useState('');
  const [rejectSaving, setRejectSaving] = useState(false);
  const [approvingBatch, setApprovingBatch] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [deletingBatch, setDeletingBatch] = useState(false);
  const [lookupStatus, setLookupStatus] = useState<
    'idle' | 'found' | 'not_found'
  >('idle');
  const [participationView, setParticipationView] = useState<
    'submitted' | 'unsubmitted' | null
  >(null);
  const [tableZoom, setTableZoom] = useState<TableZoomLevel>(85);
  const [tableCollapsed, setTableCollapsed] = useState(false);

  const captureScrollAnchor = useScrollAnchor(
    [rows, editingItem?.id ?? approvingItem?.id ?? null],
    editingItem?.id ?? approvingItem?.id ?? null
  );

  const [form, setForm] = useState({
    proposalDate: formatYmd(new Date()),
    staffEmail: user.email,
    staffShortName: defaultShortName,
    staffUid: user.uid,
    productCode: '',
    barcode: '',
    productName: '',
    isParallelPromo: false,
    unit: 'Hộp',
    quantity: 1,
    expDate: '',
    oldDiscountRate: 0,
    isOldBuyOneGetOne: false,
    newDiscountRate: 10,
    isBuyOneGetOne: false,
    regularPrice: 0,
    reason: '',
    approveImmediately: false,
  });

  const latestCodeInputRef = useRef('');
  const codeLookupTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (codeLookupTimerRef.current) {
        window.clearTimeout(codeLookupTimerRef.current);
      }
    };
  }, []);

  // Outside click handlers
  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (
        staffComboRef.current &&
        !staffComboRef.current.contains(e.target as Node)
      ) {
        setStaffComboOpen(false);
      }
      if (skuBoxRef.current && !skuBoxRef.current.contains(e.target as Node)) {
        setSkuSuggestionsOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  // Subscribe to Firestore promoProposals
  useEffect(() => {
    setLoading(true);
    const unsubscribe = subscribePromoProposals(
      (items) => {
        setRows(items);
        setLoading(false);
        if (!hasAutoSelectedTabRef.current) {
          hasAutoSelectedTabRef.current = true;
          const hasPending = items.some((i) => i.status === 'pending');
          const hasApproved = items.some((i) => i.status === 'approved');
          if (hasPending) setStatusTab('pending');
          else if (hasApproved) setStatusTab('approved');
          else setStatusTab('pending');
        }
      },
      (err) => {
        setLoading(false);
        const msg =
          err instanceof Error
            ? err.message
            : 'Không thể tải danh sách đề xuất CTKM.';
        onNotify('error', msg);
      }
    );
    return () => unsubscribe();
  }, [onNotify]);

  // Load warehouse catalog + authorized staff options
  const loadAuxData = useCallback(async () => {
    const [cats, staff] = await Promise.all([
      client ? fetchAllCatalogForCache(client) : Promise.resolve([]),
      client
        ? fetchAuthorizedStaffOptions(client, authorizedMembers)
        : Promise.resolve([]),
    ]);
    setCatalogCache(cats);
    setSupaStaffOptions(staff);
  }, [client, authorizedMembers]);

  useEffect(() => {
    void loadAuxData();
  }, [loadAuxData]);

  const catalogMaps = useMemo(() => {
    const byCode = new Map<string, ProductCatalogItem>();
    const byBarcode = new Map<string, ProductCatalogItem>();
    for (const item of catalogCache) {
      const ck = normalizeLookupKey(item.productCode);
      const bk = normalizeLookupKey(item.barcode);
      if (ck) byCode.set(ck, item);
      if (bk) byBarcode.set(bk, item);
    }
    return { byCode, byBarcode };
  }, [catalogCache]);

  // Deduplicated authorized staff options displaying short names only
  const authorizedStaffList = useMemo<StaffOptionEntry[]>(() => {
    const byShort = new Map<string, StaffOptionEntry>();

    const register = (email: string, displayName: string, uidCandidate?: string) => {
      const cleanEmail = email.trim().toLowerCase();
      const shortName = extractShortStaffName(displayName, cleanEmail) || 'NV';
      const shortAccented = normalizeAccentedLower(shortName);
      const shortFold = normalizeSearchFold(shortName);
      if (!shortAccented || !shortFold) return;

      const resolvedUid =
        uidCandidate && /^[a-zA-Z0-9_-]+$/.test(uidCandidate)
          ? uidCandidate
          : cleanEmail
            ? emailToKey(cleanEmail)
            : user.uid;

      if (!byShort.has(shortAccented)) {
        byShort.set(shortAccented, {
          uid: resolvedUid,
          email: cleanEmail,
          shortName,
          shortAccented,
          shortFold,
          wordsFold: splitWords(shortFold),
          wordsAccented: splitWords(shortAccented),
        });
      }
    };

    for (const m of authorizedMembers) {
      if (m.active === false) continue;
      register(m.email, m.displayName);
    }
    for (const s of supaStaffOptions) {
      register(s.email, s.displayName || s.shortName);
    }
    register(user.email, user.displayName, user.uid);

    return Array.from(byShort.values()).sort((a, b) =>
      a.shortName.localeCompare(b.shortName, 'vi')
    );
  }, [authorizedMembers, supaStaffOptions, user.email, user.displayName, user.uid]);

  const filteredStaffOptions = useMemo(() => {
    if (!staffFilter.trim()) return authorizedStaffList;
    return authorizedStaffList.filter((opt) =>
      matchesStaffOption(opt, staffFilter)
    );
  }, [authorizedStaffList, staffFilter]);

  const staffMatchMeta = useMemo(() => {
    const byAccented = new Map<string, StaffOptionEntry>();
    const byFold = new Map<string, StaffOptionEntry[]>();
    for (const opt of authorizedStaffList) {
      byAccented.set(opt.shortAccented, opt);
      const arr = byFold.get(opt.shortFold) || [];
      arr.push(opt);
      byFold.set(opt.shortFold, arr);
    }
    return { byAccented, byFold };
  }, [authorizedStaffList]);

  const matchesStaffFilter = useCallback(
    (rowShortName: string, query: string): boolean => {
      const qAcc = normalizeAccentedLower(query);
      const qFold = normalizeSearchFold(query);
      if (!qFold) return true;
      const hasDiacritics = qAcc !== qFold;

      const rowShort = extractShortStaffName(rowShortName);
      const rowAcc = normalizeAccentedLower(rowShort);
      const rowFold = normalizeSearchFold(rowShort);
      if (!rowFold) return false;

      const exact =
        (hasDiacritics ? staffMatchMeta.byAccented.get(qAcc) : undefined) ||
        (!hasDiacritics && (staffMatchMeta.byFold.get(qFold)?.length ?? 0) === 1
          ? staffMatchMeta.byFold.get(qFold)![0]
          : undefined);

      if (exact) {
        if (hasDiacritics) {
          if (rowAcc === exact.shortAccented) return true;
          const sameFold = staffMatchMeta.byFold.get(exact.shortFold) || [];
          return (
            sameFold.length <= 1 &&
            rowAcc === rowFold &&
            rowFold === exact.shortFold
          );
        }
        return rowFold === exact.shortFold;
      }

      const qTokensFold = splitWords(qFold);
      const rowWordsFold = splitWords(rowFold);
      if (!qTokensFold.every((qt) => rowWordsFold.some((w) => w.startsWith(qt)))) {
        return false;
      }
      if (hasDiacritics) {
        const qTokensAcc = splitWords(qAcc);
        const rowWordsAcc = splitWords(rowAcc);
        return qTokensAcc.every((at) =>
          rowWordsAcc.some((w) => w.startsWith(at))
        );
      }
      return true;
    },
    [staffMatchMeta]
  );

  // Active time range calculation
  const weekBounds = useMemo(() => getWeekBoundsYmd(anchorDate), [anchorDate]);

  const activeTimeLabel = useMemo(() => {
    if (timeScope === 'day') return `Ngày ${formatViDate(anchorDate)}`;
    if (timeScope === 'week') {
      return `Tuần ${formatViDate(weekBounds.mon).slice(0, 5)} – ${formatViDate(weekBounds.sun)}`;
    }
    if (timeScope === 'month') return `Tháng ${formatMonthLabel(anchorDate)}`;
    return 'Tất cả thời gian';
  }, [timeScope, anchorDate, weekBounds]);

  const baseFilteredRows = useMemo(() => {
    const q = normalizeSearchFold(debouncedSearch);
    const monthPrefix = anchorDate.slice(0, 7);
    const weekStart = weekBounds.mon;
    const weekEnd = weekBounds.sun;

    return rows.filter((item) => {
      if (timeScope === 'day' && item.proposalDate !== anchorDate) {
        return false;
      }
      if (
        timeScope === 'week' &&
        (item.proposalDate < weekStart || item.proposalDate > weekEnd)
      ) {
        return false;
      }
      if (
        timeScope === 'month' &&
        item.proposalDate.slice(0, 7) !== monthPrefix
      ) {
        return false;
      }
      if (
        staffFilter.trim() &&
        !matchesStaffFilter(item.staffShortName, staffFilter)
      ) {
        return false;
      }
      if (q) {
        const displayName = formatProposalProductName(
          item.productName,
          item.isParallelPromo
        );
        const haystack = normalizeSearchFold(
          `${item.productCode} ${item.barcode} ${displayName} ${item.reason} ${item.staffShortName}`
        );
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [
    rows,
    timeScope,
    anchorDate,
    weekBounds,
    staffFilter,
    matchesStaffFilter,
    debouncedSearch,
  ]);

  const statusCounts = useMemo(() => {
    let pending = 0;
    let approved = 0;
    let rejected = 0;
    for (const r of baseFilteredRows) {
      if (r.status === 'approved') approved += 1;
      else if (r.status === 'rejected') rejected += 1;
      else pending += 1;
    }
    return { pending, approved, rejected };
  }, [baseFilteredRows]);

  const officialFilteredRows = useMemo(
    () => baseFilteredRows.filter((r) => r.status === 'approved'),
    [baseFilteredRows]
  );

  const filteredRows = useMemo(
    () => baseFilteredRows.filter((r) => r.status === statusTab),
    [baseFilteredRows, statusTab]
  );

  useEffect(() => {
    setPage(1);
    setSelectedIds(new Set());
  }, [timeScope, anchorDate, staffFilter, debouncedSearch, pageSize, statusTab]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredRows.slice(start, start + pageSize);
  }, [filteredRows, safePage, pageSize]);

  const timeWindowRows = useMemo(() => {
    const monthPrefix = anchorDate.slice(0, 7);
    const weekStart = weekBounds.mon;
    const weekEnd = weekBounds.sun;
    return rows.filter((item) => {
      if (timeScope === 'day' && item.proposalDate !== anchorDate) {
        return false;
      }
      if (
        timeScope === 'week' &&
        (item.proposalDate < weekStart || item.proposalDate > weekEnd)
      ) {
        return false;
      }
      if (
        timeScope === 'month' &&
        item.proposalDate.slice(0, 7) !== monthPrefix
      ) {
        return false;
      }
      return true;
    });
  }, [rows, timeScope, anchorDate, weekBounds]);

  const staffParticipation = useMemo(() => {
    const submittedEmails = new Set<string>();
    const submittedUids = new Set<string>();
    const submittedShorts = new Set<string>();

    for (const r of timeWindowRows) {
      if (r.staffEmail) submittedEmails.add(r.staffEmail.trim().toLowerCase());
      if (r.staffUid) submittedUids.add(r.staffUid);
      const short = extractShortStaffName(r.staffShortName, r.staffEmail);
      const shortAcc = normalizeAccentedLower(short);
      if (shortAcc) submittedShorts.add(shortAcc);
    }

    const submittedStaff: StaffOptionEntry[] = [];
    const unsubmittedStaff: StaffOptionEntry[] = [];

    for (const staff of authorizedStaffList) {
      const hasSubmitted =
        (staff.email && submittedEmails.has(staff.email)) ||
        (staff.uid && submittedUids.has(staff.uid)) ||
        submittedShorts.has(staff.shortAccented);
      if (hasSubmitted) submittedStaff.push(staff);
      else unsubmittedStaff.push(staff);
    }

    return {
      submittedStaff,
      unsubmittedStaff,
      totalStaffCount: authorizedStaffList.length,
    };
  }, [timeWindowRows, authorizedStaffList]);

  const summaryStats = useMemo(() => {
    let totalQty = 0;
    let totalRegular = 0;
    let totalPromo = 0;
    for (const item of filteredRows) {
      totalQty += item.quantity;
      totalRegular += item.totalRegularPrice;
      totalPromo += item.totalPromoPrice;
    }
    return {
      count: filteredRows.length,
      totalQty,
      totalRegular,
      totalPromo,
    };
  }, [filteredRows]);

  const canEditItem = useCallback(
    (item: PromoProposalItem) =>
      canDeleteAny || canApprove || item.status === 'pending',
    [canDeleteAny, canApprove]
  );

  const canDeleteItem = useCallback(
    (item: PromoProposalItem) => {
      if (canDeleteAny || canApprove) return true;
      if (item.status !== 'pending') return false;
      const userEmailClean = user.email.trim().toLowerCase();
      return (
        item.createdBy === user.uid ||
        item.staffUid === user.uid ||
        (Boolean(item.staffEmail) &&
          item.staffEmail.trim().toLowerCase() === userEmailClean)
      );
    },
    [canDeleteAny, canApprove, user.uid, user.email]
  );

  const visibleSelectableRows = useMemo(
    () =>
      pagedRows.filter(
        (r) => canDeleteItem(r) || (canApprove && r.status === 'pending')
      ),
    [pagedRows, canDeleteItem, canApprove]
  );

  const duplicateMatchesById = useMemo(() => {
    const map = new Map<string, PromoProposalItem[]>();
    for (const r of rows) {
      const matches = findMatchingPromoProposals(rows, r, r.id);
      if (matches.length > 0) {
        map.set(r.id, matches);
      }
    }
    return map;
  }, [rows]);

  const selectedPendingIds = useMemo(
    () =>
      Array.from(selectedIds).filter((id) => {
        const target = rows.find((r) => r.id === id);
        return target?.status === 'pending';
      }),
    [selectedIds, rows]
  );

  const allVisibleSelected =
    visibleSelectableRows.length > 0 &&
    visibleSelectableRows.every((r) => selectedIds.has(r.id));

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      const next = new Set(selectedIds);
      visibleSelectableRows.forEach((r) => next.delete(r.id));
      setSelectedIds(next);
    } else {
      const next = new Set(selectedIds);
      visibleSelectableRows.forEach((r) => next.add(r.id));
      setSelectedIds(next);
    }
  };

  const toggleSelectOne = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
  };

  const resetForm = useCallback(() => {
    if (codeLookupTimerRef.current) {
      window.clearTimeout(codeLookupTimerRef.current);
      codeLookupTimerRef.current = null;
    }
    latestCodeInputRef.current = '';
    setEditingItem(null);
    setApprovingItem(null);
    setConfirmDuplicate(false);
    setLookupStatus('idle');
    setSkuSuggestionsOpen(false);
    setForm({
      proposalDate: formatYmd(new Date()),
      staffEmail: user.email,
      staffShortName: defaultShortName,
      staffUid: user.uid,
      productCode: '',
      barcode: '',
      productName: '',
      isParallelPromo: false,
      unit: 'Hộp',
      quantity: 1,
      expDate: '',
      oldDiscountRate: 0,
      isOldBuyOneGetOne: false,
      newDiscountRate: 0,
      isBuyOneGetOne: false,
      regularPrice: 0,
      reason: '',
      approveImmediately: false,
    });
  }, [user.email, user.uid, defaultShortName]);

  const isModalOpen = formOpen || editingItem !== null || approvingItem !== null;
  const isApproveMode = approvingItem !== null;
  const isEditMode = editingItem !== null && !isApproveMode;
  const isCreateMode = !isApproveMode && !isEditMode;
  const showNewRateControls =
    isApproveMode ||
    (isEditMode &&
      (canApprove ||
        editingItem.status !== 'pending' ||
        editingItem.isBuyOneGetOne ||
        editingItem.newDiscountRate > 0));

  const closeModal = useCallback(() => {
    if (saving) return;
    setFormOpen(false);
    resetForm();
  }, [saving, resetForm]);

  useEffect(() => {
    if (!isModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) closeModal();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isModalOpen, saving, closeModal]);

  const openCreateModal = () => {
    resetForm();
    setFormOpen(true);
  };

  const populateFormFromItem = (
    item: PromoProposalItem,
    forApproval: boolean
  ) => {
    const isOldBogo = Boolean(item.isOldBuyOneGetOne);
    const isNewBogo = Boolean(item.isBuyOneGetOne);
    const resolvedNewRate = isNewBogo
      ? 0
      : forApproval && (item.newDiscountRate ?? 0) <= 0
        ? 10
        : item.newDiscountRate ?? 0;

    setForm({
      proposalDate: item.proposalDate || formatYmd(new Date()),
      staffEmail: item.staffEmail || user.email,
      staffShortName:
        extractShortStaffName(item.staffShortName, item.staffEmail) ||
        defaultShortName,
      staffUid: item.staffUid || user.uid,
      productCode: item.productCode,
      barcode: item.barcode,
      productName: stripTrailingBadgeB(item.productName),
      isParallelPromo: Boolean(item.isParallelPromo),
      unit: item.unit || 'Hộp',
      quantity: item.quantity || 1,
      expDate: item.expDate || '',
      oldDiscountRate: isOldBogo ? 0 : item.oldDiscountRate ?? 0,
      isOldBuyOneGetOne: isOldBogo,
      newDiscountRate: resolvedNewRate,
      isBuyOneGetOne: isNewBogo,
      regularPrice: item.regularPrice ?? 0,
      reason: item.reason || '',
      approveImmediately: forApproval || item.status === 'approved',
    });
  };

  const openEditModal = (item: PromoProposalItem) => {
    setFormOpen(false);
    setApprovingItem(null);
    setEditingItem(item);
    setConfirmDuplicate(false);
    setLookupStatus('idle');
    setSkuSuggestionsOpen(false);
    populateFormFromItem(item, false);
  };

  const openApproveModal = (item: PromoProposalItem) => {
    if (!canApprove || reviewingId === item.id) return;
    setFormOpen(false);
    setEditingItem(null);
    setApprovingItem(item);
    setConfirmDuplicate(false);
    setLookupStatus('idle');
    setSkuSuggestionsOpen(false);
    populateFormFromItem(item, true);
  };

  const applyCatalogItemToForm = useCallback(
    (cat: ProductCatalogItem, keepSuggestionOpen = false) => {
      setLookupStatus('found');
      setSkuSuggestionsOpen(keepSuggestionOpen);
      setForm((prev) => ({
        ...prev,
        productCode: cat.productCode,
        barcode: cat.barcode || prev.barcode,
        productName: stripTrailingBadgeB(cat.name) || prev.productName,
        unit: cat.unit || prev.unit || 'Hộp',
        regularPrice: cat.price > 0 ? cat.price : prev.regularPrice,
      }));
    },
    []
  );

  const handleProductCodeChange = (rawCode: string) => {
    setForm((prev) => ({ ...prev, productCode: rawCode }));
    latestCodeInputRef.current = rawCode;
    if (codeLookupTimerRef.current) {
      window.clearTimeout(codeLookupTimerRef.current);
      codeLookupTimerRef.current = null;
    }

    const key = normalizeLookupKey(rawCode);
    if (!key) {
      setLookupStatus('idle');
      setSkuSuggestionsOpen(false);
      return;
    }

    const cached = catalogMaps.byCode.get(key) || catalogMaps.byBarcode.get(key);
    if (cached) {
      applyCatalogItemToForm(cached, true);
      return;
    }

    setSkuSuggestionsOpen(false);
    setLookupStatus('idle');
    if (!client) return;

    codeLookupTimerRef.current = window.setTimeout(() => {
      void (async () => {
        const directCat = await lookupCatalogItemDirect(client, rawCode.trim());
        if (latestCodeInputRef.current !== rawCode) return;
        if (!directCat) {
          setLookupStatus('not_found');
          setSkuSuggestionsOpen(false);
          return;
        }
        setCatalogCache((prev) =>
          prev.some((c) => c.id === directCat.id) ? prev : [...prev, directCat]
        );
        applyCatalogItemToForm(directCat, true);
      })();
    }, 220);
  };

  // Only suggest when typed input matches an exact productCode or exact barcode
  const matchingCatalogSuggestions = useMemo(() => {
    const exactKey = normalizeLookupKey(form.productCode);
    if (!exactKey || catalogCache.length === 0) return [];
    const results: ProductCatalogItem[] = [];
    for (const item of catalogCache) {
      const codeKey = normalizeLookupKey(item.productCode);
      const barKey = normalizeLookupKey(item.barcode);
      if (codeKey === exactKey || (barKey && barKey === exactKey)) {
        results.push(item);
        if (results.length >= 5) break;
      }
    }
    return results;
  }, [form.productCode, catalogCache]);

  const duplicateMatches = useMemo(() => {
    if (!isModalOpen) return [];
    const excludeId = editingItem?.id ?? approvingItem?.id ?? null;
    return findMatchingPromoProposals(
      rows,
      {
        productCode: form.productCode,
        expDate: form.expDate,
        oldDiscountRate: form.oldDiscountRate,
        isOldBuyOneGetOne: form.isOldBuyOneGetOne,
        isParallelPromo: form.isParallelPromo,
        proposalDate: form.proposalDate,
        staffUid: form.staffUid,
        staffEmail: form.staffEmail,
        staffShortName: form.staffShortName,
      },
      excludeId
    );
  }, [
    isModalOpen,
    rows,
    form.productCode,
    form.expDate,
    form.oldDiscountRate,
    form.isOldBuyOneGetOne,
    form.isParallelPromo,
    form.proposalDate,
    form.staffUid,
    form.staffEmail,
    form.staffShortName,
    editingItem?.id,
    approvingItem?.id,
  ]);

  useEffect(() => {
    setConfirmDuplicate(false);
  }, [
    form.productCode,
    form.expDate,
    form.oldDiscountRate,
    form.isOldBuyOneGetOne,
    form.isParallelPromo,
    form.proposalDate,
    form.staffUid,
    form.staffEmail,
    form.staffShortName,
  ]);

  const liveFormTotals = useMemo(
    () =>
      calcProposalLineTotals(
        form.quantity,
        form.regularPrice,
        showNewRateControls ? form.newDiscountRate : 0,
        showNewRateControls ? form.isBuyOneGetOne : false
      ),
    [
      form.quantity,
      form.regularPrice,
      form.newDiscountRate,
      form.isBuyOneGetOne,
      showNewRateControls,
    ]
  );

  const livePreviewProductName = useMemo(
    () => formatProposalProductName(form.productName, form.isParallelPromo),
    [form.productName, form.isParallelPromo]
  );

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const cleanCode = form.productCode.trim();
    const cleanName = stripTrailingBadgeB(form.productName);
    const cleanReason = form.reason.trim();

    if (!cleanCode || !cleanName) {
      onNotify('error', 'Vui lòng nhập Mã hàng và Tên hàng.');
      return;
    }
    if (!cleanReason) {
      onNotify('error', 'Vui lòng nhập Lý do chạy CTKM.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.proposalDate)) {
      onNotify('error', 'Ngày đề xuất không hợp lệ.');
      return;
    }

    if (isCreateMode && duplicateMatches.length > 0 && !confirmDuplicate) {
      onNotify(
        'info',
        `Đề xuất mã ${cleanCode}${form.expDate ? ` (HSD ${formatViDate(form.expDate)})` : ''} bị trùng lặp (cùng Mã hàng, HSD, tỷ lệ cũ, chế độ CTKM, ngày gửi & nhân sự). Vui lòng tick xác nhận trùng lặp nếu vẫn muốn gửi.`
      );
      return;
    }

    setSaving(true);
    try {
      const isOldBogo = Boolean(form.isOldBuyOneGetOne);
      const isNewBogo = showNewRateControls ? Boolean(form.isBuyOneGetOne) : false;
      const resolvedNewRate = !showNewRateControls
        ? 0
        : isNewBogo
          ? 0
          : Math.max(0, Math.min(100, Number(form.newDiscountRate) || 0));

      const targetRecord = approvingItem ?? editingItem;
      const payload = {
        proposalDate: form.proposalDate,
        staffUid: form.staffUid || user.uid,
        staffEmail: form.staffEmail || user.email,
        staffShortName: form.staffShortName || defaultShortName,
        productCode: cleanCode,
        barcode: form.barcode.trim(),
        productName: cleanName,
        isParallelPromo: Boolean(form.isParallelPromo),
        unit: form.unit.trim() || 'Hộp',
        quantity: Math.max(1, Math.round(Number(form.quantity) || 1)),
        expDate: form.expDate.trim(),
        oldDiscountRate: isOldBogo
          ? 0
          : Math.max(0, Math.min(100, Number(form.oldDiscountRate) || 0)),
        isOldBuyOneGetOne: isOldBogo,
        newDiscountRate: resolvedNewRate,
        isBuyOneGetOne: isNewBogo,
        regularPrice: Math.max(0, Math.round(Number(form.regularPrice) || 0)),
        reason: cleanReason,
        sourceExpiryId: targetRecord?.sourceExpiryId ?? null,
        updatedBy: user.email,
      };

      if (approvingItem) {
        await updatePromoProposal(approvingItem.id, {
          ...payload,
          status: 'approved',
          approvedBy: defaultShortName,
        });
        let syncedExpiryCount = 0;
        if (client) {
          const noteBuilder = (curNote: string) =>
            mergeExpiryPromoNote(
              curNote,
              payload.newDiscountRate,
              'approved',
              '',
              payload.isBuyOneGetOne
            );
          if (approvingItem.sourceExpiryId) {
            const noteRes = await updateExpiryPromoNoteById(
              client,
              approvingItem.sourceExpiryId,
              noteBuilder,
              user.email
            );
            if (!noteRes.error) syncedExpiryCount = 1;
          } else if (payload.productCode && payload.expDate) {
            const noteRes = await updateExpiryPromoNotesByCodeAndExp(
              client,
              payload.productCode,
              payload.expDate,
              noteBuilder,
              user.email
            );
            syncedExpiryCount = noteRes.updatedCount;
          }
        }
        setSelectedIds((prev) => {
          const next = new Set(prev);
          next.delete(approvingItem.id);
          return next;
        });
        captureScrollAnchor(approvingItem.id);
        onNotify(
          'success',
          !approvingItem.sourceExpiryId && syncedExpiryCount > 0
            ? `Đã duyệt mã ${cleanCode} (${formatProposalDiscountLabel(payload.newDiscountRate, payload.isBuyOneGetOne)}) và đồng bộ ghi chú sang Kiểm soát HSD (${syncedExpiryCount} dòng).`
            : `Đã duyệt mã ${cleanCode} (${formatProposalDiscountLabel(payload.newDiscountRate, payload.isBuyOneGetOne)}) vào Bảng đề xuất CTKM chính thức.`
        );
        onLogActivity(
          'approve',
          approvingItem.id,
          `Duyệt đề xuất CTKM ${cleanCode} (${formatProposalDiscountLabel(payload.newDiscountRate, payload.isBuyOneGetOne)})`
        );
      } else if (editingItem) {
        const nextStatus: PromoProposalStatus | undefined = canApprove
          ? form.approveImmediately
            ? 'approved'
            : editingItem.status === 'approved'
              ? 'pending'
              : undefined
          : undefined;
        await updatePromoProposal(editingItem.id, {
          ...payload,
          ...(nextStatus
            ? {
                status: nextStatus,
                approvedBy:
                  nextStatus === 'approved'
                    ? editingItem.approvedBy || defaultShortName
                    : '',
              }
            : {}),
        });
        if (client) {
          const syncedStatus = nextStatus || editingItem.status;
          const noteBuilder = (curNote: string) =>
            mergeExpiryPromoNote(
              curNote,
              payload.newDiscountRate,
              syncedStatus,
              '',
              payload.isBuyOneGetOne
            );
          if (editingItem.sourceExpiryId) {
            await updateExpiryPromoNoteById(
              client,
              editingItem.sourceExpiryId,
              noteBuilder,
              user.email
            );
          } else if (payload.productCode && payload.expDate && syncedStatus === 'approved') {
            await updateExpiryPromoNotesByCodeAndExp(
              client,
              payload.productCode,
              payload.expDate,
              noteBuilder,
              user.email
            );
          } else if (
            editingItem.status === 'approved' &&
            syncedStatus !== 'approved' &&
            payload.productCode &&
            payload.expDate
          ) {
            const targetKey = normalizePromoCodeKey(payload.productCode);
            const targetExp = payload.expDate.trim();
            const fallbackApproved = rows.find(
              (r) =>
                r.id !== editingItem.id &&
                r.status === 'approved' &&
                !r.sourceExpiryId &&
                normalizePromoCodeKey(r.productCode) === targetKey &&
                r.expDate.trim() === targetExp
            );
            await updateExpiryPromoNotesByCodeAndExp(
              client,
              payload.productCode,
              payload.expDate,
              (curNote) =>
                fallbackApproved
                  ? mergeExpiryPromoNote(
                      curNote,
                      fallbackApproved.newDiscountRate,
                      'approved',
                      '',
                      fallbackApproved.isBuyOneGetOne
                    )
                  : mergeExpiryPromoNote(curNote, 0, 'pending'),
              user.email
            );
          }
        }
        captureScrollAnchor(editingItem.id);
        onNotify(
          'success',
          nextStatus === 'approved' && editingItem.status !== 'approved'
            ? `Đã lưu & duyệt mã ${cleanCode} vào bảng đề xuất CTKM chính thức.`
            : `Đã cập nhật đề xuất CTKM mã ${cleanCode}.`
        );
        onLogActivity(
          nextStatus === 'approved' && editingItem.status !== 'approved'
            ? 'approve'
            : 'update',
          editingItem.id,
          `Sửa đề xuất CTKM ${cleanCode} (${formatProposalProductName(cleanName, payload.isParallelPromo)})`
        );
      } else {
        const newId = await createPromoProposal({
          ...payload,
          status: 'pending',
          approvedBy: '',
        });
        hasAutoSelectedTabRef.current = true;
        setStatusTab('pending');
        onNotify(
          'success',
          `Đã gửi đề xuất CTKM mã ${cleanCode} vào mục Chờ duyệt.`
        );
        onLogActivity(
          'create',
          newId,
          `Thêm đề xuất CTKM ${cleanCode} (${formatProposalProductName(cleanName, payload.isParallelPromo)})`
        );
      }
      setFormOpen(false);
      resetForm();
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể lưu đề xuất CTKM.'
      );
    } finally {
      setSaving(false);
    }
  };

  const openRejectModal = (item: PromoProposalItem) => {
    if (!canApprove || reviewingId || rejectSaving) return;
    setRejectingItem(item);
    setRejectionNote(item.rejectionReason || '');
  };

  const closeRejectModal = useCallback(() => {
    if (rejectSaving) return;
    setRejectingItem(null);
    setRejectionNote('');
  }, [rejectSaving]);

  useEffect(() => {
    if (!rejectingItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !rejectSaving) closeRejectModal();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [rejectingItem, rejectSaving, closeRejectModal]);

  const handleReviewOne = async (
    item: PromoProposalItem,
    decision: 'approved' | 'rejected',
    reasonNote = ''
  ) => {
    if (!canApprove || reviewingId) return false;
    setReviewingId(item.id);
    try {
      await reviewPromoProposal(
        item.id,
        decision,
        defaultShortName,
        user.email,
        reasonNote
      );
      let syncedExpiryCount = 0;
      if (client) {
        const noteBuilder = (curNote: string) =>
          mergeExpiryPromoNote(
            curNote,
            item.newDiscountRate,
            decision,
            reasonNote,
            item.isBuyOneGetOne
          );
        if (item.sourceExpiryId) {
          const noteRes = await updateExpiryPromoNoteById(
            client,
            item.sourceExpiryId,
            noteBuilder,
            user.email
          );
          if (noteRes.error) {
            onNotify(
              'info',
              `Đã ${decision === 'approved' ? 'duyệt' : 'từ chối'} nhưng chưa cập nhật ghi chú HSD: ${noteRes.error}`
            );
          } else {
            syncedExpiryCount = 1;
          }
        } else if (decision === 'approved' && item.productCode && item.expDate) {
          const noteRes = await updateExpiryPromoNotesByCodeAndExp(
            client,
            item.productCode,
            item.expDate,
            noteBuilder,
            user.email
          );
          if (noteRes.error) {
            onNotify(
              'info',
              `Đã duyệt nhưng chưa đồng bộ ghi chú sang Kiểm soát HSD: ${noteRes.error}`
            );
          } else {
            syncedExpiryCount = noteRes.updatedCount;
          }
        }
      }
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      onNotify(
        'success',
        decision === 'approved'
          ? !item.sourceExpiryId && syncedExpiryCount > 0
            ? `Đã duyệt mã ${item.productCode} và đồng bộ ghi chú sang Kiểm soát HSD (${syncedExpiryCount} dòng).`
            : `Đã duyệt mã ${item.productCode} vào Bảng đề xuất CTKM chính thức.`
          : `Đã từ chối đề xuất CTKM mã ${item.productCode}.`
      );
      onLogActivity(
        decision === 'approved' ? 'approve' : 'update',
        item.id,
        `${decision === 'approved' ? 'Duyệt' : 'Từ chối'} đề xuất CTKM ${item.productCode} (${formatProposalDiscountLabel(item.newDiscountRate, item.isBuyOneGetOne)})${reasonNote ? ` - ${reasonNote}` : ''}`
      );
      return true;
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xử lý duyệt đề xuất.'
      );
      return false;
    } finally {
      setReviewingId(null);
    }
  };

  const handleSubmitReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectingItem || rejectSaving) return;
    const cleanReason = rejectionNote.trim();
    if (!cleanReason) {
      onNotify('error', 'Vui lòng nhập ghi chú lý do không duyệt đề xuất.');
      return;
    }
    setRejectSaving(true);
    try {
      const ok = await handleReviewOne(rejectingItem, 'rejected', cleanReason);
      if (ok) {
        setRejectingItem(null);
        setRejectionNote('');
      }
    } finally {
      setRejectSaving(false);
    }
  };

  const handleApproveSelected = async () => {
    if (!canApprove || approvingBatch || selectedPendingIds.length === 0) return;
    const targets = selectedPendingIds
      .map((id) => rows.find((r) => r.id === id))
      .filter((r): r is PromoProposalItem => Boolean(r));
    const missingNewRate = targets.filter(
      (t) => !t.isBuyOneGetOne && (Number(t.newDiscountRate) || 0) <= 0
    );
    if (missingNewRate.length > 0) {
      onNotify(
        'info',
        `Có ${missingNewRate.length} đề xuất chưa thiết lập Tỷ lệ mới. Vui lòng nhấn Duyệt từng dòng để nhập Tỷ lệ mới trước khi đưa vào bảng chính thức.`
      );
      return;
    }
    setApprovingBatch(true);
    try {
      await approvePromoProposalsBatch(
        selectedPendingIds,
        defaultShortName,
        user.email
      );
      let batchSyncedByCodeCount = 0;
      if (client) {
        const linked = targets.filter((t) => Boolean(t.sourceExpiryId));
        const matchByCodeExp = targets.filter(
          (t) => !t.sourceExpiryId && Boolean(t.productCode.trim()) && Boolean(t.expDate.trim())
        );
        if (linked.length > 0) {
          await Promise.all(
            linked.map((t) =>
              updateExpiryPromoNoteById(
                client,
                t.sourceExpiryId!,
                (curNote) =>
                  mergeExpiryPromoNote(
                    curNote,
                    t.newDiscountRate,
                    'approved',
                    '',
                    t.isBuyOneGetOne
                  ),
                user.email
              )
            )
          );
        }
        if (matchByCodeExp.length > 0) {
          const codeSyncResults = await Promise.all(
            matchByCodeExp.map((t) =>
              updateExpiryPromoNotesByCodeAndExp(
                client,
                t.productCode,
                t.expDate,
                (curNote) =>
                  mergeExpiryPromoNote(
                    curNote,
                    t.newDiscountRate,
                    'approved',
                    '',
                    t.isBuyOneGetOne
                  ),
                user.email
              )
            )
          );
          batchSyncedByCodeCount = codeSyncResults.reduce(
            (sum, r) => sum + r.updatedCount,
            0
          );
        }
      }
      setSelectedIds(new Set());
      onNotify(
        'success',
        batchSyncedByCodeCount > 0
          ? `Đã duyệt ${targets.length} đề xuất vào Bảng đề xuất CTKM chính thức và đồng bộ ghi chú sang Kiểm soát HSD (${batchSyncedByCodeCount} dòng).`
          : `Đã duyệt ${targets.length} đề xuất vào Bảng đề xuất CTKM chính thức.`
      );
      onLogActivity(
        'approve',
        'batch',
        `Duyệt ${targets.length} đề xuất CTKM vào bảng chính thức`
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể duyệt hàng loạt.'
      );
    } finally {
      setApprovingBatch(false);
    }
  };

  const handleDeleteOne = async (item: PromoProposalItem) => {
    if (!canDeleteItem(item)) return;
    try {
      await deletePromoProposal(item.id);
      if (item.status === 'approved' && client) {
        if (item.sourceExpiryId) {
          await updateExpiryPromoNoteById(
            client,
            item.sourceExpiryId,
            (curNote) => mergeExpiryPromoNote(curNote, 0, 'rejected'),
            user.email
          );
        } else if (item.productCode && item.expDate) {
          const targetKey = normalizePromoCodeKey(item.productCode);
          const targetExp = item.expDate.trim();
          const fallbackApproved = rows.find(
            (r) =>
              r.id !== item.id &&
              r.status === 'approved' &&
              !r.sourceExpiryId &&
              normalizePromoCodeKey(r.productCode) === targetKey &&
              r.expDate.trim() === targetExp
          );
          await updateExpiryPromoNotesByCodeAndExp(
            client,
            item.productCode,
            item.expDate,
            (curNote) =>
              fallbackApproved
                ? mergeExpiryPromoNote(
                    curNote,
                    fallbackApproved.newDiscountRate,
                    'approved',
                    '',
                    fallbackApproved.isBuyOneGetOne
                  )
                : mergeExpiryPromoNote(curNote, 0, 'rejected'),
            user.email
          );
        }
      }
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      onNotify('success', `Đã xóa đề xuất mã ${item.productCode}.`);
      onLogActivity(
        'delete',
        item.id,
        `Xóa đề xuất CTKM ${item.productCode} (${item.staffShortName})`
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xóa đề xuất.'
      );
    }
  };

  const handleDeleteSelected = async () => {
    const idsToDelete = Array.from(selectedIds).filter((id) => {
      const target = rows.find((r) => r.id === id);
      return target ? canDeleteItem(target) : false;
    });
    if (idsToDelete.length === 0) return;

    const deletedIdSet = new Set(idsToDelete);
    const targetsToDelete = rows.filter((r) => deletedIdSet.has(r.id));
    setDeletingBatch(true);
    try {
      await deletePromoProposalsBatch(idsToDelete);
      if (client) {
        const linkedExpiryIds = Array.from(
          new Set(
            targetsToDelete
              .filter((t) => Boolean(t.sourceExpiryId) && t.status === 'approved')
              .map((t) => t.sourceExpiryId!)
          )
        );
        if (linkedExpiryIds.length > 0) {
          await Promise.all(
            linkedExpiryIds.map((expId) =>
              updateExpiryPromoNoteById(
                client,
                expId,
                (curNote) => mergeExpiryPromoNote(curNote, 0, 'rejected'),
                user.email
              )
            )
          );
        }
        const unlinkedApproved = targetsToDelete.filter(
          (t) =>
            !t.sourceExpiryId &&
            t.status === 'approved' &&
            Boolean(t.productCode.trim()) &&
            Boolean(t.expDate.trim())
        );
        if (unlinkedApproved.length > 0) {
          const seenKeys = new Set<string>();
          for (const t of unlinkedApproved) {
            const key = `${normalizePromoCodeKey(t.productCode)}__${t.expDate.trim()}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            const targetKey = normalizePromoCodeKey(t.productCode);
            const targetExp = t.expDate.trim();
            const fallbackApproved = rows.find(
              (r) =>
                !deletedIdSet.has(r.id) &&
                r.status === 'approved' &&
                !r.sourceExpiryId &&
                normalizePromoCodeKey(r.productCode) === targetKey &&
                r.expDate.trim() === targetExp
            );
            await updateExpiryPromoNotesByCodeAndExp(
              client,
              t.productCode,
              t.expDate,
              (curNote) =>
                fallbackApproved
                  ? mergeExpiryPromoNote(
                      curNote,
                      fallbackApproved.newDiscountRate,
                      'approved',
                      '',
                      fallbackApproved.isBuyOneGetOne
                    )
                  : mergeExpiryPromoNote(curNote, 0, 'rejected'),
              user.email
            );
          }
        }
      }
      setSelectedIds(new Set());
      setConfirmBatchDelete(false);
      onNotify('success', `Đã xóa ${idsToDelete.length} đề xuất CTKM.`);
      onLogActivity(
        'delete',
        'batch',
        `Xóa ${idsToDelete.length} đề xuất CTKM`
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xóa hàng loạt.'
      );
    } finally {
      setDeletingBatch(false);
    }
  };

  const handleExportExcel = async () => {
    if (exporting) return;
    if (officialFilteredRows.length === 0) {
      onNotify(
        'info',
        'Chưa có dữ liệu đã duyệt trong Bảng đề xuất CTKM chính thức phù hợp bộ lọc để xuất Excel.'
      );
      return;
    }
    setExporting(true);
    try {
      const labelParts = [activeTimeLabel];
      if (staffFilter.trim()) {
        labelParts.push(`NV: ${staffFilter.trim()}`);
      }
      const fileName = await exportPromoProposalsToExcel(
        officialFilteredRows,
        labelParts.join(' · ')
      );
      onNotify('success', `Đã xuất file Excel chính thức: ${fileName}`);
      onLogActivity(
        'export',
        'promo_proposals_excel',
        `Xuất Excel Đề xuất CTKM chính thức (${officialFilteredRows.length} dòng)`
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xuất file Excel.'
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Top Compact Summary Strip + Staff Submission Participation */}
      <div className="space-y-2">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          <div className="bg-white border border-slate-200 rounded-xl px-3 py-2">
            <p className="text-[11px] font-medium text-slate-500">Số dòng đề xuất</p>
            <p className="mt-0.5 text-base font-bold text-slate-900 tabular-nums">
              {summaryStats.count}
            </p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl px-3 py-2">
            <p className="text-[11px] font-medium text-slate-500">Tổng số lượng</p>
            <p className="mt-0.5 text-base font-bold text-slate-900 tabular-nums">
              {summaryStats.totalQty.toLocaleString('vi-VN')}
            </p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl px-3 py-2">
            <p className="text-[11px] font-medium text-slate-500">Tổng giá bán</p>
            <p className="mt-0.5 text-base font-bold text-slate-900 tabular-nums truncate">
              {formatMoney(summaryStats.totalRegular)}
            </p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl px-3 py-2">
            <p className="text-[11px] font-medium text-slate-500">Tổng giá KM</p>
            <p className="mt-0.5 text-base font-bold text-sky-700 tabular-nums truncate">
              {formatMoney(summaryStats.totalPromo)}
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              setParticipationView((prev) =>
                prev === 'submitted' ? null : 'submitted'
              )
            }
            title="Nhấn để xem danh sách user đã gửi đề xuất"
            className={`text-left border rounded-xl px-3 py-2 transition-colors cursor-pointer ${
              participationView === 'submitted'
                ? 'border-emerald-400 bg-emerald-50/80'
                : 'border-slate-200 bg-white hover:bg-slate-50'
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-slate-500">
                User đã gửi ĐX
              </span>
              <Users className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
            </div>
            <p className="mt-0.5 text-base font-bold text-emerald-700 tabular-nums">
              {staffParticipation.submittedStaff.length}
              <span className="text-xs font-medium text-slate-400">
                /{staffParticipation.totalStaffCount}
              </span>
            </p>
          </button>
          <button
            type="button"
            onClick={() =>
              setParticipationView((prev) =>
                prev === 'unsubmitted' ? null : 'unsubmitted'
              )
            }
            title="Nhấn để xem danh sách user chưa gửi đề xuất"
            className={`text-left border rounded-xl px-3 py-2 transition-colors cursor-pointer ${
              participationView === 'unsubmitted'
                ? 'border-amber-400 bg-amber-50/80'
                : 'border-slate-200 bg-white hover:bg-slate-50'
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-slate-500">
                User chưa gửi ĐX
              </span>
              <Users className="h-3.5 w-3.5 text-amber-600 shrink-0" />
            </div>
            <p
              className={`mt-0.5 text-base font-bold tabular-nums ${
                staffParticipation.unsubmittedStaff.length > 0
                  ? 'text-amber-700'
                  : 'text-slate-700'
              }`}
            >
              {staffParticipation.unsubmittedStaff.length}
              <span className="text-xs font-medium text-slate-400">
                /{staffParticipation.totalStaffCount}
              </span>
            </p>
          </button>
        </div>

        {participationView && (
          <div className="bg-white border border-slate-200 rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <span
                className={`font-semibold ${
                  participationView === 'submitted'
                    ? 'text-emerald-700'
                    : 'text-amber-700'
                }`}
              >
                {participationView === 'submitted'
                  ? `Đã gửi đề xuất (${activeTimeLabel}):`
                  : `Chưa gửi đề xuất (${activeTimeLabel}):`}
              </span>
              {(participationView === 'submitted'
                ? staffParticipation.submittedStaff
                : staffParticipation.unsubmittedStaff
              ).length === 0 ? (
                <span className="text-slate-500">Không có nhân sự nào.</span>
              ) : (
                <span className="text-slate-800 font-medium">
                  {(participationView === 'submitted'
                    ? staffParticipation.submittedStaff
                    : staffParticipation.unsubmittedStaff
                  )
                    .map((s) => s.shortName)
                    .join(', ')}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setParticipationView(null)}
              aria-label="Đóng danh sách nhân sự"
              className="p-1 rounded text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Queue Switcher: Chờ duyệt vs Bảng đề xuất CTKM chính thức vs Từ chối */}
      <div className="bg-white border border-slate-200 rounded-xl p-3 space-y-2.5">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2 pb-2.5 border-b border-slate-100">
          <div
            className="inline-flex flex-wrap items-center rounded-lg border border-slate-200 bg-slate-50 p-1 gap-1"
            role="tablist"
            aria-label="Phân loại trạng thái đề xuất CTKM"
          >
            <button
              type="button"
              role="tab"
              aria-selected={statusTab === 'pending'}
              onClick={() => {
                hasAutoSelectedTabRef.current = true;
                setStatusTab('pending');
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                statusTab === 'pending'
                  ? 'bg-amber-600 text-white shadow-xs'
                  : 'text-slate-700 hover:text-slate-900 hover:bg-white'
              }`}
            >
              <Clock className="h-3.5 w-3.5" />
              <span>Chờ duyệt</span>
              <span className="font-mono tabular-nums">
                ({statusCounts.pending})
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={statusTab === 'approved'}
              onClick={() => {
                hasAutoSelectedTabRef.current = true;
                setStatusTab('approved');
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                statusTab === 'approved'
                  ? 'bg-emerald-600 text-white shadow-xs'
                  : 'text-slate-700 hover:text-slate-900 hover:bg-white'
              }`}
            >
              <CheckCheck className="h-3.5 w-3.5" />
              <span>Bảng đề xuất CTKM chính thức</span>
              <span className="font-mono tabular-nums">
                ({statusCounts.approved})
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={statusTab === 'rejected'}
              onClick={() => {
                hasAutoSelectedTabRef.current = true;
                setStatusTab('rejected');
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                statusTab === 'rejected'
                  ? 'bg-rose-600 text-white shadow-xs'
                  : 'text-slate-700 hover:text-slate-900 hover:bg-white'
              }`}
            >
              <X className="h-3.5 w-3.5" />
              <span>Từ chối</span>
              <span className="font-mono tabular-nums">
                ({statusCounts.rejected})
              </span>
            </button>
          </div>

          <p className="text-xs text-slate-500">
            {canApprove
              ? 'Quyền duyệt: Trưởng ca / Giám sát / Quản lý có thể duyệt đề xuất vào bảng chính thức.'
              : 'Nhân viên có thể xem và chỉnh sửa mục Chờ duyệt; chỉ xem Bảng đề xuất CTKM chính thức và mục Từ chối.'}
          </p>
        </div>

        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          {/* Time Filter: Ngày / Tuần / Tháng / Tất cả */}
          <div className="flex flex-wrap items-center gap-2">
            <div
              className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-1"
              role="group"
              aria-label="Lọc theo thời gian"
            >
              {(
                [
                  { id: 'all', label: 'Tất cả' },
                  { id: 'day', label: 'Ngày' },
                  { id: 'week', label: 'Tuần' },
                  { id: 'month', label: 'Tháng' },
                ] as const
              ).map((opt) => {
                const active = timeScope === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setTimeScope(opt.id)}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                      active
                        ? 'bg-sky-600 text-white shadow-xs'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {timeScope !== 'all' && (
              <div className="flex items-center gap-1.5">
                <div className="relative">
                  <Calendar className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="date"
                    value={anchorDate}
                    onChange={(e) => {
                      if (e.target.value) setAnchorDate(e.target.value);
                    }}
                    aria-label="Chọn mốc thời gian lọc"
                    className="min-h-[38px] pl-8 pr-2.5 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-600 tabular-nums"
                  />
                </div>
                <span className="text-xs font-medium text-slate-600 bg-slate-100 px-2.5 py-1.5 rounded-lg tabular-nums">
                  {activeTimeLabel}
                </span>
              </div>
            )}
          </div>

          {/* Compact Icon Action Buttons */}
          <div className="flex items-center gap-2 self-end lg:self-auto">
            {canApprove && statusTab === 'pending' && selectedPendingIds.length > 0 && (
              <button
                type="button"
                disabled={approvingBatch}
                onClick={() => void handleApproveSelected()}
                title={`Duyệt ${selectedPendingIds.length} đề xuất đã chọn`}
                className="inline-flex items-center gap-1.5 h-10 px-3 rounded-lg border border-emerald-300 bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 text-xs font-semibold transition-colors cursor-pointer"
              >
                <CheckCheck className="h-4 w-4" />
                <span>
                  {approvingBatch
                    ? 'Đang duyệt...'
                    : `Duyệt (${selectedPendingIds.length})`}
                </span>
              </button>
            )}

            {selectedIds.size > 0 && (
              <button
                type="button"
                onClick={() => setConfirmBatchDelete(true)}
                title={`Xóa ${selectedIds.size} đề xuất đã chọn`}
                aria-label={`Xóa ${selectedIds.size} đề xuất đã chọn`}
                className="inline-flex items-center gap-1.5 h-10 px-3 rounded-lg border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 text-xs font-semibold transition-colors cursor-pointer"
              >
                <Trash2 className="h-4 w-4" />
                <span className="tabular-nums">{selectedIds.size}</span>
              </button>
            )}

            {canExportExcel && (
              <button
                type="button"
                onClick={() => void handleExportExcel()}
                disabled={exporting || officialFilteredRows.length === 0}
                title={`Xuất Excel bảng đề xuất CTKM chính thức (${officialFilteredRows.length} dòng đã duyệt)`}
                aria-label="Xuất Excel bảng đề xuất CTKM chính thức"
                className="inline-flex items-center justify-center w-10 h-10 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                <FileSpreadsheet
                  className={`h-4.5 w-4.5 ${exporting ? 'animate-pulse' : ''}`}
                />
              </button>
            )}

            <button
              type="button"
              onClick={openCreateModal}
              title="Thêm đề xuất CTKM mới"
              aria-label="Thêm đề xuất CTKM mới"
              className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-sky-600 text-white hover:bg-sky-700 shadow-xs transition-colors cursor-pointer"
            >
              <Plus className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Search + Authorized Staff Filter */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 pt-1">
          <div className="md:col-span-7 relative">
            <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm Mã hàng, Mã vạch, Tên hàng, Lý do chạy CTKM..."
              className="w-full min-h-[40px] pl-9 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
          </div>

          <div className="md:col-span-5 relative" ref={staffComboRef}>
            <UserCheck className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={staffFilter}
              onFocus={() => setStaffComboOpen(true)}
              onChange={(e) => {
                setStaffFilter(e.target.value);
                setStaffComboOpen(true);
              }}
              placeholder="Lọc theo NV được cấp quyền (tên rút gọn)..."
              className="w-full min-h-[40px] pl-9 pr-14 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
            {staffFilter && (
              <button
                type="button"
                onClick={() => setStaffFilter('')}
                aria-label="Xóa lọc nhân sự"
                className="absolute right-8 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setStaffComboOpen((o) => !o)}
              aria-label="Mở danh sách nhân sự"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <ChevronDown className="h-4 w-4" />
            </button>

            {staffComboOpen && (
              <div className="absolute z-30 mt-1 w-full max-h-56 overflow-y-auto bg-white border border-slate-200 rounded-lg shadow-lg py-1">
                <button
                  type="button"
                  onClick={() => {
                    setStaffFilter('');
                    setStaffComboOpen(false);
                  }}
                  className={`w-full text-left px-3 py-2 text-sm flex items-center justify-between hover:bg-slate-50 cursor-pointer ${
                    !staffFilter ? 'font-semibold text-sky-700 bg-sky-50/70' : 'text-slate-700'
                  }`}
                >
                  <span>Tất cả nhân sự</span>
                  {!staffFilter && <Check className="h-4 w-4 text-sky-600" />}
                </button>
                {filteredStaffOptions.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-slate-500">
                    Không tìm thấy nhân sự phù hợp.
                  </p>
                ) : (
                  filteredStaffOptions.map((opt) => {
                    const selected =
                      normalizeAccentedLower(staffFilter) === opt.shortAccented;
                    return (
                      <button
                        key={opt.shortAccented}
                        type="button"
                        onClick={() => {
                          setStaffFilter(opt.shortName);
                          setStaffComboOpen(false);
                        }}
                        className={`w-full text-left px-3 py-2 text-sm flex items-center justify-between hover:bg-slate-50 cursor-pointer ${
                          selected
                            ? 'font-semibold text-sky-700 bg-sky-50/70'
                            : 'text-slate-800'
                        }`}
                      >
                        <span>{opt.shortName}</span>
                        {selected && <Check className="h-4 w-4 text-sky-600" />}
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Compact Data Table (Desktop) & Card List (Mobile) */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {/* Compact Table Toolbar: Density / Zoom & Collapse */}
        <div className="px-3 py-2 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span className="font-semibold text-slate-800 tabular-nums">
              {statusTab === 'pending'
                ? 'Chờ duyệt'
                : statusTab === 'rejected'
                  ? 'Từ chối'
                  : 'Bảng CTKM chính thức'}{' '}
              · {filteredRows.length} dòng
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {!tableCollapsed && (
              <div className="hidden lg:inline-flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden">
                <button
                  type="button"
                  disabled={tableZoom <= TABLE_ZOOM_LEVELS[0]}
                  onClick={() =>
                    setTableZoom((z) => {
                      const idx = TABLE_ZOOM_LEVELS.indexOf(z);
                      return idx > 0 ? TABLE_ZOOM_LEVELS[idx - 1] : z;
                    })
                  }
                  title="Thu gọn kích thước bảng"
                  aria-label="Thu gọn kích thước bảng"
                  className="h-7 w-7 flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-40 border-r border-slate-200 cursor-pointer"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setTableZoom((z) => (z === 100 ? 85 : 100))}
                  title="Đổi nhanh tỉ lệ hiển thị bảng"
                  className="h-7 px-2 text-[11px] font-mono font-bold tabular-nums text-slate-800 hover:bg-slate-50 cursor-pointer inline-flex items-center gap-1"
                >
                  {tableZoom < 100 ? (
                    <Maximize2 className="h-3 w-3 text-sky-600" />
                  ) : (
                    <Minimize2 className="h-3 w-3 text-slate-500" />
                  )}
                  <span>{tableZoom}%</span>
                </button>
                <button
                  type="button"
                  disabled={tableZoom >= TABLE_ZOOM_LEVELS[TABLE_ZOOM_LEVELS.length - 1]}
                  onClick={() =>
                    setTableZoom((z) => {
                      const idx = TABLE_ZOOM_LEVELS.indexOf(z);
                      return idx < TABLE_ZOOM_LEVELS.length - 1
                        ? TABLE_ZOOM_LEVELS[idx + 1]
                        : z;
                    })
                  }
                  title="Phóng to kích thước bảng"
                  aria-label="Phóng to kích thước bảng"
                  className="h-7 w-7 flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-40 border-l border-slate-200 cursor-pointer"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setTableCollapsed((c) => !c)}
              className="h-7 px-2.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
            >
              {tableCollapsed ? (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  <span>Mở bảng</span>
                </>
              ) : (
                <>
                  <ChevronUp className="h-3.5 w-3.5" />
                  <span>Thu gọn bảng</span>
                </>
              )}
            </button>
          </div>
        </div>

        {tableCollapsed ? (
          <div className="px-4 py-3 text-xs text-slate-500 flex items-center justify-between">
            <span>
              Bảng thông tin đang được thu gọn ({filteredRows.length} dòng phù hợp).
            </span>
            <button
              type="button"
              onClick={() => setTableCollapsed(false)}
              className="text-sky-700 font-semibold hover:underline cursor-pointer"
            >
              Hiển thị bảng
            </button>
          </div>
        ) : loading ? (
          <div className="p-6 text-center text-xs text-slate-500">
            Đang tải danh sách đề xuất CTKM...
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="p-8 text-center space-y-2.5">
            <p className="text-xs sm:text-sm font-medium text-slate-700">
              {statusTab === 'pending'
                ? 'Không có đề xuất CTKM nào đang chờ duyệt trong bộ lọc hiện tại.'
                : statusTab === 'rejected'
                  ? 'Không có đề xuất CTKM nào bị từ chối trong bộ lọc hiện tại.'
                  : 'Chưa có đề xuất CTKM chính thức nào trong bộ lọc hiện tại.'}
            </p>
            {(statusTab === 'pending' || (statusTab === 'approved' && canApprove)) && (
              <button
                type="button"
                onClick={openCreateModal}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-sky-600 text-white text-xs font-semibold hover:bg-sky-700 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                Thêm đề xuất CTKM
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Desktop Compact Table */}
            <div className="hidden lg:block overflow-x-auto">
              <div className={`${TABLE_ZOOM_CLASS[tableZoom]} transition-all duration-150 origin-top-left`}>
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[10px] font-bold uppercase tracking-wide text-slate-600">
                      <th className="py-2 px-1.5 w-8 text-center">
                        {visibleSelectableRows.length > 0 && (
                          <input
                            type="checkbox"
                            checked={allVisibleSelected}
                            onChange={toggleSelectAll}
                            aria-label="Chọn tất cả dòng hiển thị"
                            className="rounded border-slate-300 text-sky-600 focus:ring-sky-600"
                          />
                        )}
                      </th>
                      <th className="py-2 px-1.5 whitespace-nowrap">NV</th>
                      <th className="py-2 px-1.5 whitespace-nowrap">Mã hàng</th>
                      <th className="py-2 px-1.5 whitespace-nowrap">Mã vạch</th>
                      <th className="py-2 px-1.5 min-w-[145px] max-w-[200px]">
                        Tên hàng
                      </th>
                      <th className="py-2 px-1.5 whitespace-nowrap">ĐVT</th>
                      <th className="py-2 px-1.5 text-right whitespace-nowrap">
                        SL
                      </th>
                      <th className="py-2 px-1.5 whitespace-nowrap">HSD</th>
                      <th className="py-2 px-1.5 text-right whitespace-nowrap">
                        TL cũ
                      </th>
                      <th className="py-2 px-1.5 text-right whitespace-nowrap">
                        TL mới
                      </th>
                      <th className="py-2 px-1.5 text-right whitespace-nowrap">
                        Giá bán
                      </th>
                      <th className="py-2 px-1.5 text-right whitespace-nowrap">
                        Giá KM
                      </th>
                      <th className="py-2 px-1.5 text-right whitespace-nowrap">
                        Tổng bán
                      </th>
                      <th className="py-2 px-1.5 text-right whitespace-nowrap">
                        Tổng KM
                      </th>
                      <th className="py-2 px-1.5 min-w-[140px] max-w-[210px]">
                        Lý do / Ghi chú
                      </th>
                      <th className="py-2 px-1.5 text-right whitespace-nowrap">
                        Thao tác
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-xs text-slate-800">
                    {pagedRows.map((item) => {
                      const canEditRow = canEditItem(item);
                      const canDeleteRow = canDeleteItem(item);
                      const selectableRow =
                        canDeleteRow || (canApprove && item.status === 'pending');
                      const rowDupMatches = duplicateMatchesById.get(item.id) || [];
                      const displayName = formatProposalProductName(
                        item.productName,
                        item.isParallelPromo
                      );
                      const shortStaff = extractShortStaffName(
                        item.staffShortName,
                        item.staffEmail
                      );

                      return (
                        <tr
                          key={item.id}
                          data-scroll-anchor-id={item.id}
                          className="hover:bg-slate-50/80 transition-colors"
                        >
                          <td className="py-1.5 px-1.5 text-center align-top">
                            {selectableRow && (
                              <input
                                type="checkbox"
                                checked={selectedIds.has(item.id)}
                                onChange={() => toggleSelectOne(item.id)}
                                aria-label={`Chọn mã ${item.productCode}`}
                                className="rounded border-slate-300 text-sky-600 focus:ring-sky-600 mt-0.5"
                              />
                            )}
                          </td>
                          <td className="py-1.5 px-1.5 font-semibold text-slate-900 whitespace-nowrap align-top">
                            {shortStaff}
                          </td>
                          <td className="py-1.5 px-1.5 font-mono text-[11px] font-semibold text-sky-700 whitespace-nowrap align-top">
                            <div className="flex flex-col items-start gap-0.5">
                              <span>{item.productCode}</span>
                              {rowDupMatches.length > 0 && (
                                <span
                                  title={`Trùng lặp (${rowDupMatches.length} đề xuất cùng Mã hàng, HSD, TL cũ, chế độ CTKM, ngày & NV)`}
                                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-[10px] font-sans font-bold text-amber-800"
                                >
                                  <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                                  <span>Trùng lặp</span>
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-1.5 px-1.5 font-mono text-[11px] text-slate-600 whitespace-nowrap align-top">
                            {item.barcode || '—'}
                          </td>
                          <td
                            className="py-1.5 px-1.5 font-medium text-slate-900 max-w-[200px] align-top"
                            title={displayName}
                          >
                            <span className="line-clamp-2 leading-snug">
                              {displayName}
                            </span>
                          </td>
                          <td className="py-1.5 px-1.5 text-slate-600 whitespace-nowrap align-top">
                            {item.unit}
                          </td>
                          <td className="py-1.5 px-1.5 text-right font-mono tabular-nums font-semibold align-top">
                            {item.quantity.toLocaleString('vi-VN')}
                          </td>
                          <td className="py-1.5 px-1.5 font-mono text-[11px] tabular-nums text-slate-700 whitespace-nowrap align-top">
                            {item.expDate ? formatViDate(item.expDate) : '—'}
                          </td>
                          <td className="py-1.5 px-1.5 text-right whitespace-nowrap align-top">
                            {item.isOldBuyOneGetOne ? (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-[11px] font-bold text-amber-800">
                                Mua 1 tặng 1
                              </span>
                            ) : (
                              <span className="font-mono tabular-nums text-slate-600">
                                {item.oldDiscountRate}%
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 px-1.5 text-right whitespace-nowrap align-top">
                            {item.isBuyOneGetOne ? (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-[11px] font-bold text-emerald-700">
                                Mua 1 tặng 1
                              </span>
                            ) : item.status === 'pending' &&
                              item.newDiscountRate === 0 ? (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-[11px] font-semibold text-amber-700">
                                Chờ duyệt
                              </span>
                            ) : (
                              <span className="font-mono tabular-nums font-semibold text-emerald-700">
                                {item.newDiscountRate}%
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 px-1.5 text-right font-mono tabular-nums whitespace-nowrap align-top">
                            {formatMoney(item.regularPrice)}
                          </td>
                          <td className="py-1.5 px-1.5 text-right font-mono tabular-nums font-semibold text-sky-700 whitespace-nowrap align-top">
                            {formatMoney(item.promoPrice)}
                          </td>
                          <td className="py-1.5 px-1.5 text-right font-mono tabular-nums whitespace-nowrap align-top">
                            {formatMoney(item.totalRegularPrice)}
                          </td>
                          <td className="py-1.5 px-1.5 text-right font-mono tabular-nums font-bold text-sky-800 whitespace-nowrap align-top">
                            {formatMoney(item.totalPromoPrice)}
                          </td>
                          <td className="py-1.5 px-1.5 text-[11px] text-slate-700 max-w-[210px] align-top">
                            <p
                              className="line-clamp-2 leading-snug"
                              title={item.reason}
                            >
                              {item.reason}
                            </p>
                            {item.status === 'rejected' && item.rejectionReason && (
                              <p
                                className="mt-0.5 text-[11px] font-semibold text-rose-700 line-clamp-2 leading-snug"
                                title={item.rejectionReason}
                              >
                                Không duyệt: {item.rejectionReason}
                              </p>
                            )}
                            {(item.sourceExpiryId || item.approvedBy) && (
                              <p className="mt-0.5 text-[10px] text-slate-500">
                                {[
                                  item.sourceExpiryId ? 'Từ Kiểm soát HSD' : '',
                                  item.status === 'approved' && item.approvedBy
                                    ? `Duyệt: ${item.approvedBy}`
                                    : item.status === 'rejected' && item.approvedBy
                                      ? `Từ chối: ${item.approvedBy}`
                                      : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </p>
                            )}
                          </td>
                          <td className="py-1.5 px-1.5 text-right whitespace-nowrap align-top">
                            {(canApprove && item.status === 'pending') || canEditRow || canDeleteRow ? (
                              <div className="inline-flex items-center gap-0.5">
                                {canApprove && item.status === 'pending' && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={reviewingId === item.id}
                                      onClick={() => openApproveModal(item)}
                                      title="Mở cửa sổ duyệt & thiết lập tỷ lệ mới"
                                      aria-label={`Duyệt mã ${item.productCode}`}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 text-[11px] font-semibold cursor-pointer"
                                    >
                                      <Check className="h-3 w-3" />
                                      <span>Duyệt</span>
                                    </button>
                                    <button
                                      type="button"
                                      disabled={reviewingId === item.id}
                                      onClick={() => openRejectModal(item)}
                                      title="Từ chối đề xuất (nhập ghi chú)"
                                      aria-label={`Từ chối mã ${item.productCode}`}
                                      className="p-1 rounded-md text-rose-600 hover:bg-rose-50 disabled:opacity-50 cursor-pointer"
                                    >
                                      <X className="h-3.5 w-3.5" />
                                    </button>
                                  </>
                                )}
                                {canEditRow && (
                                  <button
                                    type="button"
                                    onClick={() => openEditModal(item)}
                                    title="Chỉnh sửa đề xuất"
                                    aria-label={`Chỉnh sửa mã ${item.productCode}`}
                                    className="p-1 rounded-md text-slate-500 hover:text-sky-700 hover:bg-sky-50 cursor-pointer"
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                  </button>
                                )}
                                {canDeleteRow && (
                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteOne(item)}
                                    title="Xóa đề xuất"
                                    aria-label={`Xóa mã ${item.productCode}`}
                                    className="p-1 rounded-md text-slate-500 hover:text-red-600 hover:bg-red-50 cursor-pointer"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              </div>
                            ) : (
                              <span className="text-xs text-slate-400">Chỉ xem</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Mobile Compact Cards */}
            <div className="lg:hidden divide-y divide-slate-200">
              {pagedRows.map((item) => {
                const canEditRow = canEditItem(item);
                const canDeleteRow = canDeleteItem(item);
                const rowDupMatches = duplicateMatchesById.get(item.id) || [];
                const displayName = formatProposalProductName(
                  item.productName,
                  item.isParallelPromo
                );
                const shortStaff = extractShortStaffName(
                  item.staffShortName,
                  item.staffEmail
                );
                return (
                  <div
                    key={item.id}
                    data-scroll-anchor-id={item.id}
                    className="p-3 space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[11px] font-bold text-slate-900 bg-slate-100 px-1.5 py-0.5 rounded">
                            NV: {shortStaff}
                          </span>
                          <span className="font-mono text-xs font-semibold text-sky-700">
                            {item.productCode}
                          </span>
                          {rowDupMatches.length > 0 && (
                            <span
                              title={`Trùng lặp (${rowDupMatches.length} đề xuất cùng Mã hàng, HSD, TL cũ, chế độ CTKM, ngày & NV)`}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-[10px] font-bold text-amber-800"
                            >
                              <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                              <span>Trùng lặp</span>
                            </span>
                          )}
                          {item.barcode && (
                            <span className="font-mono text-[11px] text-slate-500">
                              {item.barcode}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-xs font-semibold text-slate-900 leading-snug">
                          {displayName}
                        </p>
                      </div>
                      {((canApprove && item.status === 'pending') || canEditRow || canDeleteRow) && (
                        <div className="flex items-center gap-1 shrink-0">
                          {canApprove && item.status === 'pending' && (
                            <>
                              <button
                                type="button"
                                disabled={reviewingId === item.id}
                                onClick={() => openApproveModal(item)}
                                aria-label={`Duyệt ${item.productCode}`}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-600 text-white text-xs font-semibold"
                              >
                                <Check className="h-3.5 w-3.5" />
                                <span>Duyệt</span>
                              </button>
                              <button
                                type="button"
                                disabled={reviewingId === item.id}
                                onClick={() => openRejectModal(item)}
                                aria-label={`Từ chối ${item.productCode}`}
                                className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50"
                              >
                                <X className="h-4 w-4" />
                              </button>
                            </>
                          )}
                          {canEditRow && (
                            <button
                              type="button"
                              onClick={() => openEditModal(item)}
                              aria-label={`Sửa ${item.productCode}`}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-sky-700 hover:bg-sky-50"
                            >
                              <Pencil className="h-4 w-4" />
                            </button>
                          )}
                          {canDeleteRow && (
                            <button
                              type="button"
                              onClick={() => void handleDeleteOne(item)}
                              aria-label={`Xóa ${item.productCode}`}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-red-600 hover:bg-red-50"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-3 gap-1.5 text-[11px] bg-slate-50 border border-slate-200 rounded-lg p-2">
                      <div>
                        <span className="text-slate-500">SL: </span>
                        <span className="font-semibold tabular-nums">
                          {item.quantity} {item.unit}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">HSD: </span>
                        <span className="font-mono tabular-nums">
                          {item.expDate ? formatViDate(item.expDate) : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">TL: </span>
                        <span className="font-mono tabular-nums">
                          {formatProposalDiscountLabel(
                            item.oldDiscountRate,
                            item.isOldBuyOneGetOne
                          )}
                          →
                          <strong
                            className={
                              item.status === 'pending' &&
                              !item.isBuyOneGetOne &&
                              item.newDiscountRate === 0
                                ? 'text-amber-700'
                                : 'text-emerald-700'
                            }
                          >
                            {item.status === 'pending' &&
                            !item.isBuyOneGetOne &&
                            item.newDiscountRate === 0
                              ? 'Chờ duyệt'
                              : formatProposalDiscountLabel(
                                  item.newDiscountRate,
                                  item.isBuyOneGetOne
                                )}
                          </strong>
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">Bán: </span>
                        <span className="font-mono tabular-nums">
                          {formatMoney(item.regularPrice)}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">KM: </span>
                        <span className="font-mono tabular-nums font-semibold text-sky-700">
                          {formatMoney(item.promoPrice)}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">Tổng: </span>
                        <span className="font-mono tabular-nums font-bold text-sky-800">
                          {formatMoney(item.totalPromoPrice)}
                        </span>
                      </div>
                    </div>

                    <p className="text-xs text-slate-600">
                      <span className="font-semibold text-slate-700">
                        Lý do:{' '}
                      </span>
                      {item.reason}
                    </p>
                    {item.status === 'rejected' && item.rejectionReason && (
                      <p className="text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                        Ghi chú không duyệt: {item.rejectionReason}
                      </p>
                    )}
                    {(item.sourceExpiryId || item.approvedBy) && (
                      <p className="text-[11px] text-slate-500">
                        {[
                          item.sourceExpiryId ? 'Từ Kiểm soát HSD' : '',
                          item.status === 'approved' && item.approvedBy
                            ? `Duyệt: ${item.approvedBy}`
                            : item.status === 'rejected' && item.approvedBy
                              ? `Từ chối: ${item.approvedBy}`
                              : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Pagination */}
            <div className="px-4 py-3 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
              <div className="flex items-center gap-2">
                <span>Hiển thị</span>
                <select
                  value={pageSize}
                  onChange={(e) =>
                    setPageSize(Number(e.target.value) as 20 | 50 | 100)
                  }
                  className="border border-slate-300 rounded-md px-2 py-1 bg-white text-slate-700"
                >
                  <option value={20}>20</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
                <span>
                  / tổng {filteredRows.length} đề xuất (Trang {safePage}/
                  {totalPages})
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                >
                  Trước
                </button>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                >
                  Sau
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Add / Edit Modal Dialog */}
      {isModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="promo-proposal-modal-title"
          onClick={closeModal}
        >
          <div
            className="w-full max-w-3xl bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[92vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50/70">
              <div>
                <h2
                  id="promo-proposal-modal-title"
                  className="text-base font-bold text-slate-900"
                >
                  {approvingItem
                    ? 'Duyệt đề xuất CTKM'
                    : editingItem
                      ? 'Chỉnh sửa đề xuất CTKM'
                      : 'Thêm đề xuất CTKM mới'}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {approvingItem
                    ? 'Kiểm tra tỷ lệ cũ, thiết lập tỷ lệ mới (hoặc CTKM Mua 1 tặng 1) trước khi duyệt vào bảng chính thức.'
                    : 'Nhập Mã hàng để tự động truy xuất Mã vạch, Tên hàng, ĐVT và Giá bán từ kho dữ liệu.'}
                </p>
              </div>
              <button
                type="button"
                onClick={closeModal}
                aria-label="Đóng cửa sổ"
                className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X className="h-4.5 w-4.5" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSave(e)}
              className="p-5 overflow-y-auto space-y-4"
            >
              {/* Row 1: NV + Ngày đề xuất */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    NV phụ trách (tên rút gọn) *
                  </label>
                  <select
                    value={form.staffShortName}
                    onChange={(e) => {
                      const picked = authorizedStaffList.find(
                        (s) => s.shortName === e.target.value
                      );
                      setForm((prev) => ({
                        ...prev,
                        staffShortName: picked?.shortName || e.target.value,
                        staffEmail: picked?.email || prev.staffEmail,
                        staffUid: picked?.uid || prev.staffUid,
                      }));
                    }}
                    className="w-full min-h-[42px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    {authorizedStaffList.map((opt) => (
                      <option key={opt.shortAccented} value={opt.shortName}>
                        {opt.shortName}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Ngày đề xuất *
                  </label>
                  <input
                    type="date"
                    required
                    value={form.proposalDate}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        proposalDate: e.target.value,
                      }))
                    }
                    className="w-full min-h-[42px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600 tabular-nums"
                  />
                </div>
              </div>

              {/* Row 2: Mã hàng (with Catalog Lookup) + Mã vạch + ĐVT */}
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3.5">
                <div className="sm:col-span-5 relative" ref={skuBoxRef}>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Mã hàng *{' '}
                    {lookupStatus === 'found' && (
                      <span className="text-[11px] font-medium text-emerald-600">
                        · Đã khớp kho
                      </span>
                    )}
                    {lookupStatus === 'not_found' && (
                      <span className="text-[11px] font-medium text-amber-600">
                        · Chưa có trong kho (nhập tay)
                      </span>
                    )}
                  </label>
                  <input
                    type="text"
                    required
                    value={form.productCode}
                    onFocus={() => {
                      if (matchingCatalogSuggestions.length > 0) {
                        setSkuSuggestionsOpen(true);
                      }
                    }}
                    onChange={(e) => handleProductCodeChange(e.target.value)}
                    placeholder="Nhập đúng mã hàng hoặc quét barcode..."
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                  {skuSuggestionsOpen && matchingCatalogSuggestions.length > 0 && (
                    <div className="absolute z-30 mt-1 w-full max-h-44 overflow-y-auto bg-white border border-sky-200 rounded-lg shadow-lg py-1">
                      {matchingCatalogSuggestions.map((cat) => (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => applyCatalogItemToForm(cat, false)}
                          className="w-full text-left px-3 py-2 text-xs hover:bg-sky-50 border-b last:border-b-0 border-slate-100 cursor-pointer"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-bold text-sky-700">
                              {cat.productCode}
                            </span>
                            <span className="font-mono text-slate-600 tabular-nums">
                              {formatMoney(cat.price)}
                            </span>
                          </div>
                          <p className="text-slate-700 truncate mt-0.5">
                            {cat.name}
                          </p>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="sm:col-span-4">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Mã vạch
                  </label>
                  <input
                    type="text"
                    value={form.barcode}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, barcode: e.target.value }))
                    }
                    placeholder="Tự điền từ kho hoặc nhập"
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div className="sm:col-span-3">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    ĐVT *
                  </label>
                  <input
                    type="text"
                    required
                    value={form.unit}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, unit: e.target.value }))
                    }
                    placeholder="Hộp, Chai..."
                    className="w-full min-h-[42px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>
              </div>

              {/* Row 3: Tên hàng + Checkbox CTKM song song */}
              <div className="space-y-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tên hàng *
                  </label>
                  <input
                    type="text"
                    required
                    value={form.productName}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        productName: e.target.value,
                      }))
                    }
                    placeholder="Tên sản phẩm theo danh mục hàng"
                    className="w-full min-h-[42px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <label className="inline-flex items-center gap-2.5 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100/80 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={form.isParallelPromo}
                      onChange={(e) =>
                        setForm((prev) => ({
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

                {livePreviewProductName && (
                  <p className="text-xs text-slate-600">
                    Tên hiển thị trên bảng &amp; Excel:{' '}
                    <span className="font-semibold text-slate-900">
                      {livePreviewProductName}
                    </span>
                  </p>
                )}
              </div>

              {/* Duplicate Alert Banner (same productCode + expDate across Đề xuất CTKM / Kiểm soát HSD / CTKM) */}
              {duplicateMatches.length > 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2 text-xs text-amber-900">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1">
                      <p className="font-bold">
                        Cảnh báo trùng lặp: Mã {form.productCode.trim()}
                        {form.expDate
                          ? ` (HSD ${formatViDate(form.expDate)})`
                          : ''}{' '}
                        · TL cũ{' '}
                        {formatProposalDiscountLabel(
                          form.oldDiscountRate,
                          form.isOldBuyOneGetOne
                        )}{' '}
                        · {form.isParallelPromo ? 'Song song (B)' : 'Thường'} ·
                        Ngày {formatViDate(form.proposalDate)} · NV{' '}
                        {form.staffShortName} đã có {duplicateMatches.length} đề
                        xuất trùng!
                      </p>
                      <ul className="space-y-0.5 text-[11px] text-amber-800">
                        {duplicateMatches.slice(0, 3).map((dup) => (
                          <li key={dup.id}>
                            · {formatViDate(dup.proposalDate)} · NV:{' '}
                            <strong>{dup.staffShortName}</strong> ·{' '}
                            {dup.sourceExpiryId
                              ? 'Từ Kiểm soát HSD'
                              : 'Đề xuất CTKM'}{' '}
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
                  {isCreateMode && (
                    <label className="inline-flex items-center gap-2 pt-1 cursor-pointer select-none font-semibold text-amber-950">
                      <input
                        type="checkbox"
                        checked={confirmDuplicate}
                        onChange={(e) => setConfirmDuplicate(e.target.checked)}
                        className="h-4 w-4 rounded border-amber-400 text-amber-600 focus:ring-amber-600"
                      />
                      <span>
                        Xác nhận vẫn gửi đề xuất trùng mã hàng &amp; hạn sử dụng này
                      </span>
                    </label>
                  )}
                </div>
              )}

              {/* Row 4: Số lượng, HSD, Tỷ lệ cũ, (Tỷ lệ mới when approving/editing), Giá bán */}
              <div
                className={`grid grid-cols-2 ${
                  showNewRateControls ? 'sm:grid-cols-5' : 'sm:grid-cols-4'
                } gap-3`}
              >
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Số lượng *
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={999999}
                    required
                    value={form.quantity}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        quantity: Math.max(1, Number(e.target.value) || 1),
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
                    value={form.expDate}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, expDate: e.target.value }))
                    }
                    className="w-full min-h-[42px] px-2.5 py-2 text-xs font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    {form.isOldBuyOneGetOne ? 'Tỷ lệ cũ' : 'Tỷ lệ cũ (%)'}
                  </label>
                  {form.isOldBuyOneGetOne ? (
                    <div className="w-full min-h-[42px] px-2.5 py-2 text-xs font-bold text-amber-800 bg-amber-50 border border-amber-300 rounded-lg flex items-center justify-between gap-1">
                      <span>Mua 1 tặng 1</span>
                      <button
                        type="button"
                        onClick={() =>
                          setForm((prev) => ({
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
                        value={form.oldDiscountRate}
                        onChange={(e) =>
                          setForm((prev) => ({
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
                          setForm((prev) => ({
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

                {showNewRateControls && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      {form.isBuyOneGetOne ? 'Tỷ lệ mới *' : 'Tỷ lệ mới (%) *'}
                    </label>
                    {form.isBuyOneGetOne ? (
                      <div className="w-full min-h-[42px] px-2.5 py-2 text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-300 rounded-lg flex items-center justify-between gap-1">
                        <span>Mua 1 tặng 1</span>
                        <button
                          type="button"
                          onClick={() =>
                            setForm((prev) => ({
                              ...prev,
                              isBuyOneGetOne: false,
                              newDiscountRate: 10,
                            }))
                          }
                          title="Đổi sang nhập %"
                          aria-label="Tắt Mua 1 tặng 1 tỷ lệ mới"
                          className="text-emerald-700 hover:text-emerald-950 p-0.5 rounded cursor-pointer"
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
                          required
                          value={form.newDiscountRate}
                          onChange={(e) =>
                            setForm((prev) => ({
                              ...prev,
                              newDiscountRate: Math.max(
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
                            setForm((prev) => ({
                              ...prev,
                              isBuyOneGetOne: true,
                              newDiscountRate: 0,
                            }))
                          }
                          className="w-full inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 text-[11px] font-semibold cursor-pointer"
                        >
                          <Tag className="h-3 w-3 shrink-0" />
                          <span>CTKM Mua 1 tặng 1</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className={showNewRateControls ? 'col-span-2 sm:col-span-1' : ''}>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Giá bán (VNĐ) *
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    required
                    value={form.regularPrice}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        regularPrice: Math.max(0, Number(e.target.value) || 0),
                      }))
                    }
                    className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>
              </div>

              {/* Auto-calculated live readout */}
              {showNewRateControls ? (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-sky-50/70 border border-sky-200 rounded-xl p-3">
                  <div>
                    <p className="text-[11px] font-medium text-slate-600">
                      {form.isBuyOneGetOne
                        ? 'Giá KM = Giá bán (Mua 1 tặng 1)'
                        : 'Giá KM = Giá bán - (Giá bán × Tỷ lệ mới)'}
                    </p>
                    <p className="mt-0.5 text-sm font-bold text-sky-700 font-mono tabular-nums">
                      {formatMoney(liveFormTotals.promoPrice)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] font-medium text-slate-600">
                      Tổng giá bán = Số lượng × Giá bán
                    </p>
                    <p className="mt-0.5 text-sm font-bold text-slate-900 font-mono tabular-nums">
                      {formatMoney(liveFormTotals.totalRegularPrice)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] font-medium text-slate-600">
                      Tổng giá KM = Số lượng × Giá KM
                    </p>
                    <p className="mt-0.5 text-sm font-bold text-sky-800 font-mono tabular-nums">
                      {formatMoney(liveFormTotals.totalPromoPrice)}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3">
                  <div>
                    <p className="text-[11px] font-medium text-slate-600">
                      Đơn giá bán
                    </p>
                    <p className="mt-0.5 text-sm font-bold text-slate-900 font-mono tabular-nums">
                      {formatMoney(form.regularPrice)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] font-medium text-slate-600">
                      Tổng giá bán = Số lượng × Giá bán
                    </p>
                    <p className="mt-0.5 text-sm font-bold text-slate-900 font-mono tabular-nums">
                      {formatMoney(liveFormTotals.totalRegularPrice)}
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
              )}

              {/* Lý do chạy CTKM */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Lý do chạy CTKM *
                </label>
                <textarea
                  required
                  rows={2}
                  maxLength={500}
                  value={form.reason}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, reason: e.target.value }))
                  }
                  placeholder="Ví dụ: Hàng cận date cần đẩy bán nhanh, kích cầu tồn kho cao..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>

              {isEditMode && canApprove && (
                <label className="inline-flex items-center gap-2.5 px-3 py-2 rounded-lg border border-emerald-200 bg-emerald-50/70 hover:bg-emerald-50 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={form.approveImmediately}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        approveImmediately: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 rounded border-emerald-300 text-emerald-600 focus:ring-emerald-600"
                  />
                  <span className="text-xs font-semibold text-emerald-900">
                    Duyệt &amp; đưa vào Bảng đề xuất CTKM chính thức ngay khi lưu
                  </span>
                </label>
              )}

              <div className="pt-2 border-t border-slate-200 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={saving}
                  className="px-4 py-2 text-sm font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={
                    saving ||
                    (isCreateMode &&
                      duplicateMatches.length > 0 &&
                      !confirmDuplicate)
                  }
                  className={`px-5 py-2 text-sm font-semibold text-white rounded-lg disabled:opacity-50 cursor-pointer ${
                    approvingItem
                      ? 'bg-emerald-600 hover:bg-emerald-700'
                      : 'bg-sky-600 hover:bg-sky-700'
                  }`}
                >
                  {saving
                    ? 'Đang lưu...'
                    : approvingItem
                      ? 'Xác nhận duyệt chính thức'
                      : editingItem
                        ? 'Lưu thay đổi'
                        : 'Gửi đề xuất chờ duyệt'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Mandatory Rejection Reason Modal */}
      {rejectingItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="promo-reject-modal-title"
          onClick={closeRejectModal}
        >
          <div
            className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-rose-50/70">
              <div className="min-w-0">
                <h3
                  id="promo-reject-modal-title"
                  className="text-base font-bold text-slate-900"
                >
                  Từ chối đề xuất CTKM
                </h3>
                <p className="text-xs text-slate-600 truncate mt-0.5">
                  {rejectingItem.productCode} ·{' '}
                  {formatProposalProductName(
                    rejectingItem.productName,
                    rejectingItem.isParallelPromo
                  )}
                </p>
              </div>
              <button
                type="button"
                onClick={closeRejectModal}
                disabled={rejectSaving}
                aria-label="Đóng cửa sổ từ chối"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSubmitReject(e)}
              className="p-5 space-y-4"
            >
              <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-700 flex flex-wrap items-center justify-between gap-2">
                <span>
                  NV: <strong>{extractShortStaffName(rejectingItem.staffShortName, rejectingItem.staffEmail)}</strong>
                </span>
                <span className="font-mono tabular-nums">
                  TL cũ:{' '}
                  <strong>
                    {formatProposalDiscountLabel(
                      rejectingItem.oldDiscountRate,
                      rejectingItem.isOldBuyOneGetOne
                    )}
                  </strong>
                  {rejectingItem.isBuyOneGetOne || rejectingItem.newDiscountRate > 0 ? (
                    <>
                      {' '}· TL mới:{' '}
                      <strong className="text-emerald-700">
                        {formatProposalDiscountLabel(
                          rejectingItem.newDiscountRate,
                          rejectingItem.isBuyOneGetOne
                        )}
                      </strong>
                    </>
                  ) : null}
                </span>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Ghi chú lý do không duyệt *
                </label>
                <textarea
                  required
                  autoFocus
                  rows={3}
                  maxLength={500}
                  value={rejectionNote}
                  onChange={(e) => setRejectionNote(e.target.value)}
                  placeholder="Nhập rõ lý do không duyệt đề xuất CTKM (ví dụ: Chưa đủ điều kiện cận date, tỷ lệ KM chưa phù hợp...)..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-600"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Bắt buộc nhập ghi chú để nhân sự nắm lý do khi bị từ chối.
                </p>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={rejectSaving}
                  onClick={closeRejectModal}
                  className="px-4 py-2 text-sm font-semibold text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={rejectSaving || !rejectionNote.trim()}
                  className="px-4 py-2 text-sm font-semibold text-white bg-rose-600 rounded-lg hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                >
                  {rejectSaving ? 'Đang lưu...' : 'Xác nhận không duyệt'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Batch Delete Confirmation Modal */}
      {confirmBatchDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => !deletingBatch && setConfirmBatchDelete(false)}
        >
          <div
            className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-5 shadow-xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-bold text-slate-900">
              Xóa các đề xuất đã chọn?
            </h3>
            <p className="text-sm text-slate-600">
              Bạn chuẩn bị xóa{' '}
              <strong className="text-slate-900">{selectedIds.size}</strong>{' '}
              đề xuất CTKM. Hành động này không thể hoàn tác.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deletingBatch}
                onClick={() => setConfirmBatchDelete(false)}
                className="px-4 py-2 text-sm font-semibold text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={deletingBatch}
                onClick={() => void handleDeleteSelected()}
                className="px-4 py-2 text-sm font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50 cursor-pointer"
              >
                {deletingBatch ? 'Đang xóa...' : 'Xác nhận xóa'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
