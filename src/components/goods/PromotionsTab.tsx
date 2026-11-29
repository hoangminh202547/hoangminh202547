import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CheckCircle2,
  Download,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useDebouncedValue } from '../../lib/cache';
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
import { exportTableToPdf, exportTableToPng, type ExportOrientation } from '../../lib/media';
import { extractShortStaffName } from '../../lib/permissions';
import { formatViDate, formatYmd } from '../../lib/scheduleMeta';
import {
  batchSyncActivePromotions,
  deleteAllPromotions,
  deletePromotionsBatch,
  fetchAllCatalogForCache,
  fetchAllPromotionsForExport,
  fetchAllPromotionsForSync,
  fetchAuthorizedStaffOptions,
  fetchPromotionsPage,
  upsertPromotionItem,
  useScopedRealtime,
  type AuthorizedStaffOption,
} from '../../lib/supabaseOps';
import type {
  AuthenticatedUser,
  AuthorizedEmail,
  ProductCatalogItem,
  PromotionItem,
} from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';
import { ExportToolbar } from '../ExportToolbar';
import { PaginationBar } from '../PaginationBar';

interface PromotionsTabProps {
  client: SupabaseClient | null;
  user: AuthenticatedUser;
  authorizedMembers?: AuthorizedEmail[];
  canEdit: boolean;
  canDelete: boolean;
  canExport: boolean;
  autoResetIdle: boolean;
  defaultPageSize: 20 | 50 | 100;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onLogActivity: (
    action: 'create' | 'update' | 'delete' | 'export',
    targetId: string,
    summary: string
  ) => void;
}

interface PromoSyncUpdateItem {
  id: string;
  productCode: string;
  productName: string;
  expDate: string;
  oldDiscountRate: number;
  discountRate: number;
  quantity: number;
  ptCode: string;
  regularPrice: number;
}

interface PromoSyncPreview {
  fileName: string;
  totalRows: number;
  toInsert: Array<Omit<PromotionItem, 'id' | 'promoPrice' | 'createdAt' | 'updatedAt'>>;
  toUpdate: PromoSyncUpdateItem[];
  skippedCount: number;
}

