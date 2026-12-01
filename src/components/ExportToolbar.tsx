import { FileSpreadsheet, FileText, Image as ImageIcon, Monitor, Smartphone } from 'lucide-react';
import type { ExportOrientation } from '../lib/media';

interface ExportToolbarProps {
  orientation: ExportOrientation;
  onChangeOrientation: (next: ExportOrientation) => void;
  onExportPng?: () => void;
  onExportPdf?: () => void;
  onExportExcel?: () => void;
  onExportCsv?: () => void;
  busy?: boolean;
  disabled?: boolean;
  compact?: boolean;
  showOrientation?: boolean;
}

export function ExportToolbar({
  orientation,
  onChangeOrientation,
  onExportPng,
  onExportPdf,
  onExportExcel,
  onExportCsv,
  busy = false,
  disabled = false,
  compact = false,
  showOrientation,
}: ExportToolbarProps) {
  const hasAnyButton = Boolean(onExportPng || onExportPdf || onExportExcel || onExportCsv);
  if (!hasAnyButton) return null;

  const isDisabled = busy || disabled;
  const shouldShowOrientation =
    showOrientation !== undefined ? showOrientation : Boolean(onExportPng || onExportPdf);

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      {shouldShowOrientation && (
        <div
          className="inline-flex p-0.5 rounded-lg bg-slate-100 border border-slate-200"
          role="group"
          aria-label="Hướng xuất tệp"
        >
          <button
            type="button"
            onClick={() => onChangeOrientation('landscape')}
            title="Xuất khổ ngang (Máy tính / In ngang)"
            className={`min-h-[36px] px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
              orientation === 'landscape'
                ? 'bg-white text-slate-900 shadow-2xs font-semibold'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Monitor className="h-3.5 w-3.5" />
            <span>Ngang</span>
          </button>
          <button
            type="button"
            onClick={() => onChangeOrientation('portrait')}
            title="Xuất khổ dọc (Điện thoại / In dọc)"
            className={`min-h-[36px] px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
              orientation === 'portrait'
                ? 'bg-white text-slate-900 shadow-2xs font-semibold'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Smartphone className="h-3.5 w-3.5" />
            <span>Dọc</span>
          </button>
        </div>
      )}

      {onExportPng && (
        <button
          type="button"
          onClick={onExportPng}
          disabled={isDisabled}
          className="min-h-[40px] px-3 py-2 rounded-lg border border-sky-300 bg-sky-50 text-sm font-medium text-sky-900 hover:bg-sky-100 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
        >
          <ImageIcon className="h-4 w-4 text-sky-700 shrink-0" />
          <span>{busy ? 'Đang xử lý...' : compact ? 'Ảnh' : 'Xuất ảnh'}</span>
        </button>
      )}

      {onExportPdf && (
        <button
          type="button"
          onClick={onExportPdf}
          disabled={isDisabled}
          className="min-h-[40px] px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
        >
          <FileText className="h-4 w-4 text-rose-600 shrink-0" />
          <span>{busy ? '...' : compact ? 'PDF' : 'Xuất PDF'}</span>
        </button>
      )}

      {onExportExcel && (
        <button
          type="button"
          onClick={onExportExcel}
          disabled={isDisabled}
          className="min-h-[40px] px-3 py-2 rounded-lg border border-emerald-300 bg-emerald-50 text-sm font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
        >
          <FileSpreadsheet className="h-4 w-4 shrink-0" />
          <span>{busy ? '...' : compact ? 'Excel' : 'Xuất Excel'}</span>
        </button>
      )}

      {onExportCsv && (
        <button
          type="button"
          onClick={onExportCsv}
          disabled={isDisabled}
          className="min-h-[40px] px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
        >
          <FileText className="h-4 w-4 text-slate-600 shrink-0" />
          <span>{busy ? '...' : 'CSV'}</span>
        </button>
      )}
    </div>
  );
}
