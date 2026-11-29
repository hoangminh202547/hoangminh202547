import { useCallback, useEffect, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CheckSquare,
  Download,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { useDebouncedValue } from '../../lib/cache';
import {
  buildColumnIndexResolver,
  downloadCatalogTemplate,
  downloadPolicyTemplate,
  exportCatalogToExcel,
  exportPoliciesToExcel,
  normalizeCellNumber,
  normalizeCellString,
  readExcelSheetRows,
} from '../../lib/excel';
import {
  exportTableToPdf,
  exportTableToPng,
  type ExportOrientation,
} from '../../lib/media';
import { extractNoticeMonthsFromPolicy } from '../../lib/permissions';
import { formatYmd } from '../../lib/scheduleMeta';
import {
  batchDeleteCatalogWithCheck,
  batchUpsertCatalogItems,
  batchUpsertPolicyItems,
  deleteAllCatalogWithCheck,
  deleteAllSupplierPolicies,
  deletePoliciesBatch,
  fetchAllCatalogForCache,
  fetchAllCatalogForExport,
  fetchAllPoliciesForCache,
  fetchAllPoliciesForExport,
  fetchCatalogPage,
  fetchPoliciesPage,
  syncModulesFromWarehouseUpdates,
  upsertCatalogItem,
  upsertPolicyItem,
  useScopedRealtime,
} from '../../lib/supabaseOps';
import type {
  AuthenticatedUser,
  ProductCatalogItem,
  SupplierPolicyItem,
} from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';
import { ExportToolbar } from '../ExportToolbar';
import { PaginationBar } from '../PaginationBar';

interface DataWarehouseTabProps {
  client: SupabaseClient | null;
  user: AuthenticatedUser;
  canEdit: boolean;
  canExport: boolean;
  defaultPageSize: 20 | 50 | 100;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onLogActivity: (
    action: 'create' | 'update' | 'delete' | 'export',
    targetId: string,
    summary: string
  ) => void;
}

interface CatalogUpdateDiff {
  item: Omit<ProductCatalogItem, 'createdAt' | 'updatedAt'>;
  prevPrice: number;
  prevSupplier: string;
  priceChanged: boolean;
  supplierChanged: boolean;
  metaChanged: boolean;
}

interface CatalogImportPreview {
  fileName: string;
  toInsert: Array<Omit<ProductCatalogItem, 'id' | 'createdAt' | 'updatedAt'>>;
  toUpdate: CatalogUpdateDiff[];
  skippedCount: number;
  errors: string[];
}

interface PolicyUpdateDiff {
  item: Omit<SupplierPolicyItem, 'createdAt' | 'updatedAt'>;
  prevReturnPolicy: string;
}

interface PolicyImportPreview {
  fileName: string;
  toInsert: Array<Omit<SupplierPolicyItem, 'id' | 'createdAt' | 'updatedAt'>>;
  toUpdate: PolicyUpdateDiff[];
  skippedCount: number;
  errors: string[];
}

export function DataWarehouseTab({
  client,
  user,
  canEdit,
  canExport,
  defaultPageSize,
  onNotify,
  onLogActivity,
}: DataWarehouseTabProps) {
  const [subTab, setSubTab] = useState<'catalog' | 'policies'>('catalog');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<20 | 50 | 100>(defaultPageSize);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 380);
  const [loading, setLoading] = useState(true);
  const [exportOrientation, setExportOrientation] =
    useState<ExportOrientation>('landscape');
  const [exporting, setExporting] = useState(false);

  // Catalog state
  const [catalogRows, setCatalogRows] = useState<ProductCatalogItem[]>([]);
  const [catalogTotal, setCatalogTotal] = useState(0);
  const [selectedCatIds, setSelectedCatIds] = useState<Set<string>>(new Set());
  const [showCatForm, setShowCatForm] = useState(false);
  const [catForm, setCatForm] = useState({
    productCode: '',
    barcode: '',
    name: '',
    unit: 'Hộp',
    price: 0,
    supplierName: '',
  });
  const [catImportPreview, setCatImportPreview] = useState<CatalogImportPreview | null>(null);

  // Policy state (removed "Báo trước" column from UI; warnMonthsBefore auto-inferred from policy text)
  const [policyRows, setPolicyRows] = useState<SupplierPolicyItem[]>([]);
  const [policyTotal, setPolicyTotal] = useState(0);
  const [selectedPolIds, setSelectedPolIds] = useState<Set<string>>(new Set());
  const [showPolForm, setShowPolForm] = useState(false);
  const [polForm, setPolForm] = useState({
    category: 'TPCN',
    supplierName: '',
    supplierSystemName: '',
    productName: 'Tất cả',
    returnPolicy: '',
  });
  const [polImportPreview, setPolImportPreview] = useState<PolicyImportPreview | null>(null);

  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState<'catalog' | 'policies' | null>(
    null
  );
  const [deletingAll, setDeletingAll] = useState(false);
  const [importing, setImporting] = useState(false);

  const loadData = useCallback(async () => {
    if (!client) {
      setLoading(false);
      return;
    }
    setLoading(true);
    if (subTab === 'catalog') {
      const res = await fetchCatalogPage(client, {
        page,
        pageSize,
        search: debouncedSearch,
      });
      if (res.error) onNotify('error', res.error);
      else {
        setCatalogRows(res.rows);
        setCatalogTotal(res.total);
        if (res.clampedPage && res.clampedPage !== page) {
          setPage(res.clampedPage);
        }
      }
    } else {
      const res = await fetchPoliciesPage(client, {
        page,
        pageSize,
        search: debouncedSearch,
      });
      if (res.error) onNotify('error', res.error);
      else {
        setPolicyRows(res.rows);
        setPolicyTotal(res.total);
        if (res.clampedPage && res.clampedPage !== page) {
          setPage(res.clampedPage);
        }
      }
    }
    setLoading(false);
  }, [client, subTab, page, pageSize, debouncedSearch, onNotify]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useScopedRealtime(
    client,
    Boolean(client),
    ['product_catalog', 'supplier_policies'],
    () => {
      void loadData();
    }
  );

  // Create single catalog item with duplicate check
  const handleCreateCatalog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client) return;
    const code = catForm.productCode.trim();
    const barcode = catForm.barcode.trim();
    if (!code || !catForm.name.trim()) {
      onNotify('error', 'Nhập Mã hàng và Tên hàng.');
      return;
    }
    const existingAll = await fetchAllCatalogForCache(client);
    const dupCode = existingAll.find((i) => i.productCode.toLowerCase() === code.toLowerCase());
    if (dupCode) {
      onNotify('error', `Mã hàng "${code}" đã tồn tại trong kho dữ liệu.`);
      return;
    }
    if (barcode) {
      const dupBarcode = existingAll.find((i) => i.barcode && i.barcode === barcode);
      if (dupBarcode) {
        onNotify('error', `Mã vạch "${barcode}" đã gắn với mã hàng "${dupBarcode.productCode}".`);
        return;
      }
    }

    const res = await upsertCatalogItem(client, {
      ...catForm,
      updatedBy: user.email,
    });
    if (res.error) {
      onNotify('error', res.error);
    } else {
      const syncRes = await syncModulesFromWarehouseUpdates(client, {
        catalogItems: [catForm],
      });
      const syncedTotal = syncRes.expirySynced + syncRes.promotionsSynced;
      onNotify(
        'success',
        syncedTotal > 0
          ? `Đã lưu mã hàng ${code} và đồng bộ ${syncRes.expirySynced} HSD, ${syncRes.promotionsSynced} KM.`
          : `Đã thêm mã hàng ${code}`
      );
      onLogActivity('create', code, `Thêm danh mục hàng ${code} - ${catForm.name}`);
      setCatForm({
        productCode: '',
        barcode: '',
        name: '',
        unit: 'Hộp',
        price: 0,
        supplierName: '',
      });
      setShowCatForm(false);
      void loadData();
    }
  };

  // Create single policy
  const handleCreatePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client) return;
    if (!polForm.supplierSystemName.trim() || !polForm.returnPolicy.trim()) {
      onNotify('error', 'Nhập Tên NCC HT và Chính sách đổi trả SP.');
      return;
    }
    const inferredMonths = extractNoticeMonthsFromPolicy(polForm.returnPolicy);
    const res = await upsertPolicyItem(client, {
      ...polForm,
      warnMonthsBefore: inferredMonths,
      updatedBy: user.email,
    });
    if (res.error) {
      onNotify('error', res.error);
    } else {
      const syncRes = await syncModulesFromWarehouseUpdates(client, {
        policies: [
          {
            supplierSystemName: polForm.supplierSystemName,
            supplierName: polForm.supplierName,
            returnPolicy: polForm.returnPolicy,
            warnMonthsBefore: inferredMonths,
          },
        ],
      });
      const syncedTotal = syncRes.expirySynced + syncRes.returnsSynced;
      onNotify(
        'success',
        syncedTotal > 0
          ? `Đã lưu chính sách NCC ${polForm.supplierSystemName} và đồng bộ ${syncRes.expirySynced} HSD, ${syncRes.returnsSynced} Đổi trả.`
          : `Đã lưu chính sách NCC ${polForm.supplierSystemName}`
      );
      onLogActivity(
        'create',
        polForm.supplierSystemName,
        `Thêm chính sách đổi trả ${polForm.supplierSystemName}`
      );
      setPolForm({
        category: 'TPCN',
        supplierName: '',
        supplierSystemName: '',
        productName: 'Tất cả',
        returnPolicy: '',
      });
      setShowPolForm(false);
      void loadData();
    }
  };

  // Batch delete
  const handleConfirmBatchDelete = async () => {
    if (!client) return;
    if (subTab === 'catalog') {
      const targets = catalogRows.filter((r) => selectedCatIds.has(r.id));
      const res = await batchDeleteCatalogWithCheck(client, targets);
      if (res.error) {
        onNotify('error', res.error);
      } else {
        if (res.blockedCodes.length > 0) {
          onNotify(
            'info',
            `Đã xóa ${res.deleted} mặt hàng. Không thể xóa ${res.blockedCodes.join(', ')} vì đang được dùng ở HSD/Khuyến mãi.`
          );
        } else {
          onNotify('success', `Đã xóa ${res.deleted} mặt hàng.`);
        }
        onLogActivity('delete', 'batch', `Xóa ${res.deleted} mã hàng khỏi danh mục`);
        setSelectedCatIds(new Set());
        void loadData();
      }
    } else {
      const ids = Array.from(selectedPolIds);
      const res = await deletePoliciesBatch(client, ids);
      if (res.error) {
        onNotify('error', res.error);
      } else {
        onNotify('success', `Đã xóa ${ids.length} chính sách đổi trả.`);
        onLogActivity('delete', 'batch', `Xóa ${ids.length} chính sách NCC`);
        setSelectedPolIds(new Set());
        void loadData();
      }
    }
    setConfirmBatchDelete(false);
  };

  // Delete all items in active tab
  const handleConfirmDeleteAll = async () => {
    if (!client || !confirmDeleteAll) return;
    const target = confirmDeleteAll;
    setDeletingAll(true);
    try {
      if (target === 'catalog') {
        const res = await deleteAllCatalogWithCheck(client);
        if (res.error) {
          onNotify('error', res.error);
          if (res.deleted > 0) {
            setSelectedCatIds(new Set());
            setPage(1);
            void loadData();
          }
          return;
        }
        setSelectedCatIds(new Set());
        setCatImportPreview(null);
        setPage(1);
        if (res.blockedCodes.length > 0) {
          const sample = res.blockedCodes.slice(0, 6).join(', ');
          const extra =
            res.blockedCodes.length > 6
              ? ` và ${res.blockedCodes.length - 6} mã khác`
              : '';
          onNotify(
            'info',
            res.deleted > 0
              ? `Đã xóa ${res.deleted} mặt hàng. Giữ lại ${res.blockedCodes.length} mã (${sample}${extra}) đang liên kết với Hạn sử dụng hoặc Khuyến mãi.`
              : `Không thể xóa ${res.blockedCodes.length} mã (${sample}${extra}) vì đang được dùng ở Hạn sử dụng hoặc Khuyến mãi.`
          );
        } else {
          onNotify(
            'success',
            res.deleted > 0
              ? `Đã xóa toàn bộ ${res.deleted} mặt hàng khỏi danh mục.`
              : 'Danh mục hàng hiện đang trống.'
          );
        }
        if (res.deleted > 0) {
          const msg =
            res.blockedCodes.length > 0
              ? `Đã xóa ${res.deleted} mã hàng khỏi danh mục (giữ lại ${res.blockedCodes.length} mã đang liên kết HSD/KM).`
              : `Đã xóa toàn bộ ${res.deleted} mã hàng khỏi danh mục hiện tại.`;
          onLogActivity('delete', 'catalog_all', msg);
        }
        void loadData();
      } else {
        const res = await deleteAllSupplierPolicies(client);
        if (res.error) {
          onNotify('error', res.error);
          if (res.deleted > 0) {
            setSelectedPolIds(new Set());
            setPage(1);
            void loadData();
          }
          return;
        }
        setSelectedPolIds(new Set());
        setPolImportPreview(null);
        setPage(1);
        onNotify(
          'success',
          res.deleted > 0
            ? `Đã xóa toàn bộ ${res.deleted} chính sách đổi trả NCC.`
            : 'Danh sách chính sách đổi trả NCC hiện đang trống.'
        );
        if (res.deleted > 0) {
          const msg = `Đã xóa toàn bộ ${res.deleted} chính sách đổi trả NCC hiện tại.`;
          onLogActivity('delete', 'policies_all', msg);
        }
        void loadData();
      }
    } finally {
      setDeletingAll(false);
      setConfirmDeleteAll(null);
    }
  };

  // Excel smart filter parsing + diff preview
  const handleUploadExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !client) return;

    try {
      const sheetRows = await readExcelSheetRows(file);
      if (sheetRows.length <= 1) {
        onNotify('error', 'File Excel không có dòng dữ liệu.');
        return;
      }
      const dataRows = sheetRows.slice(1);
      const col = buildColumnIndexResolver(sheetRows[0]);

      if (subTab === 'catalog') {
        const idxCode = col([/ma hang|product.?code/i, /^ma$/i], 1);
        const idxBarcode = col([/ma vach|barcode/i], 2);
        const idxName = col([/ten hang|ten san pham|product.?name|ten sp/i], 3);
        const idxUnit = col([/dvt|don vi/i], 4);
        const idxPrice = col([/gia ban|gia|price/i], 5);
        const idxSupplier = col([/nha cung cap|ncc|supplier/i], 6);

        const existingAll = await fetchAllCatalogForCache(client);
        const existingMap = new Map<string, ProductCatalogItem>();
        existingAll.forEach((item) => existingMap.set(item.productCode.toLowerCase(), item));

        const toInsert: CatalogImportPreview['toInsert'] = [];
        const toUpdate: CatalogImportPreview['toUpdate'] = [];
        const errors: string[] = [];
        let skippedCount = 0;

        dataRows.forEach((row, idx) => {
          const code = normalizeCellString(row[idxCode]);
          const barcode = normalizeCellString(row[idxBarcode]);
          const rawName = normalizeCellString(row[idxName]);
          const unit = normalizeCellString(row[idxUnit]);
          const rawPriceStr = normalizeCellString(row[idxPrice]);
          const parsedPrice = normalizeCellNumber(row[idxPrice], 0);
          const supplierName = normalizeCellString(row[idxSupplier]);

          if (!code) {
            errors.push(`Dòng ${idx + 2}: Thiếu Mã hàng.`);
            return;
          }
          const existing = existingMap.get(code.toLowerCase());
          const name = rawName || existing?.name || '';
          if (!name) {
            errors.push(`Dòng ${idx + 2}: Thiếu Tên hàng cho mã mới "${code}".`);
            return;
          }
          if (!existing) {
            toInsert.push({
              productCode: code,
              barcode,
              name,
              unit,
              price: parsedPrice,
              supplierName,
              updatedBy: user.email,
            });
          } else {
            const finalPrice = rawPriceStr === '' ? existing.price : parsedPrice;
            const finalSupplier = supplierName || existing.supplierName;
            const priceChanged = existing.price !== finalPrice;
            const supplierChanged =
              existing.supplierName.trim() !== finalSupplier.trim();
            const metaChanged = Boolean(
              (barcode && barcode !== existing.barcode) ||
                (rawName && rawName !== existing.name) ||
                (unit && unit !== existing.unit)
            );
            if (priceChanged || supplierChanged || metaChanged) {
              toUpdate.push({
                item: {
                  id: existing.id,
                  productCode: code,
                  barcode: barcode || existing.barcode,
                  name,
                  unit: unit || existing.unit,
                  price: finalPrice,
                  supplierName: finalSupplier,
                  updatedBy: user.email,
                },
                prevPrice: existing.price,
                prevSupplier: existing.supplierName,
                priceChanged,
                supplierChanged,
                metaChanged,
              });
            } else {
              // Skip unchanged rows to reduce write load
              skippedCount += 1;
            }
          }
        });
        setCatImportPreview({
          fileName: file.name,
          toInsert,
          toUpdate,
          skippedCount,
          errors,
        });
      } else {
        const idxCat = col([/nganh hang|category/i], 1);
        const idxSupName = col([/^ten ncc$|supplier.?name/i], 2);
        const idxSupSys = col([/ten ncc ht|ncc ht|system/i], 3);
        const idxProd = col([/ten hang|san pham|product/i], 4);
        const idxPol = col([/doi tra|chinh sach|policy/i], 5);
        const idxWarn = col([/bao truoc|warn/i], 6);

        const existingAll = await fetchAllPoliciesForCache(client);
        const existingExactMap = new Map<string, SupplierPolicyItem>();
        const existingBySystemMap = new Map<string, SupplierPolicyItem[]>();
        existingAll.forEach((p) => {
          const sysKey = p.supplierSystemName.toLowerCase();
          existingExactMap.set(`${sysKey}__${p.productName.toLowerCase()}`, p);
          const arr = existingBySystemMap.get(sysKey) || [];
          arr.push(p);
          existingBySystemMap.set(sysKey, arr);
        });

        const toInsert: PolicyImportPreview['toInsert'] = [];
        const toUpdate: PolicyImportPreview['toUpdate'] = [];
        const errors: string[] = [];
        let skippedCount = 0;

        dataRows.forEach((row, idx) => {
          const category = normalizeCellString(row[idxCat]);
          const supplierName = normalizeCellString(row[idxSupName]);
          const supplierSystemName = normalizeCellString(row[idxSupSys]);
          const productName = normalizeCellString(row[idxProd]) || 'Tất cả';
          const returnPolicy = normalizeCellString(row[idxPol]);
          const legacyColMonths = normalizeCellNumber(row[idxWarn], 0);
          const warnMonthsBefore =
            extractNoticeMonthsFromPolicy(returnPolicy, legacyColMonths);

          if (!supplierSystemName || !returnPolicy) {
            errors.push(`Dòng ${idx + 2}: Thiếu Tên NCC HT hoặc Đổi trả SP.`);
            return;
          }
          const sysKey = supplierSystemName.toLowerCase();
          const exactKey = `${sysKey}__${productName.toLowerCase()}`;
          const bySysList = existingBySystemMap.get(sysKey) || [];
          const existing =
            existingExactMap.get(exactKey) ||
            (bySysList.length === 1 ? bySysList[0] : undefined);

          if (!existing) {
            toInsert.push({
              category,
              supplierName,
              supplierSystemName,
              productName,
              returnPolicy,
              warnMonthsBefore,
              updatedBy: user.email,
            });
          } else {
            const policyChanged =
              existing.returnPolicy.trim() !== returnPolicy.trim();
            if (policyChanged) {
              toUpdate.push({
                item: {
                  id: existing.id,
                  category: category || existing.category,
                  supplierName: supplierName || existing.supplierName,
                  supplierSystemName,
                  productName,
                  returnPolicy,
                  warnMonthsBefore,
                  updatedBy: user.email,
                },
                prevReturnPolicy: existing.returnPolicy,
              });
            } else {
              // Skip policies whose Đổi trả SP did not change for that Tên NCC HT
              skippedCount += 1;
            }
          }
        });
        setPolImportPreview({
          fileName: file.name,
          toInsert,
          toUpdate,
          skippedCount,
          errors,
        });
      }
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể đọc tệp Excel tải lên.'
      );
    }
  };

  const applyCatalogImport = async () => {
    if (!client || !catImportPreview) return;
    setImporting(true);
    const rowsToSave = [
      ...catImportPreview.toInsert,
      ...catImportPreview.toUpdate.map((d) => d.item),
    ];
    const batchRes = await batchUpsertCatalogItems(client, rowsToSave);
    if (batchRes.error) {
      setImporting(false);
      onNotify('error', batchRes.error);
      return;
    }
    const syncRes = await syncModulesFromWarehouseUpdates(client, {
      catalogItems: rowsToSave,
    });
    setImporting(false);
    const syncedTotal = syncRes.expirySynced + syncRes.promotionsSynced;
    const summaryMsg = `Cập nhật danh mục hàng mới: +${catImportPreview.toInsert.length} mã mới, cập nhật ${catImportPreview.toUpdate.length} mã (bỏ qua ${catImportPreview.skippedCount} mã không đổi).`;
    onNotify(
      'success',
      syncedTotal > 0
        ? `Đã cập nhật danh mục hàng (${batchRes.saved} bản ghi) & đồng bộ ${syncRes.expirySynced} HSD, ${syncRes.promotionsSynced} KM.`
        : `Đã cập nhật danh mục hàng (${batchRes.saved} bản ghi).`
    );
    onLogActivity('update', 'catalog_import', summaryMsg);
    setCatImportPreview(null);
    void loadData();
  };

  const applyPolicyImport = async () => {
    if (!client || !polImportPreview) return;
    setImporting(true);
    const rowsToSave = [
      ...polImportPreview.toInsert,
      ...polImportPreview.toUpdate.map((d) => d.item),
    ];
    const batchRes = await batchUpsertPolicyItems(client, rowsToSave);
    if (batchRes.error) {
      setImporting(false);
      onNotify('error', batchRes.error);
      return;
    }
    const syncRes = await syncModulesFromWarehouseUpdates(client, {
      policies: rowsToSave,
    });
    setImporting(false);
    const syncedTotal = syncRes.expirySynced + syncRes.returnsSynced;
    const summaryMsg = `Cập nhật chính sách đổi trả: +${polImportPreview.toInsert.length} NCC mới, cập nhật Đổi trả SP ${polImportPreview.toUpdate.length} NCC (bỏ qua ${polImportPreview.skippedCount} dòng không đổi).`;
    onNotify(
      'success',
      syncedTotal > 0
        ? `Đã cập nhật chính sách đổi trả (${batchRes.saved} bản ghi) & đồng bộ ${syncRes.expirySynced} HSD, ${syncRes.returnsSynced} Đổi trả.`
        : `Đã cập nhật chính sách đổi trả (${batchRes.saved} bản ghi).`
    );
    onLogActivity('update', 'policy_import', summaryMsg);
    setPolImportPreview(null);
    void loadData();
  };

  const handleFullExport = async (format: 'png' | 'pdf' | 'excel') => {
    if (!client || !canExport) return;
    setExporting(true);
    try {
      const dateStr = formatYmd(new Date());
      if (subTab === 'catalog') {
        const res = await fetchAllCatalogForExport(client, { search: debouncedSearch });
        if (res.error) {
          onNotify('error', res.error);
          return;
        }
        if (res.rows.length === 0) {
          onNotify('info', 'Không có dữ liệu danh mục hàng phù hợp bộ lọc để xuất.');
          return;
        }
        if (format === 'excel') {
          const f = await exportCatalogToExcel(res.rows, exportOrientation);
          onNotify('success', `Đã xuất ${f} (${res.rows.length} dòng)`);
          onLogActivity('export', f, `Xuất Excel danh mục hàng (${res.rows.length} dòng)`);
          return;
        }
        const cols = [
          { header: 'STT', width: 42, align: 'center' as const },
          { header: 'Mã hàng', width: 95 },
          { header: 'Mã vạch', width: 120 },
          { header: 'Tên hàng', width: 250 },
          { header: 'ĐVT', width: 65 },
          { header: 'Giá bán', width: 95, align: 'right' as const },
          { header: 'Nhà cung cấp', width: 175 },
        ];
        const vals = res.rows.map((item, idx) => [
          idx + 1,
          item.productCode,
          item.barcode || '—',
          item.name,
          item.unit || '—',
          item.price.toLocaleString('vi-VN'),
          item.supplierName || '—',
        ]);
        const title = 'KHO DỮ LIỆU — DANH MỤC HÀNG';
        const sub = `Tổng ${res.rows.length.toLocaleString('vi-VN')} mặt hàng${debouncedSearch ? ` · Lọc: "${debouncedSearch}"` : ''}`;
        if (format === 'png') {
          const f = `DanhMucHang_${dateStr}.png`;
          await exportTableToPng(title, sub, cols, vals, f, exportOrientation);
          onNotify('success', `Đã xuất ảnh ${f} (${res.rows.length} dòng)`);
        } else {
          const f = `DanhMucHang_${dateStr}.pdf`;
          await exportTableToPdf(title, sub, cols, vals, f, exportOrientation);
          onNotify('success', `Đã xuất PDF ${f} (${res.rows.length} dòng)`);
        }
      } else {
        const res = await fetchAllPoliciesForExport(client, { search: debouncedSearch });
        if (res.error) {
          onNotify('error', res.error);
          return;
        }
        if (res.rows.length === 0) {
          onNotify('info', 'Không có chính sách đổi trả phù hợp bộ lọc để xuất.');
          return;
        }
        if (format === 'excel') {
          const f = await exportPoliciesToExcel(res.rows, exportOrientation);
          onNotify('success', `Đã xuất ${f} (${res.rows.length} dòng)`);
          onLogActivity('export', f, `Xuất Excel chính sách NCC (${res.rows.length} dòng)`);
          return;
        }
        const cols = [
          { header: 'STT', width: 42, align: 'center' as const },
          { header: 'Ngành hàng', width: 95 },
          { header: 'Tên NCC', width: 170 },
          { header: 'Tên NCC HT', width: 145 },
          { header: 'Tên hàng hóa', width: 165 },
          { header: 'Đổi trả SP', width: 225 },
        ];
        const vals = res.rows.map((item, idx) => [
          idx + 1,
          item.category || '—',
          item.supplierName || '—',
          item.supplierSystemName,
          item.productName || 'Tất cả',
          item.returnPolicy,
        ]);
        const title = 'KHO DỮ LIỆU — CHÍNH SÁCH ĐỔI TRẢ NCC';
        const sub = `Tổng ${res.rows.length.toLocaleString('vi-VN')} chính sách${debouncedSearch ? ` · Lọc: "${debouncedSearch}"` : ''}`;
        if (format === 'png') {
          const f = `ChinhSachNCC_${dateStr}.png`;
          await exportTableToPng(title, sub, cols, vals, f, exportOrientation);
          onNotify('success', `Đã xuất ảnh ${f} (${res.rows.length} dòng)`);
        } else {
          const f = `ChinhSachNCC_${dateStr}.pdf`;
          await exportTableToPdf(title, sub, cols, vals, f, exportOrientation);
          onNotify('success', `Đã xuất PDF ${f} (${res.rows.length} dòng)`);
        }
      }
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xuất dữ liệu kho.'
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Sub-tabs */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="inline-flex p-1 bg-slate-100 rounded-lg border border-slate-200 self-start">
          <button
            type="button"
            onClick={() => {
              setSubTab('catalog');
              setPage(1);
              setSearch('');
            }}
            className={`min-h-[40px] px-4 py-1.5 text-sm font-medium rounded-md ${
              subTab === 'catalog' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
            }`}
          >
            Danh mục hàng
          </button>
          <button
            type="button"
            onClick={() => {
              setSubTab('policies');
              setPage(1);
              setSearch('');
            }}
            className={`min-h-[40px] px-4 py-1.5 text-sm font-medium rounded-md ${
              subTab === 'policies' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
            }`}
          >
            Chính sách đổi trả NCC
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() =>
              void (subTab === 'catalog' ? downloadCatalogTemplate() : downloadPolicyTemplate())
            }
            className="min-h-[40px] px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5"
          >
            <Download className="h-4 w-4" />
            <span>Tải file mẫu</span>
          </button>

          {canEdit && (
            <label className="min-h-[40px] px-3.5 py-1.5 rounded-lg border border-blue-200 bg-blue-50 text-xs sm:text-sm font-medium text-blue-700 hover:bg-blue-100 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
              <Upload className="h-4 w-4 text-blue-600" />
              <span>
                {subTab === 'catalog'
                  ? 'Cập nhật danh mục hàng mới'
                  : 'Cập nhật chính sách đổi trả'}
              </span>
              <input
                type="file"
                accept=".xlsx"
                onChange={handleUploadExcel}
                className="hidden"
              />
            </label>
          )}

          {canExport && (
            <ExportToolbar
              orientation={exportOrientation}
              onChangeOrientation={setExportOrientation}
              onExportPng={() => void handleFullExport('png')}
              onExportPdf={() => void handleFullExport('pdf')}
              onExportExcel={() => void handleFullExport('excel')}
              busy={exporting}
              compact
            />
          )}

          {canEdit && (
            <button
              type="button"
              onClick={() =>
                subTab === 'catalog'
                  ? setShowCatForm((v) => !v)
                  : setShowPolForm((v) => !v)
              }
              className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Plus className="h-4 w-4" />
              <span>Thêm mới</span>
            </button>
          )}

          {canEdit && subTab === 'catalog' && (
            <button
              type="button"
              disabled={deletingAll || loading || catalogTotal === 0}
              onClick={() => setConfirmDeleteAll('catalog')}
              className="min-h-[40px] px-3.5 py-1.5 rounded-lg border border-red-200 bg-red-50 text-red-700 text-xs sm:text-sm font-medium hover:bg-red-100 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Trash2 className="h-4 w-4" />
              <span>{deletingAll ? 'Đang xóa...' : 'Xóa toàn bộ danh mục'}</span>
            </button>
          )}

          {canEdit && subTab === 'policies' && (
            <button
              type="button"
              disabled={deletingAll || loading || policyTotal === 0}
              onClick={() => setConfirmDeleteAll('policies')}
              className="min-h-[40px] px-3.5 py-1.5 rounded-lg border border-red-200 bg-red-50 text-red-700 text-xs sm:text-sm font-medium hover:bg-red-100 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Trash2 className="h-4 w-4" />
              <span>{deletingAll ? 'Đang xóa...' : 'Xóa toàn bộ chính sách NCC'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Smart Filter Preview Table — Catalog */}
      {subTab === 'catalog' && catImportPreview && (
        <div className="bg-white border border-blue-300 rounded-xl overflow-hidden shadow-xs">
          <div className="p-4 bg-blue-50/80 border-b border-blue-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h4 className="text-base font-semibold tracking-tight text-slate-900">
                Bảng kết quả lọc thông minh — Cập nhật danh mục hàng mới
              </h4>
              <p className="text-xs text-slate-600 mt-0.5">
                Tệp: <span className="font-mono font-medium">{catImportPreview.fileName}</span> · Chỉ ghi mã hàng mới và mã đổi giá bán hoặc nhà cung cấp để giảm tải thời gian cập nhật.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setCatImportPreview(null)}
                className="min-h-[40px] px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                disabled={
                  importing ||
                  (catImportPreview.toInsert.length === 0 &&
                    catImportPreview.toUpdate.length === 0)
                }
                onClick={() => void applyCatalogImport()}
                className="min-h-[40px] px-4 py-1.5 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
              >
                {importing
                  ? 'Đang cập nhật...'
                  : `Xác nhận cập nhật (${catImportPreview.toInsert.length + catImportPreview.toUpdate.length})`}
              </button>
            </div>
          </div>

          <div className="p-4 space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-3">
                <p className="text-xs font-medium text-emerald-800">Mã hàng mới</p>
                <p className="text-xl font-bold text-emerald-900 tabular-nums mt-0.5">
                  {catImportPreview.toInsert.length}
                </p>
              </div>
              <div className="rounded-lg border border-blue-200 bg-blue-50/60 p-3">
                <p className="text-xs font-medium text-blue-800">Cập nhật giá / NCC</p>
                <p className="text-xl font-bold text-blue-900 tabular-nums mt-0.5">
                  {catImportPreview.toUpdate.length}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <p className="text-xs font-medium text-slate-600">Bỏ qua (không đổi)</p>
                <p className="text-xl font-bold text-slate-800 tabular-nums mt-0.5">
                  {catImportPreview.skippedCount}
                </p>
              </div>
              <div className="rounded-lg border border-red-200 bg-red-50/60 p-3">
                <p className="text-xs font-medium text-red-700">Dòng lỗi / thiếu mã</p>
                <p className="text-xl font-bold text-red-800 tabular-nums mt-0.5">
                  {catImportPreview.errors.length}
                </p>
              </div>
            </div>

            {catImportPreview.errors.length > 0 && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                {catImportPreview.errors.slice(0, 5).join(' | ')}
              </div>
            )}

            {catImportPreview.toInsert.length === 0 &&
            catImportPreview.toUpdate.length === 0 ? (
              <p className="text-sm text-slate-600 text-center py-4">
                Tất cả mã hàng trong tệp Excel đều trùng khớp giá bán và nhà cung cấp hiện tại — không cần ghi thêm dữ liệu.
              </p>
            ) : (
              <>
                <div className="hidden md:block overflow-x-auto border border-slate-200 rounded-lg max-h-96">
                  <table className="w-full text-left border-collapse text-sm">
                    <thead className="sticky top-0 bg-slate-50 z-10">
                      <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                        <th className="py-2.5 px-3">Trạng thái lọc</th>
                        <th className="py-2.5 px-3">Mã hàng</th>
                        <th className="py-2.5 px-3">Tên hàng</th>
                        <th className="py-2.5 px-3">ĐVT</th>
                        <th className="py-2.5 px-3 text-right">Giá bán (cũ → mới)</th>
                        <th className="py-2.5 px-3">Nhà cung cấp (cũ → mới)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {catImportPreview.toInsert.map((row, idx) => (
                        <tr key={`ins-${row.productCode}-${idx}`} className="bg-emerald-50/25">
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span className="inline-block px-2 py-0.5 rounded border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-700">
                              Thêm mới
                            </span>
                          </td>
                          <td className="py-2 px-3 font-mono text-xs font-bold text-slate-900">
                            {row.productCode}
                          </td>
                          <td className="py-2 px-3 text-slate-900 font-medium">{row.name}</td>
                          <td className="py-2 px-3 text-xs text-slate-600">{row.unit || '—'}</td>
                          <td className="py-2 px-3 font-mono text-xs text-right tabular-nums font-bold text-emerald-700">
                            {row.price.toLocaleString('vi-VN')} đ
                          </td>
                          <td className="py-2 px-3 text-xs text-slate-700">
                            {row.supplierName || '—'}
                          </td>
                        </tr>
                      ))}
                      {catImportPreview.toUpdate.map((diff, idx) => (
                        <tr key={`upd-${diff.item.productCode}-${idx}`} className="bg-blue-50/20">
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span className="inline-block px-2 py-0.5 rounded border border-blue-200 bg-blue-50 text-xs font-semibold text-blue-700">
                              {diff.priceChanged && diff.supplierChanged
                                ? 'Đổi giá & NCC'
                                : diff.priceChanged
                                  ? 'Đổi giá bán'
                                  : diff.supplierChanged
                                    ? 'Đổi NCC'
                                    : 'Cập nhật TT'}
                            </span>
                          </td>
                          <td className="py-2 px-3 font-mono text-xs font-bold text-slate-900">
                            {diff.item.productCode}
                          </td>
                          <td className="py-2 px-3 text-slate-900 font-medium">{diff.item.name}</td>
                          <td className="py-2 px-3 text-xs text-slate-600">{diff.item.unit || '—'}</td>
                          <td className="py-2 px-3 font-mono text-xs text-right tabular-nums whitespace-nowrap">
                            {diff.priceChanged ? (
                              <>
                                <span className="text-slate-400 line-through">
                                  {diff.prevPrice.toLocaleString('vi-VN')}
                                </span>{' '}
                                <span className="font-bold text-blue-700">
                                  → {diff.item.price.toLocaleString('vi-VN')} đ
                                </span>
                              </>
                            ) : (
                              <span className="text-slate-600">
                                {diff.item.price.toLocaleString('vi-VN')} đ
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 text-xs">
                            {diff.supplierChanged ? (
                              <>
                                <span className="text-slate-400 line-through">
                                  {diff.prevSupplier || '—'}
                                </span>{' '}
                                <span className="font-semibold text-blue-700">
                                  → {diff.item.supplierName || '—'}
                                </span>
                              </>
                            ) : (
                              <span className="text-slate-600">
                                {diff.item.supplierName || '—'}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Portrait Smart Preview Cards */}
                <div className="md:hidden divide-y divide-slate-200 border border-slate-200 rounded-lg max-h-96 overflow-y-auto">
                  {catImportPreview.toInsert.map((row, idx) => (
                    <div key={`m-ins-${row.productCode}-${idx}`} className="p-3 space-y-1 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-xs font-bold text-slate-900">
                          {row.productCode}
                        </span>
                        <span className="px-2 py-0.5 rounded border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-700">
                          Thêm mới
                        </span>
                      </div>
                      <p className="font-medium text-slate-900">{row.name}</p>
                      <p className="text-xs text-slate-700 tabular-nums">
                        Giá: <strong>{row.price.toLocaleString('vi-VN')} đ</strong> · NCC:{' '}
                        {row.supplierName || '—'}
                      </p>
                    </div>
                  ))}
                  {catImportPreview.toUpdate.map((diff, idx) => (
                    <div key={`m-upd-${diff.item.productCode}-${idx}`} className="p-3 space-y-1 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-xs font-bold text-slate-900">
                          {diff.item.productCode}
                        </span>
                        <span className="px-2 py-0.5 rounded border border-blue-200 bg-blue-50 text-xs font-semibold text-blue-700">
                          {diff.priceChanged && diff.supplierChanged
                            ? 'Đổi giá & NCC'
                            : diff.priceChanged
                              ? 'Đổi giá bán'
                              : 'Đổi NCC'}
                        </span>
                      </div>
                      <p className="font-medium text-slate-900">{diff.item.name}</p>
                      {diff.priceChanged && (
                        <p className="text-xs tabular-nums">
                          Giá:{' '}
                          <span className="text-slate-400 line-through">
                            {diff.prevPrice.toLocaleString('vi-VN')}
                          </span>{' '}
                          → <strong className="text-blue-700">{diff.item.price.toLocaleString('vi-VN')} đ</strong>
                        </p>
                      )}
                      {diff.supplierChanged && (
                        <p className="text-xs">
                          NCC:{' '}
                          <span className="text-slate-400 line-through">
                            {diff.prevSupplier || '—'}
                          </span>{' '}
                          → <strong className="text-blue-700">{diff.item.supplierName || '—'}</strong>
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Smart Filter Preview Table — Supplier Return Policies */}
      {subTab === 'policies' && polImportPreview && (
        <div className="bg-white border border-blue-300 rounded-xl overflow-hidden shadow-xs">
          <div className="p-4 bg-blue-50/80 border-b border-blue-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h4 className="text-base font-semibold tracking-tight text-slate-900">
                Bảng kết quả lọc thông minh — Cập nhật chính sách đổi trả
              </h4>
              <p className="text-xs text-slate-600 mt-0.5">
                Tệp: <span className="font-mono font-medium">{polImportPreview.fileName}</span> · Chỉ ghi Tên NCC HT mới hoặc có thay đổi nội dung Đổi trả SP.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setPolImportPreview(null)}
                className="min-h-[40px] px-3.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                disabled={
                  importing ||
                  (polImportPreview.toInsert.length === 0 &&
                    polImportPreview.toUpdate.length === 0)
                }
                onClick={() => void applyPolicyImport()}
                className="min-h-[40px] px-4 py-1.5 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
              >
                {importing
                  ? 'Đang cập nhật...'
                  : `Xác nhận cập nhật (${polImportPreview.toInsert.length + polImportPreview.toUpdate.length})`}
              </button>
            </div>
          </div>

          <div className="p-4 space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-3">
                <p className="text-xs font-medium text-emerald-800">Tên NCC HT mới</p>
                <p className="text-xl font-bold text-emerald-900 tabular-nums mt-0.5">
                  {polImportPreview.toInsert.length}
                </p>
              </div>
              <div className="rounded-lg border border-blue-200 bg-blue-50/60 p-3">
                <p className="text-xs font-medium text-blue-800">Thay đổi Đổi trả SP</p>
                <p className="text-xl font-bold text-blue-900 tabular-nums mt-0.5">
                  {polImportPreview.toUpdate.length}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <p className="text-xs font-medium text-slate-600">Bỏ qua (không đổi)</p>
                <p className="text-xl font-bold text-slate-800 tabular-nums mt-0.5">
                  {polImportPreview.skippedCount}
                </p>
              </div>
              <div className="rounded-lg border border-red-200 bg-red-50/60 p-3">
                <p className="text-xs font-medium text-red-700">Dòng lỗi / thiếu</p>
                <p className="text-xl font-bold text-red-800 tabular-nums mt-0.5">
                  {polImportPreview.errors.length}
                </p>
              </div>
            </div>

            {polImportPreview.errors.length > 0 && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                {polImportPreview.errors.slice(0, 5).join(' | ')}
              </div>
            )}

            {polImportPreview.toInsert.length === 0 &&
            polImportPreview.toUpdate.length === 0 ? (
              <p className="text-sm text-slate-600 text-center py-4">
                Tất cả Tên NCC HT đều giữ nguyên nội dung Đổi trả SP — không cần ghi thêm dữ liệu.
              </p>
            ) : (
              <>
                <div className="hidden md:block overflow-x-auto border border-slate-200 rounded-lg max-h-96">
                  <table className="w-full text-left border-collapse text-sm">
                    <thead className="sticky top-0 bg-slate-50 z-10">
                      <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                        <th className="py-2.5 px-3">Trạng thái lọc</th>
                        <th className="py-2.5 px-3">Tên NCC HT</th>
                        <th className="py-2.5 px-3">Tên NCC</th>
                        <th className="py-2.5 px-3">Tên hàng hóa</th>
                        <th className="py-2.5 px-3">Đổi trả SP (cũ → mới)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {polImportPreview.toInsert.map((row, idx) => (
                        <tr key={`pins-${row.supplierSystemName}-${idx}`} className="bg-emerald-50/25">
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span className="inline-block px-2 py-0.5 rounded border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-700">
                              Thêm mới
                            </span>
                          </td>
                          <td className="py-2 px-3 font-bold text-slate-900">
                            {row.supplierSystemName}
                          </td>
                          <td className="py-2 px-3 text-xs text-slate-700">
                            {row.supplierName || '—'}
                          </td>
                          <td className="py-2 px-3 text-xs text-slate-700">
                            {row.productName}
                          </td>
                          <td className="py-2 px-3 text-xs font-semibold text-emerald-800">
                            {row.returnPolicy}
                          </td>
                        </tr>
                      ))}
                      {polImportPreview.toUpdate.map((diff, idx) => (
                        <tr key={`pupd-${diff.item.supplierSystemName}-${idx}`} className="bg-blue-50/20">
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span className="inline-block px-2 py-0.5 rounded border border-blue-200 bg-blue-50 text-xs font-semibold text-blue-700">
                              Cập nhật Đổi trả SP
                            </span>
                          </td>
                          <td className="py-2 px-3 font-bold text-slate-900">
                            {diff.item.supplierSystemName}
                          </td>
                          <td className="py-2 px-3 text-xs text-slate-700">
                            {diff.item.supplierName || '—'}
                          </td>
                          <td className="py-2 px-3 text-xs text-slate-700">
                            {diff.item.productName}
                          </td>
                          <td className="py-2 px-3 text-xs">
                            <span className="text-slate-400 line-through">
                              {diff.prevReturnPolicy || '—'}
                            </span>{' '}
                            <span className="font-semibold text-blue-700">
                              → {diff.item.returnPolicy}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="md:hidden divide-y divide-slate-200 border border-slate-200 rounded-lg max-h-96 overflow-y-auto">
                  {polImportPreview.toInsert.map((row, idx) => (
                    <div key={`mpins-${row.supplierSystemName}-${idx}`} className="p-3 space-y-1 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-slate-900">{row.supplierSystemName}</span>
                        <span className="px-2 py-0.5 rounded border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-700">
                          Thêm mới
                        </span>
                      </div>
                      <p className="text-xs text-slate-600">{row.productName}</p>
                      <p className="text-xs font-semibold text-emerald-800">{row.returnPolicy}</p>
                    </div>
                  ))}
                  {polImportPreview.toUpdate.map((diff, idx) => (
                    <div key={`mpupd-${diff.item.supplierSystemName}-${idx}`} className="p-3 space-y-1 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-slate-900">
                          {diff.item.supplierSystemName}
                        </span>
                        <span className="px-2 py-0.5 rounded border border-blue-200 bg-blue-50 text-xs font-semibold text-blue-700">
                          Cập nhật Đổi trả SP
                        </span>
                      </div>
                      <p className="text-xs text-slate-600">{diff.item.productName}</p>
                      <p className="text-xs">
                        <span className="text-slate-400 line-through">
                          {diff.prevReturnPolicy || '—'}
                        </span>{' '}
                        → <strong className="text-blue-700">{diff.item.returnPolicy}</strong>
                      </p>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Add Forms */}
      {subTab === 'catalog' && showCatForm && (
        <form
          onSubmit={handleCreateCatalog}
          className="bg-white border border-slate-200 rounded-xl p-4 space-y-3"
        >
          <p className="text-sm font-bold text-slate-900">Bổ sung mặt hàng vào kho dữ liệu</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Mã hàng *</label>
              <input
                type="text"
                required
                placeholder="VD: SP001"
                value={catForm.productCode}
                onChange={(e) => setCatForm((p) => ({ ...p, productCode: e.target.value }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Mã vạch</label>
              <input
                type="text"
                placeholder="Barcode"
                value={catForm.barcode}
                onChange={(e) => setCatForm((p) => ({ ...p, barcode: e.target.value }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-600 mb-1">Tên hàng *</label>
              <input
                type="text"
                required
                placeholder="Tên đầy đủ sản phẩm"
                value={catForm.name}
                onChange={(e) => setCatForm((p) => ({ ...p, name: e.target.value }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">ĐVT</label>
              <input
                type="text"
                placeholder="Hộp"
                value={catForm.unit}
                onChange={(e) => setCatForm((p) => ({ ...p, unit: e.target.value }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Giá bán</label>
              <input
                type="number"
                min={0}
                placeholder="0"
                value={catForm.price}
                onChange={(e) => setCatForm((p) => ({ ...p, price: Number(e.target.value) }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg"
              />
            </div>
            <div className="sm:col-span-2 lg:col-span-4">
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Nhà cung cấp (Tên NCC HT)
              </label>
              <input
                type="text"
                placeholder="Tên NCC theo hệ thống"
                value={catForm.supplierName}
                onChange={(e) => setCatForm((p) => ({ ...p, supplierName: e.target.value }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div className="sm:col-span-2 flex items-end justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCatForm(false)}
                className="min-h-[42px] px-4 py-1.5 rounded-lg border border-slate-300 text-sm text-slate-700 hover:bg-slate-50"
              >
                Đóng
              </button>
              <button
                type="submit"
                className="min-h-[42px] px-5 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700"
              >
                Lưu mã hàng
              </button>
            </div>
          </div>
        </form>
      )}

      {subTab === 'policies' && showPolForm && (
        <form
          onSubmit={handleCreatePolicy}
          className="bg-white border border-slate-200 rounded-xl p-4 space-y-3"
        >
          <p className="text-sm font-bold text-slate-900">Bổ sung chính sách đổi trả NCC</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Ngành hàng</label>
              <input
                type="text"
                placeholder="VD: TPCN"
                value={polForm.category}
                onChange={(e) => setPolForm((p) => ({ ...p, category: e.target.value }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Tên NCC</label>
              <input
                type="text"
                placeholder="Tên nhà cung cấp"
                value={polForm.supplierName}
                onChange={(e) => setPolForm((p) => ({ ...p, supplierName: e.target.value }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Tên NCC HT *</label>
              <input
                type="text"
                required
                placeholder="Tên NCC theo hệ thống *"
                value={polForm.supplierSystemName}
                onChange={(e) =>
                  setPolForm((p) => ({ ...p, supplierSystemName: e.target.value }))
                }
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Tên hàng hóa áp dụng
              </label>
              <input
                type="text"
                placeholder="Mặc định: Tất cả"
                value={polForm.productName}
                onChange={(e) => setPolForm((p) => ({ ...p, productName: e.target.value }))}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Chính sách đổi trả SP * (VD: Báo trước 3 tháng trước HSD)
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  required
                  placeholder="VD: Đổi trả trước 3 tháng"
                  value={polForm.returnPolicy}
                  onChange={(e) => setPolForm((p) => ({ ...p, returnPolicy: e.target.value }))}
                  className="flex-1 min-h-[42px] px-3 py-1.5 text-sm border border-slate-300 rounded-lg"
                />
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowPolForm(false)}
                    className="min-h-[42px] px-4 py-1.5 rounded-lg border border-slate-300 text-sm text-slate-700 hover:bg-slate-50"
                  >
                    Đóng
                  </button>
                  <button
                    type="submit"
                    className="min-h-[42px] px-5 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 whitespace-nowrap"
                  >
                    Lưu chính sách
                  </button>
                </div>
              </div>
            </div>
          </div>
        </form>
      )}

      {/* Search + Batch Delete Toolbar + Desktop Table + Mobile Portrait Cards */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="relative max-w-sm w-full">
            <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder={
                subTab === 'catalog'
                  ? 'Tìm mã hàng, mã vạch, tên hàng, NCC...'
                  : 'Tìm Tên NCC HT, ngành hàng, sản phẩm...'
              }
              className="w-full min-h-[42px] pl-9 pr-3 py-1.5 text-sm border border-slate-300 rounded-lg"
            />
          </div>

          {canEdit &&
            ((subTab === 'catalog' && selectedCatIds.size > 0) ||
              (subTab === 'policies' && selectedPolIds.size > 0)) && (
              <button
                type="button"
                onClick={() => setConfirmBatchDelete(true)}
                className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-red-600 text-white text-xs sm:text-sm font-medium hover:bg-red-700 inline-flex items-center gap-1.5"
              >
                <Trash2 className="h-4 w-4" />
                <span>
                  Xóa đã chọn (
                  {subTab === 'catalog' ? selectedCatIds.size : selectedPolIds.size})
                </span>
              </button>
            )}
        </div>

        {/* Desktop Table */}
        <div className="hidden md:block overflow-x-auto">
          {subTab === 'catalog' ? (
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                  {canEdit && (
                    <th className="py-3 px-3 w-10">
                      <CheckSquare className="h-4 w-4 text-slate-400" />
                    </th>
                  )}
                  <th className="py-3 px-3">STT</th>
                  <th className="py-3 px-3">Mã hàng</th>
                  <th className="py-3 px-3">Mã vạch</th>
                  <th className="py-3 px-3">Tên hàng</th>
                  <th className="py-3 px-3">ĐVT</th>
                  <th className="py-3 px-3 text-right">Giá bán</th>
                  <th className="py-3 px-3">Nhà cung cấp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={canEdit ? 8 : 7} className="py-8 text-center text-slate-500">
                      Đang tải danh mục hàng...
                    </td>
                  </tr>
                ) : catalogRows.length === 0 ? (
                  <tr>
                    <td colSpan={canEdit ? 8 : 7} className="py-10 text-center text-slate-500">
                      Chưa có mặt hàng nào trong kho dữ liệu.
                    </td>
                  </tr>
                ) : (
                  catalogRows.map((item, idx) => (
                    <tr key={item.id} className="hover:bg-slate-50/60">
                      {canEdit && (
                        <td className="py-3 px-3">
                          <input
                            type="checkbox"
                            checked={selectedCatIds.has(item.id)}
                            onChange={(e) => {
                              setSelectedCatIds((prev) => {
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
                      <td className="py-3 px-3 text-slate-900 font-medium">{item.name}</td>
                      <td className="py-3 px-3 text-xs text-slate-700">{item.unit}</td>
                      <td className="py-3 px-3 font-mono text-xs text-right tabular-nums font-semibold text-slate-900">
                        {item.price.toLocaleString('vi-VN')}
                      </td>
                      <td className="py-3 px-3 text-xs text-slate-700">{item.supplierName}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                  {canEdit && (
                    <th className="py-3 px-3 w-10">
                      <CheckSquare className="h-4 w-4 text-slate-400" />
                    </th>
                  )}
                  <th className="py-3 px-3">STT</th>
                  <th className="py-3 px-3">Ngành hàng</th>
                  <th className="py-3 px-3">Tên NCC</th>
                  <th className="py-3 px-3">Tên NCC HT</th>
                  <th className="py-3 px-3">Tên hàng hóa</th>
                  <th className="py-3 px-3">Đổi trả SP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={canEdit ? 7 : 6} className="py-8 text-center text-slate-500">
                      Đang tải chính sách NCC...
                    </td>
                  </tr>
                ) : policyRows.length === 0 ? (
                  <tr>
                    <td colSpan={canEdit ? 7 : 6} className="py-10 text-center text-slate-500">
                      Chưa có chính sách đổi trả NCC nào.
                    </td>
                  </tr>
                ) : (
                  policyRows.map((item, idx) => (
                    <tr key={item.id} className="hover:bg-slate-50/60">
                      {canEdit && (
                        <td className="py-3 px-3">
                          <input
                            type="checkbox"
                            checked={selectedPolIds.has(item.id)}
                            onChange={(e) => {
                              setSelectedPolIds((prev) => {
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
                      <td className="py-3 px-3 text-xs text-slate-700">{item.category}</td>
                      <td className="py-3 px-3 text-slate-800">{item.supplierName}</td>
                      <td className="py-3 px-3 font-bold text-slate-900">
                        {item.supplierSystemName}
                      </td>
                      <td className="py-3 px-3 text-slate-700">{item.productName}</td>
                      <td className="py-3 px-3 text-slate-900 font-medium">{item.returnPolicy}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>

        {/* Mobile Portrait Vertical Cards */}
        <div className="md:hidden divide-y divide-slate-200">
          {loading ? (
            <div className="p-6 text-center text-sm text-slate-500">Đang tải dữ liệu...</div>
          ) : subTab === 'catalog' ? (
            catalogRows.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                Chưa có mặt hàng nào trong kho dữ liệu.
              </div>
            ) : (
              catalogRows.map((item, idx) => (
                <div key={item.id} className="p-4 space-y-2.5 text-[15px]">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {canEdit && (
                        <input
                          type="checkbox"
                          checked={selectedCatIds.has(item.id)}
                          onChange={(e) => {
                            setSelectedCatIds((prev) => {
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
                    <span className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                      {item.price.toLocaleString('vi-VN')} đ
                    </span>
                  </div>

                  <p className="font-semibold text-slate-900 leading-snug">{item.name}</p>

                  <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-sm bg-slate-50 rounded-lg p-2.5">
                    <div>
                      <span className="text-xs text-slate-500 block">Mã vạch</span>
                      <span className="font-mono text-slate-800">{item.barcode || '—'}</span>
                    </div>
                    <div>
                      <span className="text-xs text-slate-500 block">ĐVT</span>
                      <span className="text-slate-800">{item.unit || '—'}</span>
                    </div>
                    <div className="col-span-2">
                      <span className="text-xs text-slate-500 block">Nhà cung cấp</span>
                      <span className="text-slate-800 font-medium">{item.supplierName || '—'}</span>
                    </div>
                  </div>
                </div>
              ))
            )
          ) : policyRows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Chưa có chính sách đổi trả NCC nào.
            </div>
          ) : (
            policyRows.map((item, idx) => (
              <div key={item.id} className="p-4 space-y-2.5 text-[15px]">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {canEdit && (
                      <input
                        type="checkbox"
                        checked={selectedPolIds.has(item.id)}
                        onChange={(e) => {
                          setSelectedPolIds((prev) => {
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
                    <span className="font-bold text-slate-900 truncate">
                      {item.supplierSystemName}
                    </span>
                  </div>
                  <span className="text-xs font-medium text-slate-600 shrink-0">
                    {item.category || '—'}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2 text-sm bg-slate-50 rounded-lg p-2.5">
                  {item.supplierName && (
                    <div>
                      <span className="text-xs text-slate-500 block">Tên NCC</span>
                      <span className="text-slate-800">{item.supplierName}</span>
                    </div>
                  )}
                  <div>
                    <span className="text-xs text-slate-500 block">Tên hàng hóa áp dụng</span>
                    <span className="text-slate-800 font-medium">{item.productName || 'Tất cả'}</span>
                  </div>
                  <div>
                    <span className="text-xs text-slate-500 block">Chính sách đổi trả SP</span>
                    <span className="text-slate-900 font-semibold">{item.returnPolicy}</span>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        <PaginationBar
          page={page}
          pageSize={pageSize}
          total={subTab === 'catalog' ? catalogTotal : policyTotal}
          onPageChange={setPage}
          onPageSizeChange={(sz) => {
            setPageSize(sz);
            setPage(1);
          }}
        />
      </div>

      <ConfirmDialog
        open={confirmBatchDelete}
        title="Xác nhận xóa hàng loạt"
        description={
          subTab === 'catalog'
            ? `Xóa ${selectedCatIds.size} mặt hàng đã chọn? Hệ thống sẽ giữ lại những mã đang liên kết với Hạn sử dụng hoặc Khuyến mãi.`
            : `Xóa ${selectedPolIds.size} chính sách đổi trả đã chọn?`
        }
        confirmLabel="Xóa đã chọn"
        variant="danger"
        onConfirm={handleConfirmBatchDelete}
        onCancel={() => setConfirmBatchDelete(false)}
      />

      <ConfirmDialog
        open={confirmDeleteAll !== null}
        title={
          confirmDeleteAll === 'catalog'
            ? 'Xóa toàn bộ danh mục hàng'
            : 'Xóa toàn bộ chính sách đổi trả NCC'
        }
        description={
          confirmDeleteAll === 'catalog'
            ? `Bạn sắp xóa toàn bộ ${catalogTotal.toLocaleString('vi-VN')} mặt hàng hiện có trên hệ thống. Thao tác này không thể hoàn tác. Các mã đang liên kết với Kiểm soát hạn sử dụng hoặc Chương trình khuyến mãi sẽ được giữ lại an toàn.`
            : `Bạn sắp xóa toàn bộ ${policyTotal.toLocaleString('vi-VN')} chính sách đổi trả nhà cung cấp hiện có trên hệ thống. Thao tác này không thể hoàn tác.`
        }
        confirmLabel={
          confirmDeleteAll === 'catalog'
            ? 'Xóa toàn bộ danh mục'
            : 'Xóa toàn bộ chính sách'
        }
        variant="danger"
        onConfirm={() => void handleConfirmDeleteAll()}
        onCancel={() => {
          if (!deletingAll) setConfirmDeleteAll(null);
        }}
      />
    </div>
  );
}