export function PromotionsTab({
  client,
  user,
  authorizedMembers = [],
  canEdit,
  canDelete,
  canExport,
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

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 380);
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'active' | 'scheduled' | 'ended'>('ALL');
  const [bBadgeFilter, setBBadgeFilter] = useState<'ALL' | 'YES' | 'NO'>('ALL');

  const [exportOrientation, setExportOrientation] = useState<ExportOrientation>('landscape');
  const [exporting, setExporting] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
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

  // Idle auto-reset filters ONLY when user is NOT actively typing/interacting
  const lastInteractionRef = useRef<number>(Date.now());
  const markInteraction = () => {
    lastInteractionRef.current = Date.now();
  };

  useEffect(() => {
    if (!autoResetIdle) return;
    const hasFilter =
      search.trim() !== '' || statusFilter !== 'ALL' || bBadgeFilter !== 'ALL';
    if (!hasFilter) return;

    const timer = window.setInterval(() => {
      if (Date.now() - lastInteractionRef.current > 60_000) {
        setSearch('');
        setStatusFilter('ALL');
        setBBadgeFilter('ALL');
        setPage(1);
      }
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [autoResetIdle, search, statusFilter, bBadgeFilter]);

  useEffect(() => {
    if (!client) return;
    void Promise.all([
      fetchAllCatalogForCache(client),
      fetchAuthorizedStaffOptions(client, authorizedMembers),
    ]).then(([cats, staff]) => {
      setCatalogCache(cats);
      setStaffOptions(staff);
    });
  }, [client, authorizedMembers]);

  const catalogMaps = useMemo(() => {
    const byCode = new Map<string, ProductCatalogItem>();
    const byBarcode = new Map<string, ProductCatalogItem>();
    for (const c of catalogCache) {
      if (c.productCode) byCode.set(c.productCode.trim().toLowerCase(), c);
      if (c.barcode) byBarcode.set(c.barcode.trim(), c);
    }
    return { byCode, byBarcode };
  }, [catalogCache]);

  const staffNameOptions = useMemo(() => {
    const uniq = new Set<string>();
    if (defaultShortPt) uniq.add(defaultShortPt);
    for (const s of staffOptions) {
      if (s.shortName) uniq.add(s.shortName);
    }
    return Array.from(uniq).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [staffOptions, defaultShortPt]);

  const loadRows = useCallback(async () => {
    if (!client) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const res = await fetchPromotionsPage(client, {
      page,
      pageSize,
      search: debouncedSearch,
      statusFilter,
      onlyBBadge: bBadgeFilter,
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
  }, [client, page, pageSize, debouncedSearch, statusFilter, bBadgeFilter, onNotify]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  useScopedRealtime(client, Boolean(client), ['promotions'], () => {
    void loadRows();
  });

  const resetForm = () => {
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
  };

  const handleCodeLookup = (codeVal: string) => {
    setForm((p) => ({ ...p, productCode: codeVal }));
    const cat =
      catalogMaps.byCode.get(codeVal.trim().toLowerCase()) ||
      catalogMaps.byBarcode.get(codeVal.trim());
    if (cat) {
      setForm((p) => ({
        ...p,
        productCode: cat.productCode,
        barcode: cat.barcode,
        rawName: cat.name,
        unit: cat.unit || p.unit,
        regularPrice: cat.price > 0 ? cat.price : p.regularPrice,
      }));
    }
  };

  const startEditItem = (item: PromotionItem) => {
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
    setFormOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client) return;
    if (!form.productCode.trim() || !form.rawName.trim()) {
      onNotify('error', 'Nhập Mã hàng và Tên hàng.');
      return;
    }
    const parsed = parseTrailingBadgeB(form.rawName);
    const shortPt = extractShortStaffName(form.ptCode) || defaultShortPt;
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
      `${editingId ? 'Sửa' : 'Thêm'} KM ${form.productCode} (-${form.discountRate}%)`
    );
    setFormOpen(false);
    resetForm();
    void loadRows();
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
      const nameCol = resolve([/^ten hang/, /ten sp|product.?name/], -1);
      const badgeCol = resolve([/bieu tuong|badge/], -1);
      const unitCol = resolve([/^dvt$/, /don vi|^unit$/], -1);
      const expCol = resolve([/^hsd$/, /han su dung|exp/], 2);
      const qtyCol = resolve([/^so luong$/, /^sl$/, /quantity|qty/], 3);
      const rateCol = resolve([/ty le km|khuyen mai|% km|discount/], 4);
      const priceCol = resolve([/gia ban|gia goc|regular.?price/], -1);
      const ptCol = resolve([/nguoi pt|phu trach|pt/], 5);

      const syncRes = await fetchAllPromotionsForSync(client);
      if (syncRes.error) {
        onNotify('error', syncRes.error);
        return;
      }

      const existingByCode = new Map<string, PromotionItem[]>();
      for (const p of syncRes.rows) {
        const key = p.productCode.trim().toLowerCase();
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

        const cat =
          catalogMaps.byCode.get(rawCode.toLowerCase()) ||
          catalogMaps.byBarcode.get(rawCode);
        const code = cat?.productCode || rawCode;

        const excelBarcode = barcodeCol >= 0 ? normalizeCellString(r[barcodeCol]) : '';
        const excelRawName = nameCol >= 0 ? normalizeCellString(r[nameCol]) : '';
        const excelBadge = badgeCol >= 0 ? normalizeCellString(r[badgeCol]) : '';
        const excelUnit = unitCol >= 0 ? normalizeCellString(r[unitCol]) : '';
        const expDate = normalizeExcelDate(r[expCol]);
        const quantity = Math.max(0, Math.round(normalizeCellNumber(r[qtyCol], 1)));
        const discountRate = Math.max(
          0,
          Math.min(100, normalizeCellNumber(r[rateCol], 0))
        );
        const excelPrice = priceCol >= 0 ? normalizeCellNumber(r[priceCol], 0) : 0;
        const rawPt = ptCol >= 0 ? normalizeCellString(r[ptCol]) : '';
        const ptCode = extractShortStaffName(rawPt) || defaultShortPt;

        const combinedRawName = excelRawName || cat?.name || code;
        const parsed = parseTrailingBadgeB(combinedRawName);
        const hasBBadge =
          parsed.hasBBadge || excelBadge.trim().toUpperCase() === 'B';
        const barcode = excelBarcode || cat?.barcode || '';
        const unit = excelUnit || cat?.unit || 'Hộp';
        const regularPrice = excelPrice > 0 ? excelPrice : cat?.price || 0;

        const sameCodeRows = existingByCode.get(code.toLowerCase()) || [];
        if (sameCodeRows.length === 0) {
          // New product code not yet in Promotions -> add as Đang áp dụng
          const insKey = `${code.toLowerCase()}|${expDate}|${discountRate}`;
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
          const insKey = `${code.toLowerCase()}|${expDate}|${discountRate}`;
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
            toUpdate.push({
              id: sameExpRow.id,
              productCode: sameExpRow.productCode,
              productName: sameExpRow.productName || parsed.cleanName,
              expDate,
              oldDiscountRate: sameExpRow.discountRate,
              discountRate,
              quantity,
              ptCode,
              regularPrice: regularPrice || sameExpRow.regularPrice,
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
  };

  const previewPromoPrice = Math.round(
    form.regularPrice * (1 - Math.max(0, Math.min(100, form.discountRate)) / 100)
  );

  const exportColumns = [
    { header: 'STT', width: 38, align: 'center' as const },
    { header: 'Mã hàng', width: 82 },
    { header: 'Tên hàng', width: 195 },
    { header: 'ĐVT', width: 48 },
    { header: 'HSD', width: 78 },
    { header: 'SL', width: 42, align: 'right' as const },
    { header: 'KM %', width: 52, align: 'right' as const },
    { header: 'Giá bán', width: 82, align: 'right' as const },
    { header: 'Giá KM', width: 82, align: 'right' as const },
    { header: 'Người PT', width: 72 },
    { header: 'Trạng thái', width: 85 },
  ];

  const buildExportValues = (items: PromotionItem[]) =>
    items.map((r, idx) => [
      idx + 1,
      r.productCode,
      r.hasBBadge ? `${r.productName} [B]` : r.productName,
      r.unit,
      formatViDate(r.expDate),
      r.quantity,
      `${r.discountRate}%`,
      r.regularPrice.toLocaleString('vi-VN'),
      r.promoPrice.toLocaleString('vi-VN'),
      extractShortStaffName(r.ptCode) || '—',
      r.status === 'active'
        ? 'Đang áp dụng'
        : r.status === 'scheduled'
          ? 'Sắp diễn ra'
          : 'Đã kết thúc',
    ]);

  const handleFullExport = async (format: 'png' | 'pdf' | 'excel') => {
    if (!client) return;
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
      if (res.rows.length === 0) {
        onNotify('info', 'Không có dòng khuyến mãi nào khớp bộ lọc để xuất.');
        return;
      }

      const stamp = formatYmd(new Date());
      if (format === 'png') {
        const f = `KhuyenMai_${stamp}.png`;
        await exportTableToPng(
          'CHƯƠNG TRÌNH KHUYẾN MÃI',
          `Giá KM = Giá bán × (1 - %/100) · Tổng ${res.rows.length} dòng theo bộ lọc`,
          exportColumns,
          buildExportValues(res.rows),
          f,
          exportOrientation
        );
        onNotify('success', `Đã xuất ảnh ${f} (${res.rows.length} dòng)`);
        onLogActivity('export', f, `Xuất ảnh Khuyến mãi (${res.rows.length} dòng)`);
      } else if (format === 'pdf') {
        const f = `KhuyenMai_${stamp}.pdf`;
        await exportTableToPdf(
          'CHƯƠNG TRÌNH KHUYẾN MÃI',
          `Giá KM = Giá bán × (1 - %/100) · Tổng ${res.rows.length} dòng theo bộ lọc`,
          exportColumns,
          buildExportValues(res.rows),
          f,
          exportOrientation
        );
        onNotify('success', `Đã xuất PDF ${f} (${res.rows.length} dòng)`);
        onLogActivity('export', f, `Xuất PDF Khuyến mãi (${res.rows.length} dòng)`);
      } else {
        const f = await exportPromotionsToExcel(res.rows, exportOrientation);
        onNotify('success', `Đã xuất ${f} (${res.rows.length} dòng)`);
        onLogActivity('export', f, `Xuất Excel Khuyến mãi (${res.rows.length} dòng)`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Lỗi xuất dữ liệu khuyến mãi.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4" onMouseMove={markInteraction} onKeyDown={markInteraction}>
      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (formOpen && editingId) {
                      resetForm();
                    } else {
                      resetForm();
                      setFormOpen((v) => !v);
                    }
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

          {canExport && (
            <ExportToolbar
              orientation={exportOrientation}
              onChangeOrientation={setExportOrientation}
              onExportPng={() => void handleFullExport('png')}
              onExportPdf={() => void handleFullExport('pdf')}
              onExportExcel={() => void handleFullExport('excel')}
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
              placeholder="Tìm mã hàng, mã vạch, tên hàng, PT..."
              className="w-full min-h-[40px] pl-9 pr-3 py-1.5 text-sm border border-slate-300 rounded-lg"
            />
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
                <div className="hidden md:block max-h-60 overflow-y-auto bg-white border border-slate-200 rounded-lg">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                        <th className="py-2 px-3">Thao tác</th>
                        <th className="py-2 px-3">Mã hàng</th>
                        <th className="py-2 px-3">Tên hàng</th>
                        <th className="py-2 px-3">HSD</th>
                        <th className="py-2 px-3 text-right">Tỷ lệ KM</th>
                        <th className="py-2 px-3 text-right">SL</th>
                        <th className="py-2 px-3">Người PT</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {promoSyncPreview.toInsert.slice(0, 60).map((ins, i) => (
                        <tr key={`ins-${i}`}>
                          <td className="py-2 px-3 font-semibold text-emerald-700 whitespace-nowrap">
                            + Thêm mới (Đang áp dụng)
                          </td>
                          <td className="py-2 px-3 font-mono font-bold text-slate-900">
                            {ins.productCode}
                          </td>
                          <td className="py-2 px-3 text-slate-800">{ins.productName}</td>
                          <td className="py-2 px-3 font-mono tabular-nums">
                            {formatViDate(ins.expDate)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-emerald-700">
                            {ins.discountRate}%
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums">
                            {ins.quantity}
                          </td>
                          <td className="py-2 px-3">{ins.ptCode}</td>
                        </tr>
                      ))}
                      {promoSyncPreview.toUpdate.slice(0, 60).map((upd) => (
                        <tr key={`upd-${upd.id}`}>
                          <td className="py-2 px-3 font-semibold text-blue-700 whitespace-nowrap">
                            ~ Cập nhật % KM
                          </td>
                          <td className="py-2 px-3 font-mono font-bold text-slate-900">
                            {upd.productCode}
                          </td>
                          <td className="py-2 px-3 text-slate-800">{upd.productName}</td>
                          <td className="py-2 px-3 font-mono tabular-nums">
                            {formatViDate(upd.expDate)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono">
                            <span className="text-slate-400 line-through mr-1">
                              {upd.oldDiscountRate}%
                            </span>
                            <span className="font-bold text-blue-700">{upd.discountRate}%</span>
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums">
                            {upd.quantity}
                          </td>
                          <td className="py-2 px-3">{upd.ptCode}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="md:hidden space-y-2 max-h-60 overflow-y-auto">
                  {promoSyncPreview.toInsert.slice(0, 20).map((ins, i) => (
                    <div key={`m-ins-${i}`} className="bg-white border border-slate-200 rounded-lg p-3 text-xs space-y-1">
                      <div className="flex justify-between font-bold">
                        <span className="text-emerald-700">+ Thêm mới</span>
                        <span className="font-mono">{ins.productCode}</span>
                      </div>
                      <p className="text-slate-800 font-medium">{ins.productName}</p>
                      <p className="font-mono text-slate-600">
                        HSD: {formatViDate(ins.expDate)} · KM: {ins.discountRate}% · PT: {ins.ptCode}
                      </p>
                    </div>
                  ))}
                  {promoSyncPreview.toUpdate.slice(0, 20).map((upd) => (
                    <div key={`m-upd-${upd.id}`} className="bg-white border border-slate-200 rounded-lg p-3 text-xs space-y-1">
                      <div className="flex justify-between font-bold">
                        <span className="text-blue-700">~ Đổi tỷ lệ KM</span>
                        <span className="font-mono">{upd.productCode}</span>
                      </div>
                      <p className="text-slate-800 font-medium">{upd.productName}</p>
                      <p className="font-mono text-slate-600">
                        HSD: {formatViDate(upd.expDate)} · {upd.oldDiscountRate}% → {upd.discountRate}%
                      </p>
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

        {/* Structured "Thêm / Điều chỉnh khuyến mãi" Form */}
        {formOpen && canEdit && (
          <form
            onSubmit={handleSave}
            className="pt-4 border-t border-slate-200 bg-slate-50/70 -mx-4 px-4 pb-2 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">
                {editingId
                  ? `Điều chỉnh chương trình khuyến mãi (${form.productCode})`
                  : 'Thông tin sản phẩm khuyến mãi mới'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setFormOpen(false);
                  resetForm();
                }}
                className="text-xs font-medium text-slate-500 hover:text-slate-800"
              >
                Thu gọn
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Mã hàng (tự tra kho) *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Nhập mã hàng..."
                  value={form.productCode}
                  onChange={(e) => handleCodeLookup(e.target.value)}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Mã vạch</label>
                <input
                  type="text"
                  placeholder="Tự điền hoặc nhập"
                  value={form.barcode}
                  onChange={(e) => setForm((p) => ({ ...p, barcode: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div className="sm:col-span-2 lg:col-span-3">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Tên hàng * (đuôi (B) tự tách thành icon B)
                </label>
                <input
                  type="text"
                  required
                  placeholder="VD: Vitamin C 500mg (B)"
                  value={form.rawName}
                  onChange={(e) => setForm((p) => ({ ...p, rawName: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">ĐVT</label>
                <input
                  type="text"
                  placeholder="Hộp"
                  value={form.unit}
                  onChange={(e) => setForm((p) => ({ ...p, unit: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Hạn sử dụng (HSD)
                </label>
                <input
                  type="date"
                  value={form.expDate}
                  onChange={(e) => setForm((p) => ({ ...p, expDate: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Số lượng</label>
                <input
                  type="number"
                  min={0}
                  value={form.quantity}
                  onChange={(e) => setForm((p) => ({ ...p, quantity: Number(e.target.value) }))}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Tỷ lệ KM (%)
                </label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={form.discountRate}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, discountRate: Number(e.target.value) }))
                  }
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Giá bán gốc (đ)
                </label>
                <input
                  type="number"
                  min={0}
                  value={form.regularPrice}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, regularPrice: Number(e.target.value) }))
                  }
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Giá sau KM (tự tính)
                </label>
                <div className="min-h-[42px] px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-sm flex items-center justify-between">
                  <span className="text-emerald-800 text-xs">Còn:</span>
                  <strong className="font-mono text-emerald-900 tabular-nums">
                    {previewPromoPrice.toLocaleString('vi-VN')} đ
                  </strong>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Người PT</label>
                {staffNameOptions.length > 0 ? (
                  <select
                    value={form.ptCode}
                    onChange={(e) => setForm((p) => ({ ...p, ptCode: e.target.value }))}
                    className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">-- Chọn PT --</option>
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
                    className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                  />
                )}
              </div>

              <div className="sm:col-span-2 lg:col-span-3">
                <label className="block text-xs font-medium text-slate-700 mb-1">Trạng thái</label>
                <select
                  value={form.status}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, status: e.target.value as PromotionItem['status'] }))
                  }
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                >
                  <option value="active">Đang áp dụng</option>
                  {form.status === 'scheduled' && (
                    <option value="scheduled">Sắp diễn ra</option>
                  )}
                  <option value="ended">Đã kết thúc</option>
                </select>
              </div>

              <div className="sm:col-span-2 lg:col-span-3 flex items-end justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setFormOpen(false);
                    resetForm();
                  }}
                  className="min-h-[42px] px-4 rounded-lg border border-slate-300 bg-white text-sm text-slate-700 hover:bg-slate-50"
                >
                  Đóng
                </button>
                <button
                  type="submit"
                  className="min-h-[42px] px-5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 whitespace-nowrap"
                >
                  {editingId ? 'Lưu điều chỉnh' : 'Lưu khuyến mãi'}
                </button>
              </div>
            </div>
          </form>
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
                {canEdit && <th className="py-3 px-3 text-right">Sửa</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td
                    colSpan={11 + (canDelete ? 1 : 0) + (canEdit ? 1 : 0) + 1}
                    className="py-8 text-center text-slate-500"
                  >
                    Đang tải chương trình khuyến mãi...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={11 + (canDelete ? 1 : 0) + (canEdit ? 1 : 0) + 1}
                    className="py-10 text-center text-slate-500"
                  >
                    Chưa có sản phẩm khuyến mãi nào.
                  </td>
                </tr>
              ) : (
                rows.map((item, idx) => (
                  <tr key={item.id} className="hover:bg-slate-50/70">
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
                    <td className="py-3 px-3 font-mono text-xs text-right tabular-nums text-blue-700 font-bold">
                      {item.discountRate}%
                    </td>
                    <td className="py-3 px-3 font-mono text-xs text-right tabular-nums text-slate-500 line-through">
                      {item.regularPrice.toLocaleString('vi-VN')}
                    </td>
                    <td className="py-3 px-3 font-mono text-xs text-right tabular-nums font-bold text-emerald-700">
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
                    {canEdit && (
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => startEditItem(item)}
                          className="min-h-[34px] px-2.5 py-1 rounded-lg border border-blue-200 bg-blue-50 text-xs font-medium text-blue-700 hover:bg-blue-100 inline-flex items-center gap-1"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          <span>Sửa</span>
                        </button>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Portrait Vertical Cards */}
        <div className="md:hidden divide-y divide-slate-200">
          {loading ? (
            <div className="p-6 text-center text-sm text-slate-500">
              Đang tải chương trình khuyến mãi...
            </div>
          ) : rows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Chưa có sản phẩm khuyến mãi nào.
            </div>
          ) : (
            rows.map((item, idx) => (
              <div key={item.id} className="p-4 space-y-2.5 text-[15px]">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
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

                <p className="font-bold text-slate-900 leading-snug">
                  {item.productName}
                  {item.hasBBadge && (
                    <span className="ml-1.5 inline-flex items-center justify-center h-5 min-w-[20px] px-1 rounded bg-amber-100 border border-amber-300 text-[11px] font-bold text-amber-900 align-middle">
                      B
                    </span>
                  )}
                </p>

                <div className="rounded-lg bg-slate-50 p-3 grid grid-cols-2 gap-x-3 gap-y-1.5 text-sm">
                  <div>
                    <span className="text-xs text-slate-500 block">Giá KM / Giá gốc</span>
                    <div className="font-mono tabular-nums">
                      <span className="font-bold text-emerald-700">
                        {item.promoPrice.toLocaleString('vi-VN')}đ
                      </span>{' '}
                      <span className="text-xs text-slate-400 line-through">
                        {item.regularPrice.toLocaleString('vi-VN')}đ
                      </span>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-xs text-slate-500 block">Giảm / SL</span>
                    <span className="font-mono font-bold text-blue-700 tabular-nums">
                      -{item.discountRate}% · SL {item.quantity} {item.unit}
                    </span>
                  </div>
                  <div>
                    <span className="text-xs text-slate-500 block">HSD</span>
                    <span className="font-mono text-slate-800 tabular-nums">
                      {formatViDate(item.expDate)}
                    </span>
                  </div>
                  <div className="text-right">
                    <span className="text-xs text-slate-500 block">Người PT</span>
                    <span className="font-semibold text-slate-800">
                      {extractShortStaffName(item.ptCode) || '—'}
                    </span>
                  </div>
                </div>

                {canEdit && (
                  <div className="flex justify-end pt-1">
                    <button
                      type="button"
                      onClick={() => startEditItem(item)}
                      className="min-h-[38px] px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50 text-xs font-medium text-blue-700 inline-flex items-center gap-1"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      <span>Điều chỉnh</span>
                    </button>
                  </div>
                )}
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
          }
          setConfirmDeleteAll(false);
        }}
        onCancel={() => {
          if (!deletingAll) setConfirmDeleteAll(false);
        }}
      />
    </div>
  );
}

