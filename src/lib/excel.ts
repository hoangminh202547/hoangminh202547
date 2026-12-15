import type { SupabaseClient } from '@supabase/supabase-js';
import ExcelJS from 'exceljs';
import { readSheet } from 'read-excel-file/browser';
import * as XLSX from 'xlsx';
import { triggerBlobDownload } from './exportEngine';
import type { ExportOrientation } from './media';
import {
  extractNoticeMonthsFromPolicy,
  extractShortStaffName,
} from './permissions';
import {
  formatProposalProductName,
  isBuyOneGetOneRate,
} from './promoUtils';
import { formatViDate, formatYmd } from './scheduleMeta';
import { createSignedMediaUrl } from './supabaseOps';
import type {
  AttendanceNoteEntry,
  AttendanceRecord,
  BarcodeScan,
  CustomerFeedback,
  ExpiryTrackingItem,
  LuckyWheelResult,
  PromoProposalItem,
  PromotionItem,
  ReturnRecordItem,
  ScheduleStatus,
  ShiftType,
  WorkSchedule,
} from '../types';

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${dd}/${mm}/${yyyy} ${hh}:${min}:${ss}`;
}

/**
 * Strips ONLY trailing "(B)" suffix from product name and sets hasBBadge flag.
 * Keeps productCode completely untouched.
 */
export function parseTrailingBadgeB(rawName: string): {
  cleanName: string;
  hasBBadge: boolean;
} {
  const trimmed = String(rawName || '').trim();
  const match = /\s*\(B\)\s*$/i.exec(trimmed);
  if (!match) {
    return { cleanName: trimmed, hasBBadge: false };
  }
  return {
    cleanName: trimmed.slice(0, match.index).trim(),
    hasBBadge: true,
  };
}

export function normalizeCellString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return formatYmd(v);
  }
  return String(v).trim();
}

export function normalizeExcelDate(v: unknown): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  return s;
}

export function normalizeCellNumber(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const cleaned = String(v ?? '')
    .replace(/[^\d.,-]/g, '')
    .replace(/,/g, '');
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : fallback;
}

export async function readExcelSheetRows(file: File): Promise<unknown[][]> {
  const rows = await readSheet(file);
  return rows.map((row) =>
    row.map((cell) => (cell === null || cell === undefined ? '' : cell))
  );
}

/**
 * Header-aware column resolver helper for Excel imports
 */
export function buildColumnIndexResolver(headerRow: unknown[]) {
  const normalizedHeaders = headerRow.map((cell) =>
    normalizeCellString(cell)
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  );

  return (patterns: RegExp[], fallbackIndex: number): number => {
    for (const pat of patterns) {
      const idx = normalizedHeaders.findIndex((h) => pat.test(h));
      if (idx !== -1) return idx;
    }
    return fallbackIndex;
  };
}

// ============================================================================
// SheetJS Helper for Standard Reports & Templates
// ============================================================================
function saveSheetJsWorkbook(
  sheets: Array<{
    name: string;
    aoa: Array<Array<string | number>>;
    colWidths?: number[];
  }>,
  fileName: string
): void {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(s.aoa);
    if (s.colWidths && s.colWidths.length > 0) {
      ws['!cols'] = s.colWidths.map((wch) => ({ wch }));
    }
    XLSX.utils.book_append_sheet(wb, ws, s.name.slice(0, 31));
  }
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  const blob = new Blob([out], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerBlobDownload(blob, fileName);
}

// ============================================================================
// Barcode Exports (.xlsx + .csv) via SheetJS
// ============================================================================
export async function exportBarcodesToExcel(
  scans: BarcodeScan[],
  sessionLabel = 'TatCa',
  _orientation: ExportOrientation = 'landscape'
): Promise<string> {
  const detailHeader = [
    'STT',
    'Mã vạch',
    'Định dạng',
    'Phiên quét',
    'Số lượng',
    'Ghi chú',
    'Thời gian quét',
    'Người quét (Gmail)',
    'Phiên bản',
    'Đồng bộ Supabase',
  ];

  const detailRows = scans.map((item, idx) => [
    idx + 1,
    item.code,
    item.format,
    item.sessionName,
    item.quantity,
    item.note || '',
    formatDateTime(item.scannedAt),
    item.ownerEmail,
    item.version || 1,
    item.syncedToSupabase ? 'Đã đồng bộ' : 'Chưa đồng bộ',
  ]);

  const summaryMap = new Map<
    string,
    { code: string; format: string; sessionName: string; totalQty: number; entries: number }
  >();
  for (const s of scans) {
    const key = `${s.code}__${s.sessionName}`;
    const existing = summaryMap.get(key);
    if (existing) {
      existing.totalQty += s.quantity;
      existing.entries += 1;
    } else {
      summaryMap.set(key, {
        code: s.code,
        format: s.format,
        sessionName: s.sessionName,
        totalQty: s.quantity,
        entries: 1,
      });
    }
  }

  const summaryHeader = [
    'STT',
    'Mã vạch',
    'Định dạng',
    'Phiên quét',
    'Tổng số lượng',
    'Số lần quét',
  ];

  const summaryRows = Array.from(summaryMap.values()).map((item, idx) => [
    idx + 1,
    item.code,
    item.format,
    item.sessionName,
    item.totalQty,
    item.entries,
  ]);

  const dateStamp = formatYmd(new Date());
  const safeSession =
    sessionLabel.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase().slice(0, 24) || 'tat-ca';
  const fileName = `quet-ma-vach-${safeSession}-${dateStamp}.xlsx`;

  saveSheetJsWorkbook(
    [
      {
        name: 'Chi tiết quét',
        aoa: [detailHeader, ...detailRows],
        colWidths: [6, 22, 14, 22, 12, 28, 22, 28, 10, 18],
      },
      {
        name: 'Tổng hợp mã vạch',
        aoa: [summaryHeader, ...summaryRows],
        colWidths: [6, 22, 14, 22, 16, 14],
      },
    ],
    fileName
  );
  return fileName;
}

export async function exportBarcodesToCsv(
  scans: BarcodeScan[],
  sessionLabel = 'TatCa'
): Promise<string> {
  const header = [
    'STT',
    'Mã vạch',
    'Định dạng',
    'Phiên quét',
    'Số lượng',
    'Ghi chú',
    'Thời gian quét',
    'Người quét',
  ];
  const rows = scans.map((item, idx) => [
    idx + 1,
    item.code,
    item.format,
    item.sessionName,
    item.quantity,
    item.note || '',
    formatDateTime(item.scannedAt),
    item.ownerEmail,
  ]);
  const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
  const csv = '\uFEFF' + XLSX.utils.sheet_to_csv(ws);
  const dateStamp = formatYmd(new Date());
  const safeSession =
    sessionLabel.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase().slice(0, 24) || 'tat-ca';
  const fileName = `quet-ma-vach-${safeSession}-${dateStamp}.csv`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  triggerBlobDownload(blob, fileName);
  return fileName;
}

// ============================================================================
// Schedule Excel Export via SheetJS
// ============================================================================
const SHIFT_LABELS: Record<ShiftType, string> = {
  morning: 'Ca sáng',
  afternoon: 'Ca chiều',
  evening: 'Ca tối',
  full_day: 'Cả ngày',
  custom: 'Tùy chỉnh',
};

const STATUS_LABELS: Record<ScheduleStatus, string> = {
  registered: 'Đã đăng ký',
  confirmed: 'Đã xác nhận',
  completed: 'Hoàn thành',
  cancelled: 'Đã hủy',
};

export async function exportSchedulesToExcel(
  schedules: WorkSchedule[],
  _orientation: ExportOrientation = 'landscape'
): Promise<string> {
  const header = [
    'STT',
    'Ngày làm việc',
    'Tên công việc / Ca làm',
    'Nhân sự',
    'Loại ca',
    'Giờ bắt đầu',
    'Giờ kết thúc',
    'Địa điểm',
    'Trạng thái',
    'Người phê duyệt',
    'Ghi chú',
    'Email đăng ký',
    'Đồng bộ Supabase',
  ];

  const rows = schedules.map((item, idx) => [
    idx + 1,
    formatViDate(item.workDate),
    item.title,
    item.employeeName,
    item.isDayOff ? 'Nghỉ DO' : SHIFT_LABELS[item.shiftType] || item.shiftType,
    item.startTime,
    item.endTime,
    item.location || '',
    STATUS_LABELS[item.status] || item.status,
    item.approvedBy || '',
    item.note || '',
    item.ownerEmail,
    item.syncedToSupabase ? 'Đã đồng bộ' : 'Chưa đồng bộ',
  ]);

  const fileName = `lich-lam-viec-${formatYmd(new Date())}.xlsx`;
  saveSheetJsWorkbook(
    [
      {
        name: 'Lịch làm việc',
        aoa: [header, ...rows],
        colWidths: [6, 14, 28, 22, 14, 12, 12, 22, 16, 24, 28, 28, 18],
      },
    ],
    fileName
  );
  return fileName;
}

// ============================================================================
// Attendance Excel Export via SheetJS
// ============================================================================
const ATTENDANCE_STATUS_VI: Record<AttendanceRecord['status'], string> = {
  checked_in: 'Đã xác nhận ca',
  checked_out: 'Đã xác nhận ca',
  early_leave: 'Về sớm',
  overtime: 'Tăng ca',
  clear_time: 'Clear giờ',
};

const ATTENDANCE_NOTE_VI: Record<AttendanceNoteEntry['type'], string> = {
  overtime: 'Tăng ca',
  early_leave: 'Về sớm',
  clear_time: 'Clear giờ',
  incident: 'Phát sinh',
  note: 'Ghi chú',
};

export async function exportAttendanceToExcel(
  records: AttendanceRecord[],
  _orientation: ExportOrientation = 'landscape'
): Promise<string> {
  const header = [
    'STT',
    'Ngày làm việc',
    'Nhân viên',
    'Email',
    'Ca làm',
    'Loại',
    'Thời gian xác nhận ca',
    'Giờ điều chỉnh / ra',
    'Trạng thái',
    'Lịch sử ghi chú',
  ];

  const rows = records.map((item, idx) => [
    idx + 1,
    formatViDate(item.workDate),
    item.employeeName,
    item.ownerEmail,
    item.shiftName,
    item.isUnscheduled ? 'Ngoài lịch' : 'Theo lịch',
    formatDateTime(item.checkInAt),
    formatDateTime(item.checkOutAt),
    ATTENDANCE_STATUS_VI[item.status] || item.status,
    item.notesHistory
      .map((n) => `[${ATTENDANCE_NOTE_VI[n.type] || n.type}] ${n.content}`)
      .join(' | '),
  ]);

  const fileName = `cham-cong-${formatYmd(new Date())}.xlsx`;
  saveSheetJsWorkbook(
    [
      {
        name: 'Theo dõi chấm công',
        aoa: [header, ...rows],
        colWidths: [6, 14, 22, 26, 24, 14, 20, 20, 18, 38],
      },
    ],
    fileName
  );
  return fileName;
}

// ============================================================================
// Customer Feedback Excel Export via ExcelJS (with Frozen Header, Styles & Images)
// ============================================================================
async function fetchImageAsJpegBytes(
  url: string
): Promise<Uint8Array | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.crossOrigin = 'anonymous';
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image load error'));
        el.src = objUrl;
      });

      const maxDim = 480;
      const ratio = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
      const targetW = Math.max(1, Math.round((img.width || 320) * ratio));
      const targetH = Math.max(1, Math.round((img.height || 240) * ratio));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);

      const jpegBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.86)
      );
      if (!jpegBlob) return null;
      const arrBuf = await jpegBlob.arrayBuffer();
      return new Uint8Array(arrBuf);
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  } catch {
    return null;
  }
}

export async function exportCustomerFeedbackToExcel(
  items: CustomerFeedback[],
  _orientation: ExportOrientation = 'landscape',
  client?: SupabaseClient | null
): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'F-OPS Food Operations';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Ý kiến khách hàng', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  sheet.columns = [
    { header: 'STT', key: 'stt', width: 7 },
    { header: 'Ngày ghi nhận', key: 'date', width: 15 },
    { header: 'Thời gian gửi', key: 'created', width: 20 },
    { header: 'Nhân sự ghi nhận', key: 'staff', width: 24 },
    { header: 'Email', key: 'email', width: 26 },
    { header: 'Nhóm góp ý', key: 'category', width: 14 },
    { header: 'Tên sản phẩm', key: 'product', width: 26 },
    { header: 'Nội dung ý kiến khách hàng', key: 'content', width: 46 },
    { header: 'Ảnh đính kèm', key: 'photo', width: 18 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.font = { name: 'Roboto', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0369A1' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF0284C7' } },
      left: { style: 'thin', color: { argb: 'FF0284C7' } },
      bottom: { style: 'thin', color: { argb: 'FF0284C7' } },
      right: { style: 'thin', color: { argb: 'FF0284C7' } },
    };
  });

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const rowNumber = i + 2;
    const hasPhoto = Boolean(item.imageThumbPath || item.imagePath);

    const row = sheet.addRow({
      stt: i + 1,
      date: formatViDate(item.feedbackDate),
      created: formatDateTime(item.createdAt),
      staff: item.employeeName,
      email: item.ownerEmail,
      category: item.category === 'product' ? 'Sản phẩm' : 'Dịch vụ',
      product: item.productName || '—',
      content: item.content,
      photo: hasPhoto ? '' : 'Không có ảnh',
    });

    const contentLines = Math.max(
      1,
      Math.ceil((item.content || '').length / 40) +
        ((item.content || '').match(/\n/g)?.length || 0)
    );
    let embeddedPhoto = false;

    if (hasPhoto && client) {
      const storagePath = item.imageThumbPath || item.imagePath;
      const signedUrl = await createSignedMediaUrl(client, storagePath);
      if (signedUrl) {
        const bytes = await fetchImageAsJpegBytes(signedUrl);
        if (bytes && bytes.byteLength > 0) {
          const imgId = workbook.addImage({
            buffer: bytes as unknown as ArrayBuffer,
            extension: 'jpeg',
          });
          sheet.addImage(imgId, {
            tl: { col: 8, row: rowNumber - 1 },
            ext: { width: 108, height: 80 },
            editAs: 'oneCell',
          });
          embeddedPhoto = true;
        }
      }
    }

    if (hasPhoto && !embeddedPhoto) {
      row.getCell(9).value = 'Có ảnh đính kèm';
    }

    row.height = embeddedPhoto
      ? Math.max(70, contentLines * 16 + 12)
      : Math.max(24, contentLines * 16 + 10);

    row.eachCell((cell, colNumber) => {
      cell.font = { name: 'Roboto', size: 10.5, color: { argb: 'FF0F172A' } };
      const isCenteredCol =
        colNumber === 1 || colNumber === 2 || colNumber === 6 || colNumber === 9;
      cell.alignment = {
        vertical: 'middle',
        horizontal: isCenteredCol ? 'center' : 'left',
        wrapText: true,
      };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
      if (i % 2 === 1) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF8FAFC' },
        };
      }
    });
  }

  const fileName = `y-kien-khach-hang-${formatYmd(new Date())}.xlsx`;
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerBlobDownload(blob, fileName);
  return fileName;
}

// ============================================================================
// Warehouse Catalog & Supplier Return Policies: IMPORT Templates Only (PRESERVED)
// ============================================================================
export async function downloadCatalogTemplate(): Promise<string> {
  const header = [
    'STT',
    'Mã hàng',
    'Mã vạch',
    'Tên hàng',
    'ĐVT',
    'Giá bán',
    'Nhà cung cấp',
  ];
  const sample = [
    1,
    'SP001',
    '8935001234567',
    'Viên uống Vitamin C 500mg',
    'Hộp',
    145000,
    'NCC Dược Phẩm A',
  ];
  const fileName = 'Mau_DanhMucHang.xlsx';
  saveSheetJsWorkbook(
    [
      {
        name: 'Danh mục hàng',
        aoa: [header, sample],
        colWidths: [6, 16, 20, 32, 12, 14, 24],
      },
    ],
    fileName
  );
  return fileName;
}

export async function downloadPolicyTemplate(): Promise<string> {
  const header = [
    'STT',
    'Ngành hàng',
    'Tên NCC',
    'Tên NCC HT',
    'Tên hàng hóa',
    'Đổi trả SP',
  ];
  const sample = [
    1,
    'TPCN',
    'Công ty TNHH Dược A',
    'NCC_DUOC_A',
    'Tất cả',
    'Đổi trả trước HSD 3 tháng',
  ];
  const fileName = 'Mau_ChinhSachDoiTraNCC.xlsx';
  saveSheetJsWorkbook(
    [
      {
        name: 'Chính sách NCC',
        aoa: [header, sample],
        colWidths: [6, 16, 24, 20, 24, 32],
      },
    ],
    fileName
  );
  return fileName;
}

// ============================================================================
// Expiry Control: Minimal Template (with Số lượng) + SheetJS Export
// ============================================================================
export async function downloadExpiryTemplate(
  shortStaffNames: string[] = []
): Promise<string> {
  const header = ['STT', 'Mã hàng', 'NSX', 'HSD', 'Số lượng', 'Người PT'];
  const sampleStaff = extractShortStaffName(shortStaffNames[0] || '') || 'Minh';
  const sample = [1, 'SP001', '15/01/2025', '15/01/2027', 12, sampleStaff];
  const fileName = 'Mau_KiemSoatHSD.xlsx';
  saveSheetJsWorkbook(
    [
      {
        name: 'Kiểm soát HSD',
        aoa: [header, sample],
        colWidths: [8, 18, 16, 16, 14, 18],
      },
    ],
    fileName
  );
  return fileName;
}

export async function exportExpiryToExcel(
  items: ExpiryTrackingItem[],
  _orientation: ExportOrientation = 'landscape'
): Promise<string> {
  const header = [
    'STT',
    'Tên NCC HT',
    'Mã hàng',
    'Mã vạch',
    'Tên hàng',
    'ĐVT',
    'Số lượng',
    'Trạng thái mã hàng',
    'Ngày sản xuất',
    'Hạn sử dụng',
    'Đổi trả SP',
    'Cảnh báo đổi trả NCC',
    'Ghi chú',
    'Người PT',
  ];
  const todayMs = new Date().setHours(0, 0, 0, 0);
  const rows = items.map((item, idx) => {
    const months = extractNoticeMonthsFromPolicy(
      item.returnPolicy,
      item.warnMonthsBefore
    );
    let noticeStatus = '—';
    if (item.expDate && months > 0) {
      const expMs = new Date(`${item.expDate}T00:00:00`).getTime();
      if (Number.isFinite(expMs)) {
        const deadlineMs = expMs - months * 30 * 86_400_000;
        const daysToNotify = Math.ceil((deadlineMs - todayMs) / 86_400_000);
        const deadlineDt = new Date(deadlineMs);
        const deadlineStr = `${String(deadlineDt.getDate()).padStart(2, '0')}/${String(
          deadlineDt.getMonth() + 1
        ).padStart(2, '0')}/${deadlineDt.getFullYear()}`;
        noticeStatus =
          daysToNotify < 0
            ? `Quá hạn báo NCC ${Math.abs(daysToNotify)} ngày (Hạn ${deadlineStr})`
            : daysToNotify === 0
              ? `Hôm nay là hạn báo NCC (${deadlineStr})`
              : `Còn ${daysToNotify} ngày báo NCC (Hạn ${deadlineStr})`;
      }
    }
    const statusLabel =
      item.quantity <= 0 || item.itemStatus === 'out_of_stock' ? 'Hết' : 'Đang KD';
    return [
      idx + 1,
      item.supplierSystemName || '—',
      item.productCode,
      item.barcode || '',
      item.productName || '—',
      item.unit || '—',
      item.quantity,
      statusLabel,
      item.mfgDate ? formatViDate(item.mfgDate) : '',
      item.expDate ? formatViDate(item.expDate) : '',
      item.returnPolicy || '',
      noticeStatus,
      item.note || '',
      extractShortStaffName(item.ptCode),
    ];
  });
  const fileName = `kiem-soat-hsd-${formatYmd(new Date())}.xlsx`;
  saveSheetJsWorkbook(
    [
      {
        name: 'Kiểm soát HSD',
        aoa: [header, ...rows],
        colWidths: [6, 22, 16, 18, 30, 10, 12, 18, 14, 14, 24, 30, 24, 16],
      },
    ],
    fileName
  );
  return fileName;
}

// ============================================================================
// Returns: Import Template + Export via SheetJS
// ============================================================================
export async function downloadReturnTemplate(
  shortStaffNames: string[] = []
): Promise<string> {
  const header = [
    'STT',
    'Người PT',
    'Tên NCC HT',
    'Hàng đổi trả',
    'Hình thức',
    'Tiến độ & Ngày xử lý',
    'Ngày báo',
  ];
  const sampleStaff = extractShortStaffName(shortStaffNames[0] || '') || 'Minh';
  const todayVi = formatViDate(formatYmd(new Date()));
  const sampleRows: Array<Array<string | number>> = [
    [
      1,
      sampleStaff,
      'NCC_DUOC_A',
      'Canxi D3 x 5 hộp (HSD 08/2026)',
      'Thu hồi trực tiếp tại CH',
      'Đang xử lý',
      todayVi,
    ],
    [
      2,
      sampleStaff,
      'NCC_DUOC_B',
      'Vitamin C x 2 hộp (HSD 09/2026)',
      'Đổi hàng date mới 1:1',
      `Đã xử lý - ${todayVi}`,
      todayVi,
    ],
  ];
  const fileName = 'Mau_CapNhatDoiTra.xlsx';
  saveSheetJsWorkbook(
    [
      {
        name: 'Đổi trả hàng hóa',
        aoa: [header, ...sampleRows],
        colWidths: [6, 16, 22, 34, 24, 24, 14],
      },
    ],
    fileName
  );
  return fileName;
}

export async function exportReturnsToExcel(
  items: ReturnRecordItem[],
  _orientation: ExportOrientation = 'landscape'
): Promise<string> {
  const header = [
    'STT',
    'Người PT',
    'Tên NCC HT',
    'Hàng đổi trả',
    'Hình thức',
    'Chính sách đổi trả',
    'Tiến độ',
    'Ngày xử lý',
    'Báo đổi trả',
    'Cập nhật cuối',
  ];
  const rows = items.map((item, idx) => [
    idx + 1,
    extractShortStaffName(item.ptCode),
    item.supplierSystemName,
    item.productSummary,
    item.returnMethod,
    item.returnPolicy || '',
    item.progress === 'completed' ? 'Đã xử lý' : 'Đang xử lý',
    item.completedDate ? formatViDate(item.completedDate) : '',
    item.reportedDate ? formatViDate(item.reportedDate) : '',
    item.lastUpdateNote || '',
  ]);
  const fileName = `doi-tra-hang-hoa-${formatYmd(new Date())}.xlsx`;
  saveSheetJsWorkbook(
    [
      {
        name: 'Đổi trả hàng hóa',
        aoa: [header, ...rows],
        colWidths: [6, 16, 22, 34, 24, 28, 16, 14, 14, 30],
      },
    ],
    fileName
  );
  return fileName;
}

// ============================================================================
// Promotions: Minimal Template + SheetJS Export
// ============================================================================
export async function downloadPromotionTemplate(
  shortStaffNames: string[] = []
): Promise<string> {
  const header = [
    'STT',
    'Mã hàng',
    'Tên hàng',
    'HSD',
    'Số lượng',
    'Tỷ lệ KM',
    'Người PT',
  ];
  const sampleStaff = extractShortStaffName(shortStaffNames[0] || '') || 'Minh';
  const sampleRows: Array<Array<string | number>> = [
    [1, 'SP001', 'Sữa tươi tiệt trùng 1L', '31/12/2026', 12, 20, sampleStaff],
    [2, 'SP002', 'Nước khoáng thiên nhiên 500ml', '31/12/2026', 24, 'Mua 1 tặng 1', sampleStaff],
  ];
  const fileName = 'Mau_KhuyenMai.xlsx';
  saveSheetJsWorkbook(
    [
      {
        name: 'Khuyến mãi',
        aoa: [header, ...sampleRows],
        colWidths: [8, 18, 30, 16, 14, 18, 18],
      },
    ],
    fileName
  );
  return fileName;
}

export async function exportPromotionsToExcel(
  items: PromotionItem[],
  _orientation: ExportOrientation = 'landscape'
): Promise<string> {
  const header = [
    'STT',
    'Mã hàng',
    'Mã vạch',
    'Tên hàng',
    'Biểu tượng B',
    'ĐVT',
    'HSD',
    'Số lượng',
    'Tỷ lệ KM',
    'Giá bán',
    'Giá KM',
    'Người PT',
    'Trạng thái',
  ];
  const rows = items.map((item, idx) => [
    idx + 1,
    item.productCode,
    item.barcode,
    item.productName,
    item.hasBBadge ? 'B' : '',
    item.unit,
    item.expDate ? formatViDate(item.expDate) : '',
    item.quantity,
    isBuyOneGetOneRate(item.discountRate) ? 'Mua 1 tặng 1' : item.discountRate,
    item.regularPrice,
    item.promoPrice,
    extractShortStaffName(item.ptCode),
    item.status === 'active'
      ? 'Đang áp dụng'
      : item.status === 'scheduled'
        ? 'Sắp diễn ra'
        : 'Đã kết thúc',
  ]);
  const fileName = `khuyen-mai-${formatYmd(new Date())}.xlsx`;
  saveSheetJsWorkbook(
    [
      {
        name: 'Khuyến mãi',
        aoa: [header, ...rows],
        colWidths: [6, 16, 18, 30, 12, 10, 14, 12, 16, 14, 14, 16, 16],
      },
    ],
    fileName
  );
  return fileName;
}

// ============================================================================
// Promo Proposals (Đề xuất CTKM): Official ExcelJS Export
// ============================================================================
export async function exportPromoProposalsToExcel(
  items: PromoProposalItem[],
  periodLabel = 'Tất cả'
): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Vận Hành TPCN';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Đề xuất CTKM', {
    views: [{ state: 'frozen', ySplit: 4 }],
    pageSetup: {
      paperSize: 9, // A4
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
    },
  });

  sheet.columns = [
    { key: 'stt', width: 6 },
    { key: 'nv', width: 13 },
    { key: 'productCode', width: 15 },
    { key: 'barcode', width: 17 },
    { key: 'productName', width: 34 },
    { key: 'unit', width: 9 },
    { key: 'quantity', width: 11 },
    { key: 'expDate', width: 14 },
    { key: 'oldRate', width: 16 },
    { key: 'newRate', width: 16 },
    { key: 'regularPrice', width: 14 },
    { key: 'promoPrice', width: 14 },
    { key: 'totalRegularPrice', width: 16 },
    { key: 'totalPromoPrice', width: 16 },
    { key: 'reason', width: 32 },
  ];

  // Title banner
  sheet.mergeCells('A1:O1');
  const titleCell = sheet.getCell('A1');
  titleCell.value = 'BẢNG ĐỀ XUẤT CHƯƠNG TRÌNH KHUYẾN MÃI (CTKM)';
  titleCell.font = { name: 'Roboto', size: 14, bold: true, color: { argb: 'FF0F172A' } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
  sheet.getRow(1).height = 28;

  // Subtitle metadata
  sheet.mergeCells('A2:O2');
  const subCell = sheet.getCell('A2');
  subCell.value = `Thời gian lọc: ${periodLabel}   |   Ngày xuất: ${formatViDate(formatYmd(new Date()))}   |   Số dòng: ${items.length}`;
  subCell.font = { name: 'Roboto', size: 10, italic: true, color: { argb: 'FF475569' } };
  subCell.alignment = { vertical: 'middle', horizontal: 'center' };
  sheet.getRow(2).height = 20;

  sheet.getRow(3).height = 8;

  const headers = [
    'STT',
    'NV',
    'Mã hàng',
    'Mã vạch',
    'Tên hàng',
    'ĐVT',
    'Số lượng',
    'Hạn sử dụng',
    'Tỷ lệ cũ',
    'Tỷ lệ mới',
    'Giá bán',
    'Giá KM',
    'Tổng giá bán',
    'Tổng giá KM',
    'Lý do chạy CTKM',
  ];

  const headerRow = sheet.getRow(4);
  headerRow.values = headers;
  headerRow.height = 30;
  headerRow.eachCell((cell) => {
    cell.font = { name: 'Roboto', size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0369A1' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF0284C7' } },
      left: { style: 'thin', color: { argb: 'FF0284C7' } },
      bottom: { style: 'thin', color: { argb: 'FF0284C7' } },
      right: { style: 'thin', color: { argb: 'FF0284C7' } },
    };
  });

  let sumQty = 0;
  let sumTotalRegular = 0;
  let sumTotalPromo = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const displayName = formatProposalProductName(
      item.productName,
      item.isParallelPromo
    );
    const shortStaff = extractShortStaffName(item.staffShortName, item.staffEmail);

    sumQty += item.quantity;
    sumTotalRegular += item.totalRegularPrice;
    sumTotalPromo += item.totalPromoPrice;

    const row = sheet.addRow({
      stt: i + 1,
      nv: shortStaff,
      productCode: item.productCode,
      barcode: item.barcode || '',
      productName: displayName,
      unit: item.unit,
      quantity: item.quantity,
      expDate: item.expDate ? formatViDate(item.expDate) : '',
      oldRate: item.isOldBuyOneGetOne
        ? 'Mua 1 tặng 1'
        : (Number(item.oldDiscountRate) || 0) / 100,
      newRate: item.isBuyOneGetOne
        ? 'Mua 1 tặng 1'
        : (Number(item.newDiscountRate) || 0) / 100,
      regularPrice: item.regularPrice,
      promoPrice: item.promoPrice,
      totalRegularPrice: item.totalRegularPrice,
      totalPromoPrice: item.totalPromoPrice,
      reason: item.reason,
    });

    const nameLines = Math.max(1, Math.ceil(displayName.length / 30));
    const reasonLines = Math.max(1, Math.ceil((item.reason || '').length / 28));
    row.height = Math.max(24, Math.max(nameLines, reasonLines) * 16 + 8);

    row.eachCell((cell, colNumber) => {
      cell.font = { name: 'Roboto', size: 10.5, color: { argb: 'FF0F172A' } };
      let horizontal: 'center' | 'left' | 'right' = 'left';
      if ([1, 2, 3, 4, 6, 8].includes(colNumber)) horizontal = 'center';
      if ([7, 9, 10, 11, 12, 13, 14].includes(colNumber)) horizontal = 'right';
      if (colNumber === 9 && item.isOldBuyOneGetOne) horizontal = 'center';
      if (colNumber === 10 && item.isBuyOneGetOne) horizontal = 'center';

      cell.alignment = { vertical: 'middle', horizontal, wrapText: true };
      if (colNumber === 7 || colNumber >= 11 && colNumber <= 14) {
        cell.numFmt = '#,##0';
      } else if (
        (colNumber === 9 || colNumber === 10) &&
        typeof cell.value === 'number'
      ) {
        cell.numFmt = '0.##%';
      }

      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };

      if (i % 2 === 1) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF8FAFC' },
        };
      }
    });
  }

  // Summary Total Footer Row
  const totalRow = sheet.addRow({
    stt: '',
    nv: '',
    productCode: '',
    barcode: '',
    productName: 'TỔNG CỘNG',
    unit: '',
    quantity: sumQty,
    expDate: '',
    oldRate: '',
    newRate: '',
    regularPrice: '',
    promoPrice: '',
    totalRegularPrice: sumTotalRegular,
    totalPromoPrice: sumTotalPromo,
    reason: '',
  });
  totalRow.height = 26;
  totalRow.eachCell((cell, colNumber) => {
    cell.font = { name: 'Roboto', size: 10.5, bold: true, color: { argb: 'FF0F172A' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFE0F2FE' },
    };
    cell.alignment = {
      vertical: 'middle',
      horizontal: [7, 13, 14].includes(colNumber)
        ? 'right'
        : colNumber === 5
          ? 'left'
          : 'center',
    };
    if ([7, 13, 14].includes(colNumber)) {
      cell.numFmt = '#,##0';
    }
    cell.border = {
      top: { style: 'medium', color: { argb: 'FF0369A1' } },
      left: { style: 'thin', color: { argb: 'FF94A3B8' } },
      bottom: { style: 'medium', color: { argb: 'FF0369A1' } },
      right: { style: 'thin', color: { argb: 'FF94A3B8' } },
    };
  });

  const fileName = `de-xuat-ctkm-chinh-thuc-${formatYmd(new Date())}.xlsx`;
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerBlobDownload(blob, fileName);
  return fileName;
}

export async function exportLuckyWheelResultsToExcel(
  results: LuckyWheelResult[],
  topicLabel = 'Tất cả chủ đề'
): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Cửa hàng Mini';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('KetQuaVongQuay', {
    views: [{ state: 'frozen', ySplit: 4 }],
  });

  sheet.columns = [
    { key: 'stt', width: 7 },
    { key: 'spunAt', width: 20 },
    { key: 'topicTitle', width: 28 },
    { key: 'spinnerName', width: 22 },
    { key: 'spinnerDepartment', width: 18 },
    { key: 'spinnerEmail', width: 28 },
    { key: 'prizeName', width: 28 },
  ];

  sheet.mergeCells('A1:G1');
  const titleCell = sheet.getCell('A1');
  titleCell.value = 'KẾT QUẢ VÒNG QUAY MAY MẮN';
  titleCell.font = { name: 'Roboto', size: 14, bold: true, color: { argb: 'FF0F172A' } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
  sheet.getRow(1).height = 28;

  sheet.mergeCells('A2:G2');
  const subCell = sheet.getCell('A2');
  subCell.value = `Chủ đề: ${topicLabel}   |   Ngày xuất: ${formatViDate(formatYmd(new Date()))}   |   Tổng lượt quay: ${results.length}`;
  subCell.font = { name: 'Roboto', size: 10, italic: true, color: { argb: 'FF475569' } };
  subCell.alignment = { vertical: 'middle', horizontal: 'center' };
  sheet.getRow(2).height = 20;

  sheet.getRow(3).height = 8;

  const headerRow = sheet.getRow(4);
  headerRow.values = [
    'STT',
    'Thời gian quay',
    'Chủ đề',
    'Nhân sự quay',
    'Bộ phận / Chức vụ',
    'Email',
    'Phần thưởng trúng',
  ];
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.font = { name: 'Roboto', size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0369A1' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF0284C7' } },
      left: { style: 'thin', color: { argb: 'FF0284C7' } },
      bottom: { style: 'thin', color: { argb: 'FF0284C7' } },
      right: { style: 'thin', color: { argb: 'FF0284C7' } },
    };
  });

  results.forEach((item, index) => {
    const row = sheet.addRow({
      stt: index + 1,
      spunAt: formatDateTime(item.spunAt),
      topicTitle: item.topicTitle,
      spinnerName: item.spinnerName,
      spinnerDepartment: item.spinnerDepartment || 'Nhân viên',
      spinnerEmail: item.spinnerEmail,
      prizeName: item.prizeName,
    });
    row.height = 24;
    row.eachCell((cell, colNumber) => {
      cell.font = {
        name: 'Roboto',
        size: 10.5,
        bold: colNumber === 7,
        color: { argb: 'FF0F172A' },
      };
      cell.alignment = {
        vertical: 'middle',
        horizontal: colNumber === 1 || colNumber === 2 ? 'center' : 'left',
        wrapText: true,
      };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
      if (index % 2 === 1) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF8FAFC' },
        };
      }
    });
  });

  const fileName = `vong-quay-may-man-${formatYmd(new Date())}.xlsx`;
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerBlobDownload(blob, fileName);
  return fileName;
}


