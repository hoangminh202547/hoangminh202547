import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Download,
  FileText,
  Image as ImageIcon,
  Monitor,
  Share2,
  Smartphone,
  X,
} from 'lucide-react';
import {
  renderTableToImageBlob,
  renderTableToPdfPagesAndBlob,
  shareOrDownloadBlob,
  triggerBlobDownload,
  type RenderedImageResult,
  type RenderedPdfResult,
  type StructuredExportSpec,
} from '../lib/exportEngine';
import type { ExportOrientation } from '../lib/media';

export type ExportPreviewMode = 'image' | 'pdf';

interface ExportPreviewModalProps {
  open: boolean;
  mode: ExportPreviewMode;
  spec: StructuredExportSpec | null;
  initialOrientation?: ExportOrientation;
  onClose: () => void;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onExportCompleted?: (fileName: string, rowCount: number, mode: ExportPreviewMode) => void;
}

export function ExportPreviewModal({
  open,
  mode,
  spec,
  initialOrientation = 'landscape',
  onClose,
  onNotify,
  onExportCompleted,
}: ExportPreviewModalProps) {
  const [orientation, setOrientation] = useState<ExportOrientation>(initialOrientation);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [imageResult, setImageResult] = useState<RenderedImageResult | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string>('');
  const [pdfResult, setPdfResult] = useState<RenderedPdfResult | null>(null);

  useEffect(() => {
    if (open) {
      setOrientation(initialOrientation);
    }
  }, [open, initialOrientation]);

  useEffect(() => {
    if (!open || !spec) return;
    let cancelled = false;
    let localUrl = '';

    const run = async () => {
      setRendering(true);
      setRenderError(null);
      setImageResult(null);
      setPdfResult(null);
      setImagePreviewUrl('');

      try {
        if (mode === 'image') {
          const res = await renderTableToImageBlob(spec, orientation);
          if (cancelled) return;
          localUrl = URL.createObjectURL(res.blob);
          setImageResult(res);
          setImagePreviewUrl(localUrl);
        } else {
          const res = await renderTableToPdfPagesAndBlob(spec, orientation);
          if (cancelled) return;
          setPdfResult(res);
        }
      } catch (err) {
        if (!cancelled) {
          setRenderError(
            err instanceof Error
              ? err.message
              : 'Không thể kết xuất bản xem trước. Vui lòng thử lọc bớt dữ liệu.'
          );
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    };

    void run();

    return () => {
      cancelled = true;
      if (localUrl) {
        window.setTimeout(() => URL.revokeObjectURL(localUrl), 1000);
      }
    };
  }, [open, spec, mode, orientation]);

  if (!open || !spec) return null;

  const activeBlob = mode === 'image' ? imageResult?.blob : pdfResult?.blob;
  const activeFileName =
    mode === 'image' ? imageResult?.fileName : pdfResult?.fileName;

  const handleDownload = () => {
    if (!activeBlob || !activeFileName) return;
    triggerBlobDownload(activeBlob, activeFileName);
    onNotify(
      'success',
      `Đã tải ${mode === 'image' ? 'ảnh' : 'file PDF'} ${activeFileName} (${spec.rows.length} dòng).`
    );
    onExportCompleted?.(activeFileName, spec.rows.length, mode);
  };

  const handleShare = async () => {
    if (!activeBlob || !activeFileName) return;
    const outcome = await shareOrDownloadBlob(
      activeBlob,
      activeFileName,
      spec.title,
      spec.subtitle
    );
    if (outcome === 'aborted') return;
    if (outcome === 'downloaded') {
      onNotify(
        'info',
        'Trình duyệt hiện tại không hỗ trợ chia sẻ trực tiếp, đã tải tệp về máy.'
      );
    } else {
      onNotify('success', `Đã chia sẻ ${activeFileName}.`);
    }
    onExportCompleted?.(activeFileName, spec.rows.length, mode);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/65 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-preview-modal-title"
    >
      <div className="w-full sm:max-w-5xl bg-white border border-slate-200 rounded-t-2xl sm:rounded-2xl max-h-[94vh] flex flex-col overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              {mode === 'image' ? (
                <ImageIcon className="h-5 w-5 text-sky-700 shrink-0" />
              ) : (
                <FileText className="h-5 w-5 text-rose-600 shrink-0" />
              )}
              <h3
                id="export-preview-modal-title"
                className="text-base sm:text-lg font-bold text-slate-900 truncate"
              >
                {mode === 'image' ? 'Xem trước ảnh xuất' : 'Xem trước PDF (A4 phân trang)'}
              </h3>
            </div>
            <p className="text-xs text-slate-500 mt-0.5 truncate">
              {spec.title} · {spec.rows.length.toLocaleString('vi-VN')} dòng dữ liệu
              {mode === 'image' && imageResult
                ? ` · ${imageResult.mimeType === 'image/jpeg' ? 'JPEG' : 'PNG'} (${imageResult.width}×${imageResult.height}px)`
                : mode === 'pdf' && pdfResult
                  ? ` · ${pdfResult.pageCount} trang A4`
                  : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] min-w-[40px] rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 flex items-center justify-center shrink-0"
            aria-label="Đóng"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Layout Switcher Toolbar */}
        <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex p-1 bg-slate-200/75 rounded-lg">
            <button
              type="button"
              onClick={() => setOrientation('landscape')}
              className={`min-h-[36px] px-3 py-1.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                orientation === 'landscape'
                  ? 'bg-white text-slate-900 shadow-xs font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Monitor className="h-3.5 w-3.5" />
              <span>{mode === 'image' ? 'Khổ ngang (Bảng rộng)' : 'A4 Ngang'}</span>
            </button>
            <button
              type="button"
              onClick={() => setOrientation('portrait')}
              className={`min-h-[36px] px-3 py-1.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                orientation === 'portrait'
                  ? 'bg-white text-slate-900 shadow-xs font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Smartphone className="h-3.5 w-3.5" />
              <span>{mode === 'image' ? 'Khổ dọc (Thẻ di động)' : 'A4 Dọc'}</span>
            </button>
          </div>

          <span className="text-xs text-slate-500">
            {mode === 'image'
              ? orientation === 'portrait'
                ? 'Tối ưu gửi qua Zalo / Messenger trên điện thoại'
                : 'Hiển thị đầy đủ cột cho máy tính & in ấn'
              : 'Tự động lặp lại tiêu đề bảng ở mỗi trang A4'}
          </span>
        </div>

        {/* Preview Canvas Container */}
        <div className="flex-1 overflow-auto p-4 sm:p-6 bg-slate-100 flex flex-col items-center">
          {rendering ? (
            <div className="py-20 text-sm font-medium text-slate-500">
              {mode === 'image'
                ? 'Đang dựng ảnh Canvas 2D độ nét cao...'
                : 'Đang phân trang và kết xuất tài liệu PDF A4...'}
            </div>
          ) : renderError ? (
            <div className="my-12 max-w-lg rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 flex items-start gap-3">
              <AlertCircle className="h-5 w-5 text-red-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Không thể xuất tệp</p>
                <p className="mt-1">{renderError}</p>
              </div>
            </div>
          ) : mode === 'image' && imagePreviewUrl ? (
            <img
              src={imagePreviewUrl}
              alt="Xem trước ảnh báo cáo"
              className={`rounded-lg border border-slate-200 bg-white shadow-sm ${
                orientation === 'portrait' ? 'max-w-[460px] w-full' : 'max-w-full h-auto'
              }`}
            />
          ) : mode === 'pdf' && pdfResult && pdfResult.pagePreviews.length > 0 ? (
            <div className="w-full max-w-4xl space-y-5">
              {pdfResult.pagePreviews.map((dataUrl, idx) => (
                <div key={idx} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-semibold text-slate-500 px-1">
                    <span>
                      Trang {idx + 1} / {pdfResult.pageCount}
                    </span>
                    <span className="font-mono">
                      A4 {orientation === 'landscape' ? 'Ngang' : 'Dọc'}
                    </span>
                  </div>
                  <img
                    src={dataUrl}
                    alt={`Trang PDF ${idx + 1}`}
                    className="w-full h-auto rounded-lg border border-slate-300 bg-white shadow-sm"
                  />
                </div>
              ))}
            </div>
          ) : (
            <div className="py-20 text-sm text-slate-500">Không có dữ liệu xem trước.</div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3.5 border-t border-slate-200 bg-white flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[42px] px-4 py-2 rounded-lg border border-slate-300 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            Đóng
          </button>
          <button
            type="button"
            onClick={() => void handleShare()}
            disabled={!activeBlob || rendering}
            className="min-h-[42px] px-4 py-2 rounded-lg border border-sky-200 bg-sky-50 text-sm font-medium text-sky-800 hover:bg-sky-100 disabled:opacity-50 inline-flex items-center justify-center gap-2"
          >
            <Share2 className="h-4 w-4" />
            <span>{mode === 'image' ? 'Chia sẻ ảnh' : 'Chia sẻ PDF'}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            disabled={!activeBlob || rendering}
            className="min-h-[42px] px-5 py-2 rounded-lg bg-sky-700 text-white text-sm font-medium hover:bg-sky-800 disabled:opacity-50 inline-flex items-center justify-center gap-2"
          >
            <Download className="h-4 w-4" />
            <span>{mode === 'image' ? 'Tải ảnh về máy' : 'Tải file .pdf'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
