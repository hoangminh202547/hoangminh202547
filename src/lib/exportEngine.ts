import { jsPDF } from 'jspdf';
import type { ExportOrientation } from './media';

export type ExportBadgeTone = 'emerald' | 'amber' | 'red' | 'blue' | 'slate';

export interface ExportCellBadge {
  label: string;
  tone: ExportBadgeTone;
}

export interface ExportRichCell {
  text: string;
  subText?: string;
  badge?: ExportCellBadge;
  strikethrough?: boolean;
  textTone?: 'default' | 'danger' | 'warn' | 'success' | 'muted';
}

export interface ExportTableColumn {
  header: string;
  width: number;
  align?: 'left' | 'right' | 'center';
}

export interface ExportRowMeta {
  tone?: 'default' | 'alert' | 'warn' | 'muted';
  strikethrough?: boolean;
  badge?: ExportCellBadge;
  mobileTitle?: string;
}

export interface ExportTableRow {
  cells: Array<string | number | ExportRichCell>;
  meta?: ExportRowMeta;
}

export interface ExportSummaryChip {
  label: string;
  value: string;
  tone?: ExportBadgeTone;
}

export interface StructuredExportSpec {
  title: string;
  subtitle: string;
  fileBaseName: string;
  summaryChips?: ExportSummaryChip[];
  columns: ExportTableColumn[];
  rows: ExportTableRow[];
  footerNote?: string;
}

const MAX_CANVAS_SIDE = 8192;
const MAX_CANVAS_AREA = 15_000_000;
const BRAND_ACCENT = '#0369A1';
const FONT_FAMILY = '"Roboto", sans-serif';

const BADGE_PALETTE: Record<
  ExportBadgeTone,
  { bg: string; border: string; text: string }
> = {
  emerald: { bg: '#ECFDF5', border: '#A7F3D0', text: '#047857' },
  amber: { bg: '#FFFBEB', border: '#FDE68A', text: '#B45309' },
  red: { bg: '#FEF2F2', border: '#FECACA', text: '#B91C1C' },
  blue: { bg: '#EFF6FF', border: '#BFDBFE', text: '#0369A1' },
  slate: { bg: '#F1F5F9', border: '#CBD5E1', text: '#334155' },
};

const TEXT_TONE_COLOR: Record<NonNullable<ExportRichCell['textTone']>, string> = {
  default: '#0F172A',
  danger: '#B91C1C',
  warn: '#B45309',
  success: '#047857',
  muted: '#64748B',
};

function formatExportTimestamp(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  return `${hh}:${mm} · ${dd}/${mo}/${yyyy}`;
}

export function formatIsoDateStamp(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mo}-${dd}`;
}

function normalizeCell(cell: string | number | ExportRichCell): ExportRichCell {
  if (cell !== null && typeof cell === 'object') {
    return {
      text: String(cell.text ?? '').trim() || '—',
      subText: cell.subText ? String(cell.subText).trim() : undefined,
      badge: cell.badge,
      strikethrough: Boolean(cell.strikethrough),
      textTone: cell.textTone || 'default',
    };
  }
  const str = String(cell ?? '').trim();
  return {
    text: str === '' ? '—' : str,
    textTone: 'default',
  };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const raw = String(text ?? '').trim();
  if (!raw) return ['—'];
  const effectiveMax = Math.max(24, maxWidth);
  const paragraphs = raw.split(/\r?\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      if (paragraphs.length > 1) lines.push('');
      continue;
    }
    let currentLine = '';
    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (ctx.measureText(candidate).width <= effectiveMax) {
        currentLine = candidate;
      } else {
        if (currentLine) {
          lines.push(currentLine);
          currentLine = '';
        }
        if (ctx.measureText(word).width <= effectiveMax) {
          currentLine = word;
        } else {
          let chunk = '';
          for (const ch of word) {
            if (ctx.measureText(chunk + ch).width > effectiveMax && chunk) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          currentLine = chunk;
        }
      }
    }
    if (currentLine) lines.push(currentLine);
  }
  return lines.length > 0 ? lines : ['—'];
}

function computeSafeScale(logicalW: number, logicalH: number, maxScale = 2): number {
  const maxBySide = Math.min(MAX_CANVAS_SIDE / logicalW, MAX_CANVAS_SIDE / logicalH);
  const maxByArea = Math.sqrt(MAX_CANVAS_AREA / (logicalW * logicalH));
  const scale = Math.min(maxScale, maxBySide, maxByArea);
  return Math.floor(scale * 100) / 100;
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  badge: ExportCellBadge,
  maxWidth: number
): { width: number; height: number } {
  ctx.font = `700 10.5px ${FONT_FAMILY}`;
  const palette = BADGE_PALETTE[badge.tone] || BADGE_PALETTE.slate;
  const padX = 7;
  const h = 19;
  const textW = ctx.measureText(badge.label).width;
  const w = Math.min(maxWidth, Math.ceil(textW + padX * 2));

  drawRoundedRect(ctx, x, y, w, h, 5);
  ctx.fillStyle = palette.bg;
  ctx.fill();
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = palette.text;
  ctx.textAlign = 'left';
  ctx.fillText(badge.label, x + padX, y + 13, Math.max(20, w - padX * 2));
  return { width: w, height: h };
}

function drawHeaderBlock(
  ctx: CanvasRenderingContext2D,
  params: {
    x: number;
    y: number;
    width: number;
    title: string;
    subtitle: string;
    exportedAt: string;
    summaryChips?: ExportSummaryChip[];
    compact?: boolean;
    pageBadge?: string;
  }
): number {
  const {
    x,
    y,
    width,
    title,
    subtitle,
    exportedAt,
    summaryChips = [],
    compact = false,
    pageBadge,
  } = params;

  const padX = 16;
  const padTop = compact ? 12 : 15;
  const innerW = width - padX * 2 - 6;

  ctx.font = `700 ${compact ? 15 : 19}px ${FONT_FAMILY}`;
  const titleLines = wrapTextLines(ctx, title, innerW - 180);

  ctx.font = `400 ${compact ? 11.5 : 12.5}px ${FONT_FAMILY}`;
  const subtitleLines = subtitle ? wrapTextLines(ctx, subtitle, innerW - 10) : [];

  // Chips layout
  let chipRows = 0;
  const chipRects: Array<{
    chip: ExportSummaryChip;
    rx: number;
    ry: number;
    rw: number;
    rh: number;
  }> = [];
  if (!compact && summaryChips.length > 0) {
    let cx = x + padX + 4;
    let cy = 0;
    const chipH = 24;
    const chipGapX = 8;
    const chipGapY = 6;
    chipRows = 1;
    ctx.font = `600 11.5px ${FONT_FAMILY}`;
    for (const chip of summaryChips) {
      const labelTxt = `${chip.label}: ${chip.value}`;
      const cw = Math.min(innerW, Math.ceil(ctx.measureText(labelTxt).width + 20));
      if (cx > x + padX + 4 && cx + cw > x + width - padX) {
        cx = x + padX + 4;
        cy += chipH + chipGapY;
        chipRows += 1;
      }
      chipRects.push({ chip, rx: cx, ry: cy, rw: cw, rh: chipH });
      cx += cw + chipGapX;
    }
  }

  const titleLineH = compact ? 20 : 24;
  const subLineH = compact ? 15 : 17;
  const chipsBlockH =
    chipRows > 0 ? chipRows * 24 + (chipRows - 1) * 6 + 10 : 0;
  const blockH =
    padTop +
    titleLines.length * titleLineH +
    (subtitleLines.length > 0 ? 4 + subtitleLines.length * subLineH : 0) +
    chipsBlockH +
    (compact ? 10 : 14);

  // Outer card background
  drawRoundedRect(ctx, x, y, width, blockH, 10);
  ctx.fillStyle = '#F8FAFC';
  ctx.fill();
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 1;
  ctx.stroke();

  // #0369A1 left accent bar
  drawRoundedRect(ctx, x, y, 6, blockH, 4);
  ctx.fillStyle = BRAND_ACCENT;
  ctx.fill();

  // Right timestamp + optional page badge
  ctx.textAlign = 'right';
  ctx.fillStyle = '#475569';
  ctx.font = `500 11px ${FONT_FAMILY}`;
  ctx.fillText(`Xuất lúc: ${exportedAt}`, x + width - padX, y + padTop + 13);
  if (pageBadge) {
    ctx.fillStyle = BRAND_ACCENT;
    ctx.font = `700 11px ${FONT_FAMILY}`;
    ctx.fillText(pageBadge, x + width - padX, y + padTop + 29);
  }

  // Title
  ctx.textAlign = 'left';
  ctx.fillStyle = '#0F172A';
  ctx.font = `700 ${compact ? 15 : 19}px ${FONT_FAMILY}`;
  let curY = y + padTop + (compact ? 15 : 18);
  for (const tl of titleLines) {
    ctx.fillText(tl, x + padX + 4, curY);
    curY += titleLineH;
  }

  // Subtitle
  if (subtitleLines.length > 0) {
    curY += 2;
    ctx.fillStyle = '#475569';
    ctx.font = `400 ${compact ? 11.5 : 12.5}px ${FONT_FAMILY}`;
    for (const sl of subtitleLines) {
      ctx.fillText(sl, x + padX + 4, curY);
      curY += subLineH;
    }
  }

  // Chips
  if (chipRects.length > 0) {
    const chipsTop = curY + 4;
    for (const cr of chipRects) {
      const palette = BADGE_PALETTE[cr.chip.tone || 'blue'];
      drawRoundedRect(ctx, cr.rx, chipsTop + cr.ry, cr.rw, cr.rh, 6);
      ctx.fillStyle = palette.bg;
      ctx.fill();
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = palette.text;
      ctx.font = `600 11.5px ${FONT_FAMILY}`;
      ctx.textAlign = 'left';
      ctx.fillText(`${cr.chip.label}: ${cr.chip.value}`, cr.rx + 10, chipsTop + cr.ry + 16);
    }
  }

  return blockH;
}

interface MeasuredCell {
  raw: ExportRichCell;
  mainLines: string[];
  subLines: string[];
  hasBadge: boolean;
  height: number;
}

interface MeasuredTableRow {
  row: ExportTableRow;
  cells: MeasuredCell[];
  height: number;
}

function measureTableRows(
  ctx: CanvasRenderingContext2D,
  columns: ExportTableColumn[],
  rows: ExportTableRow[],
  scaleX: number,
  cellPadX: number,
  cellPadY: number,
  mainFontSize: number,
  subFontSize: number
): MeasuredTableRow[] {
  const mainLineH = Math.round(mainFontSize * 1.38);
  const subLineH = Math.round(subFontSize * 1.36);

  return rows.map((row) => {
    const cells: MeasuredCell[] = columns.map((col, cIdx) => {
      const colW = col.width * scaleX;
      const availW = Math.max(24, colW - cellPadX * 2);
      const cell = normalizeCell(row.cells[cIdx] ?? '');

      ctx.font = `400 ${mainFontSize}px ${FONT_FAMILY}`;
      const mainLines = wrapTextLines(ctx, cell.text, availW);

      let subLines: string[] = [];
      if (cell.subText) {
        ctx.font = `400 ${subFontSize}px ${FONT_FAMILY}`;
        subLines = wrapTextLines(ctx, cell.subText, availW);
      }

      const hasBadge = Boolean(cell.badge);
      const contentH =
        mainLines.length * mainLineH +
        (hasBadge ? 23 : 0) +
        (subLines.length > 0 ? 3 + subLines.length * subLineH : 0);

      return {
        raw: cell,
        mainLines,
        subLines,
        hasBadge,
        height: Math.max(34, contentH + cellPadY * 2),
      };
    });

    const rowH = Math.max(...cells.map((c) => c.height), 34);
    return { row, cells, height: rowH };
  });
}

function drawTableSection(
  ctx: CanvasRenderingContext2D,
  params: {
    x: number;
    y: number;
    tableW: number;
    columns: ExportTableColumn[];
    wrappedHeaders: string[][];
    tableHeaderH: number;
    scaleX: number;
    cellPadX: number;
    cellPadY: number;
    headerFontSize: number;
    mainFontSize: number;
    subFontSize: number;
    rows: MeasuredTableRow[];
  }
): number {
  const {
    x,
    y,
    tableW,
    columns,
    wrappedHeaders,
    tableHeaderH,
    scaleX,
    cellPadX,
    cellPadY,
    headerFontSize,
    mainFontSize,
    subFontSize,
    rows,
  } = params;

  const headerLineH = Math.round(headerFontSize * 1.35);
  const mainLineH = Math.round(mainFontSize * 1.38);
  const subLineH = Math.round(subFontSize * 1.36);

  // Table header in #0369A1
  drawRoundedRect(ctx, x, y, tableW, tableHeaderH, 6);
  ctx.fillStyle = BRAND_ACCENT;
  ctx.fill();

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 ${headerFontSize}px ${FONT_FAMILY}`;
  let hx = x;
  columns.forEach((col, colIdx) => {
    const colW = col.width * scaleX;
    if (colIdx > 0) {
      ctx.beginPath();
      ctx.moveTo(hx, y + 4);
      ctx.lineTo(hx, y + tableHeaderH - 4);
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    const lines = wrappedHeaders[colIdx];
    const blockH = lines.length * headerLineH;
    const startY = y + (tableHeaderH - blockH) / 2 + headerFontSize;
    lines.forEach((line, lIdx) => {
      if (col.align === 'right') {
        ctx.textAlign = 'right';
        ctx.fillText(line, hx + colW - cellPadX, startY + lIdx * headerLineH);
      } else if (col.align === 'center') {
        ctx.textAlign = 'center';
        ctx.fillText(line, hx + colW / 2, startY + lIdx * headerLineH);
      } else {
        ctx.textAlign = 'left';
        ctx.fillText(line, hx + cellPadX, startY + lIdx * headerLineH);
      }
    });
    hx += colW;
  });

  let curY = y + tableHeaderH;
  if (rows.length === 0) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(x, curY, tableW, 48);
    ctx.strokeStyle = '#E2E8F0';
    ctx.strokeRect(x, curY, tableW, 48);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#64748B';
    ctx.font = `400 ${mainFontSize}px ${FONT_FAMILY}`;
    ctx.fillText('Không có dữ liệu phù hợp bộ lọc', x + tableW / 2, curY + 28);
    return tableHeaderH + 48;
  }

  rows.forEach((measured, rIdx) => {
    const ry = curY;
    const rh = measured.height;
    const tone = measured.row.meta?.tone || 'default';
    if (tone === 'alert') {
      ctx.fillStyle = '#FEF2F2';
    } else if (tone === 'warn') {
      ctx.fillStyle = '#FFFBEB';
    } else if (tone === 'muted') {
      ctx.fillStyle = '#F8FAFC';
    } else {
      ctx.fillStyle = rIdx % 2 === 1 ? '#F8FAFC' : '#FFFFFF';
    }
    ctx.fillRect(x, ry, tableW, rh);
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 0.85;
    ctx.strokeRect(x, ry, tableW, rh);

    let cellX = x;
    const rowStrike = Boolean(measured.row.meta?.strikethrough);

    columns.forEach((col, cIdx) => {
      const colW = col.width * scaleX;
      if (cIdx > 0) {
        ctx.beginPath();
        ctx.moveTo(cellX, ry);
        ctx.lineTo(cellX, ry + rh);
        ctx.strokeStyle = '#E2E8F0';
        ctx.lineWidth = 0.85;
        ctx.stroke();
      }

      const mCell = measured.cells[cIdx];
      let textY = ry + cellPadY + mainFontSize;
      const color = TEXT_TONE_COLOR[mCell.raw.textTone || 'default'];
      const strike = rowStrike || Boolean(mCell.raw.strikethrough);

      ctx.font = `400 ${mainFontSize}px ${FONT_FAMILY}`;
      ctx.fillStyle = color;

      mCell.mainLines.forEach((line) => {
        let tx = cellX + cellPadX;
        if (col.align === 'right') {
          ctx.textAlign = 'right';
          tx = cellX + colW - cellPadX;
        } else if (col.align === 'center') {
          ctx.textAlign = 'center';
          tx = cellX + colW / 2;
        } else {
          ctx.textAlign = 'left';
        }
        ctx.fillText(line, tx, textY);

        if (strike && line && line !== '—') {
          const w = ctx.measureText(line).width;
          const lineStartX =
            col.align === 'right'
              ? tx - w
              : col.align === 'center'
                ? tx - w / 2
                : tx;
          ctx.beginPath();
          ctx.moveTo(lineStartX, textY - mainFontSize * 0.32);
          ctx.lineTo(lineStartX + w, textY - mainFontSize * 0.32);
          ctx.strokeStyle = color;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        textY += mainLineH;
      });

      if (mCell.raw.badge) {
        const badgeY = textY - mainFontSize + 3;
        const badgeRes = drawBadge(
          ctx,
          col.align === 'center'
            ? Math.max(cellX + cellPadX, cellX + (colW - 92) / 2)
            : cellX + cellPadX,
          badgeY,
          mCell.raw.badge,
          colW - cellPadX * 2
        );
        textY += badgeRes.height + 4;
      }

      if (mCell.subLines.length > 0) {
        ctx.font = `400 ${subFontSize}px ${FONT_FAMILY}`;
        ctx.fillStyle = '#64748B';
        const subTop = mCell.raw.badge ? textY - 2 : textY - 1;
        mCell.subLines.forEach((sl, sIdx) => {
          if (col.align === 'right') {
            ctx.textAlign = 'right';
            ctx.fillText(sl, cellX + colW - cellPadX, subTop + sIdx * subLineH);
          } else if (col.align === 'center') {
            ctx.textAlign = 'center';
            ctx.fillText(sl, cellX + colW / 2, subTop + sIdx * subLineH);
          } else {
            ctx.textAlign = 'left';
            ctx.fillText(sl, cellX + cellPadX, subTop + sIdx * subLineH);
          }
        });
      }

      cellX += colW;
    });

    curY += rh;
  });

  return tableHeaderH + rows.reduce((s, r) => s + r.height, 0);
}

async function encodeCanvasWithFallback(
  canvas: HTMLCanvasElement,
  baseNameNoExt: string
): Promise<{ blob: Blob; fileName: string; mimeType: string }> {
  const pngBlob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), 'image/png');
    } catch {
      resolve(null);
    }
  });
  if (pngBlob && pngBlob.size > 0) {
    return {
      blob: pngBlob,
      fileName: `${baseNameNoExt}.png`,
      mimeType: 'image/png',
    };
  }

  const jpgBlob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.92);
    } catch {
      resolve(null);
    }
  });
  if (jpgBlob && jpgBlob.size > 0) {
    return {
      blob: jpgBlob,
      fileName: `${baseNameNoExt}.jpg`,
      mimeType: 'image/jpeg',
    };
  }

  throw new Error(
    'Bảng dữ liệu vượt quá giới hạn bộ nhớ trình duyệt trên thiết bị. Vui lòng lọc bớt dữ liệu trước khi xuất ảnh.'
  );
}

export interface RenderedImageResult {
  blob: Blob;
  fileName: string;
  mimeType: string;
  width: number;
  height: number;
  scale: number;
  rowCount: number;
}

export async function renderTableToImageBlob(
  spec: StructuredExportSpec,
  layout: ExportOrientation
): Promise<RenderedImageResult> {
  if (typeof document !== 'undefined' && 'fonts' in document) {
    await document.fonts.ready;
  }

  const exportedAt = formatExportTimestamp();
  const stamp = formatIsoDateStamp();
  const baseNameNoExt = `${spec.fileBaseName}-${stamp}-${
    layout === 'landscape' ? 'ngang' : 'doc'
  }`;

  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  if (!mCtx) throw new Error('Trình duyệt không hỗ trợ Canvas 2D.');

  if (layout === 'landscape') {
    const padX = 24;
    const padY = 22;
    const totalColW = spec.columns.reduce((s, c) => s + c.width, 0);
    const logicalW = Math.max(1140, totalColW + padX * 2);
    const tableW = logicalW - padX * 2;
    const scaleX = tableW / totalColW;
    const cellPadX = 9;
    const cellPadY = 8;

    // Measure header block height
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = logicalW;
    tempCanvas.height = 300;
    const tCtx = tempCanvas.getContext('2d')!;
    const headerBlockH = drawHeaderBlock(tCtx, {
      x: padX,
      y: padY,
      width: tableW,
      title: spec.title,
      subtitle: spec.subtitle,
      exportedAt,
      summaryChips: spec.summaryChips,
    });

    mCtx.font = `700 12px ${FONT_FAMILY}`;
    const wrappedHeaders = spec.columns.map((c) =>
      wrapTextLines(mCtx, c.header, c.width * scaleX - cellPadX * 2)
    );
    const maxHeaderLines = Math.max(1, ...wrappedHeaders.map((l) => l.length));
    const tableHeaderH = Math.max(38, maxHeaderLines * 17 + 16);

    const measuredRows = measureTableRows(
      mCtx,
      spec.columns,
      spec.rows,
      scaleX,
      cellPadX,
      cellPadY,
      12,
      10.5
    );
    const bodyH =
      measuredRows.length === 0
        ? 48
        : measuredRows.reduce((s, r) => s + r.height, 0);
    const footerH = 34;
    const logicalH = padY + headerBlockH + 14 + tableHeaderH + bodyH + footerH + padY;

    const scale = computeSafeScale(logicalW, logicalH, 2);
    if (scale < 0.5) {
      throw new Error(
        `Bảng quá dài (${spec.rows.length} dòng) vượt giới hạn bộ nhớ ảnh. Vui lòng lọc bớt dữ liệu hoặc chọn Xuất PDF / Excel.`
      );
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(logicalW * scale);
    canvas.height = Math.round(logicalH * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Không thể khởi tạo Canvas xuất ảnh.');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, logicalW, logicalH);

    drawHeaderBlock(ctx, {
      x: padX,
      y: padY,
      width: tableW,
      title: spec.title,
      subtitle: spec.subtitle,
      exportedAt,
      summaryChips: spec.summaryChips,
    });

    drawTableSection(ctx, {
      x: padX,
      y: padY + headerBlockH + 14,
      tableW,
      columns: spec.columns,
      wrappedHeaders,
      tableHeaderH,
      scaleX,
      cellPadX,
      cellPadY,
      headerFontSize: 12,
      mainFontSize: 12,
      subFontSize: 10.5,
      rows: measuredRows,
    });

    // Footer
    ctx.textAlign = 'left';
    ctx.fillStyle = '#64748B';
    ctx.font = `400 11px ${FONT_FAMILY}`;
    ctx.fillText(
      spec.footerNote || `Tổng số bản ghi: ${spec.rows.length}`,
      padX,
      logicalH - 14
    );
    ctx.textAlign = 'right';
    ctx.fillText(`F-OPS · ${exportedAt}`, logicalW - padX, logicalH - 14);
    ctx.textAlign = 'left';

    const encoded = await encodeCanvasWithFallback(canvas, baseNameNoExt);
    return {
      ...encoded,
      width: canvas.width,
      height: canvas.height,
      scale,
      rowCount: spec.rows.length,
    };
  }

  // Mobile vertical card layout (optimized for Zalo / Messenger on phones)
  const padX = 18;
  const padY = 18;
  const logicalW = 580;
  const innerW = logicalW - padX * 2;
  const cardGap = 11;
  const cardPadX = 14;
  const colGap = 12;
  const halfColW = (innerW - cardPadX * 2 - colGap) / 2;
  const fullColW = innerW - cardPadX * 2;

  const tempCanvas = document.createElement('canvas');
  tempCanvas.width = logicalW;
  tempCanvas.height = 320;
  const tCtx = tempCanvas.getContext('2d')!;
  const headerBlockH = drawHeaderBlock(tCtx, {
    x: padX,
    y: padY,
    width: innerW,
    title: spec.title,
    subtitle: spec.subtitle,
    exportedAt,
    summaryChips: spec.summaryChips,
  });

  const hasSttCol =
    spec.columns[0]?.header.trim().toUpperCase() === 'STT';
  const primaryColIdx = hasSttCol && spec.columns.length > 1 ? 1 : 0;
  const fieldStartIdx = primaryColIdx + 1;

  interface MobileField {
    label: string;
    cell: ExportRichCell;
    lines: string[];
    subLines: string[];
    wide: boolean;
    height: number;
  }

  interface MobileCard {
    row: ExportTableRow;
    titleLines: string[];
    cardHeaderH: number;
    gridRows: Array<{ left: MobileField; right?: MobileField; height: number }>;
    totalH: number;
  }

  const cards: MobileCard[] = spec.rows.map((row, rIdx) => {
    const sttStr = hasSttCol
      ? normalizeCell(row.cells[0] ?? rIdx + 1).text
      : String(rIdx + 1);
    const primaryText =
      row.meta?.mobileTitle || normalizeCell(row.cells[primaryColIdx] ?? '').text;

    mCtx.font = `700 13px ${FONT_FAMILY}`;
    const badgeW = row.meta?.badge ? 115 : 0;
    const titleLines = wrapTextLines(
      mCtx,
      `#${sttStr} · ${primaryText}`,
      innerW - cardPadX * 2 - badgeW
    );
    const cardHeaderH = Math.max(34, titleLines.length * 18 + 12);

    const fields: MobileField[] = [];
    for (let c = fieldStartIdx; c < spec.columns.length; c += 1) {
      const label = spec.columns[c]?.header || '';
      const cell = normalizeCell(row.cells[c] ?? '');
      mCtx.font = `400 12px ${FONT_FAMILY}`;
      const textWidth = mCtx.measureText(cell.text).width;
      const isLong =
        textWidth > halfColW - 6 ||
        cell.text.includes('\n') ||
        Boolean(cell.subText) ||
        Boolean(cell.badge) ||
        /ghi chú|cảnh báo|nội dung|chính sách|hàng đổi trả|tên hàng|đổi trả sp/i.test(
          label
        );
      const targetW = isLong ? fullColW : halfColW;
      const lines = wrapTextLines(mCtx, cell.text, targetW);
      let subLines: string[] = [];
      if (cell.subText) {
        mCtx.font = `400 10.5px ${FONT_FAMILY}`;
        subLines = wrapTextLines(mCtx, cell.subText, targetW);
      }
      const fieldH =
        16 +
        lines.length * 16 +
        (cell.badge ? 22 : 0) +
        (subLines.length > 0 ? 3 + subLines.length * 14 : 0) +
        6;
      fields.push({ label, cell, lines, subLines, wide: isLong, height: fieldH });
    }

    const gridRows: MobileCard['gridRows'] = [];
    let pending: MobileField | null = null;
    for (const f of fields) {
      if (f.wide) {
        if (pending) {
          gridRows.push({ left: pending, height: pending.height });
          pending = null;
        }
        gridRows.push({ left: f, height: f.height });
      } else if (!pending) {
        pending = f;
      } else {
        gridRows.push({
          left: pending,
          right: f,
          height: Math.max(pending.height, f.height),
        });
        pending = null;
      }
    }
    if (pending) {
      gridRows.push({ left: pending, height: pending.height });
    }

    const bodyH =
      gridRows.length === 0
        ? 10
        : gridRows.reduce((acc, g) => acc + g.height, 0) + 12;

    return {
      row,
      titleLines,
      cardHeaderH,
      gridRows,
      totalH: cardHeaderH + bodyH,
    };
  });

  const bodyH =
    cards.length === 0
      ? 60
      : cards.reduce((acc, c) => acc + c.totalH, 0) +
        Math.max(0, cards.length - 1) * cardGap;
  const footerH = 30;
  const logicalH = padY + headerBlockH + 14 + bodyH + footerH + padY;

  const scale = computeSafeScale(logicalW, logicalH, 2);
  if (scale < 0.5) {
    throw new Error(
      `Danh sách thẻ quá dài (${spec.rows.length} thẻ) vượt giới hạn bộ nhớ ảnh. Vui lòng lọc bớt dữ liệu hoặc chọn Xuất PDF / Excel.`
    );
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(logicalW * scale);
  canvas.height = Math.round(logicalH * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Không thể khởi tạo Canvas xuất ảnh.');
  ctx.scale(scale, scale);

  ctx.fillStyle = '#F1F5F9';
  ctx.fillRect(0, 0, logicalW, logicalH);

  drawHeaderBlock(ctx, {
    x: padX,
    y: padY,
    width: innerW,
    title: spec.title,
    subtitle: spec.subtitle,
    exportedAt,
    summaryChips: spec.summaryChips,
  });

  let curY = padY + headerBlockH + 14;
  if (cards.length === 0) {
    drawRoundedRect(ctx, padX, curY, innerW, 56, 10);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.strokeStyle = '#CBD5E1';
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = '#64748B';
    ctx.font = `400 12.5px ${FONT_FAMILY}`;
    ctx.fillText('Không có dữ liệu phù hợp bộ lọc', padX + innerW / 2, curY + 32);
    ctx.textAlign = 'left';
  } else {
    for (const card of cards) {
      const tone = card.row.meta?.tone || 'default';
      drawRoundedRect(ctx, padX, curY, innerW, card.totalH, 10);
      ctx.fillStyle = '#FFFFFF';
      ctx.fill();
      ctx.strokeStyle =
        tone === 'alert'
          ? '#FCA5A5'
          : tone === 'warn'
            ? '#FCD34D'
            : '#CBD5E1';
      ctx.lineWidth = 1;
      ctx.stroke();

      // Card Header Strip
      drawRoundedRect(ctx, padX, curY, innerW, card.cardHeaderH, 10);
      ctx.fillStyle =
        tone === 'alert'
          ? '#FEF2F2'
          : tone === 'warn'
            ? '#FFFBEB'
            : '#EFF6FF';
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(padX, curY + card.cardHeaderH);
      ctx.lineTo(padX + innerW, curY + card.cardHeaderH);
      ctx.strokeStyle =
        tone === 'alert'
          ? '#FECACA'
          : tone === 'warn'
            ? '#FDE68A'
            : '#DBEAFE';
      ctx.stroke();

      ctx.fillStyle = '#0F172A';
      ctx.font = `700 13px ${FONT_FAMILY}`;
      ctx.textAlign = 'left';
      card.titleLines.forEach((tl, idx) => {
        ctx.fillText(tl, padX + cardPadX, curY + 21 + idx * 18);
      });

      if (card.row.meta?.badge) {
        drawBadge(
          ctx,
          padX + innerW - cardPadX - 102,
          curY + 8,
          card.row.meta.badge,
          102
        );
      }

      let fieldY = curY + card.cardHeaderH + 10;
      const rowStrike = Boolean(card.row.meta?.strikethrough);
      for (const gridRow of card.gridRows) {
        const drawField = (f: MobileField, fx: number) => {
          ctx.textAlign = 'left';
          ctx.fillStyle = '#64748B';
          ctx.font = `700 10px ${FONT_FAMILY}`;
          ctx.fillText(f.label.toUpperCase(), fx, fieldY + 10);

          const color = TEXT_TONE_COLOR[f.cell.textTone || 'default'];
          const strike = rowStrike || Boolean(f.cell.strikethrough);
          ctx.fillStyle = color;
          ctx.font = `400 12px ${FONT_FAMILY}`;
          let fy = fieldY + 25;
          f.lines.forEach((ln) => {
            ctx.fillText(ln, fx, fy);
            if (strike && ln && ln !== '—') {
              const lw = ctx.measureText(ln).width;
              ctx.beginPath();
              ctx.moveTo(fx, fy - 4);
              ctx.lineTo(fx + lw, fy - 4);
              ctx.strokeStyle = color;
              ctx.lineWidth = 1;
              ctx.stroke();
            }
            fy += 16;
          });
          if (f.cell.badge) {
            drawBadge(ctx, fx, fy - 12, f.cell.badge, f.wide ? fullColW : halfColW);
            fy += 22;
          }
          if (f.subLines.length > 0) {
            ctx.fillStyle = '#64748B';
            ctx.font = `400 10.5px ${FONT_FAMILY}`;
            f.subLines.forEach((sl) => {
              ctx.fillText(sl, fx, fy - 2);
              fy += 14;
            });
          }
        };

        drawField(gridRow.left, padX + cardPadX);
        if (gridRow.right) {
          drawField(gridRow.right, padX + cardPadX + halfColW + colGap);
        }
        fieldY += gridRow.height;
      }

      curY += card.totalH + cardGap;
    }
  }

  ctx.textAlign = 'left';
  ctx.fillStyle = '#64748B';
  ctx.font = `400 11px ${FONT_FAMILY}`;
  ctx.fillText(
    spec.footerNote || `Tổng số bản ghi: ${spec.rows.length}`,
    padX,
    logicalH - 12
  );
  ctx.textAlign = 'right';
  ctx.fillText(`F-OPS · ${exportedAt}`, logicalW - padX, logicalH - 12);
  ctx.textAlign = 'left';

  const encoded = await encodeCanvasWithFallback(canvas, baseNameNoExt);
  return {
    ...encoded,
    width: canvas.width,
    height: canvas.height,
    scale,
    rowCount: spec.rows.length,
  };
}

export interface RenderedPdfResult {
  blob: Blob;
  fileName: string;
  pagePreviews: string[];
  pageCount: number;
  rowCount: number;
}

export async function renderTableToPdfPagesAndBlob(
  spec: StructuredExportSpec,
  orientation: ExportOrientation
): Promise<RenderedPdfResult> {
  if (typeof document !== 'undefined' && 'fonts' in document) {
    await document.fonts.ready;
  }

  const exportedAt = formatExportTimestamp();
  const stamp = formatIsoDateStamp();
  const fileName = `${spec.fileBaseName}-${stamp}.pdf`;

  // Exact A4 aspect ratio (297:210 = 1.4142857)
  const pageLogicalW = orientation === 'landscape' ? 1400 : 990;
  const pageLogicalH = orientation === 'landscape' ? 990 : 1400;
  const padX = 28;
  const padY = 24;
  const tableW = pageLogicalW - padX * 2;
  const totalColW = spec.columns.reduce((s, c) => s + c.width, 0);
  const scaleX = tableW / totalColW;
  const cellPadX = orientation === 'landscape' ? 8 : 6;
  const cellPadY = 7;
  const headerFontSize = orientation === 'landscape' ? 11.5 : 10;
  const mainFontSize = orientation === 'landscape' ? 11.5 : 10;
  const subFontSize = orientation === 'landscape' ? 10 : 9;

  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  if (!mCtx) throw new Error('Không thể khởi tạo Canvas xuất PDF.');

  const tempCanvas = document.createElement('canvas');
  tempCanvas.width = pageLogicalW;
  tempCanvas.height = 300;
  const tCtx = tempCanvas.getContext('2d')!;

  const firstHeaderH = drawHeaderBlock(tCtx, {
    x: padX,
    y: padY,
    width: tableW,
    title: spec.title,
    subtitle: spec.subtitle,
    exportedAt,
    summaryChips: spec.summaryChips,
    compact: false,
  });

  const contHeaderH = drawHeaderBlock(tCtx, {
    x: padX,
    y: padY,
    width: tableW,
    title: spec.title,
    subtitle: '',
    exportedAt,
    compact: true,
    pageBadge: 'Tiếp theo',
  });

  mCtx.font = `700 ${headerFontSize}px ${FONT_FAMILY}`;
  const wrappedHeaders = spec.columns.map((c) =>
    wrapTextLines(mCtx, c.header, c.width * scaleX - cellPadX * 2)
  );
  const maxHeaderLines = Math.max(1, ...wrappedHeaders.map((l) => l.length));
  const tableHeaderH = Math.max(
    34,
    maxHeaderLines * Math.round(headerFontSize * 1.35) + 14
  );

  const measuredRows = measureTableRows(
    mCtx,
    spec.columns,
    spec.rows,
    scaleX,
    cellPadX,
    cellPadY,
    mainFontSize,
    subFontSize
  );

  const footerSpace = 34;
  const gapAfterHeader = 12;
  const maxBodyFirstPage =
    pageLogicalH - padY - firstHeaderH - gapAfterHeader - tableHeaderH - footerSpace - padY;
  const maxBodyOtherPages =
    pageLogicalH - padY - contHeaderH - gapAfterHeader - tableHeaderH - footerSpace - padY;

  const pages: MeasuredTableRow[][] = [];
  if (measuredRows.length === 0) {
    pages.push([]);
  } else {
    let curRows: MeasuredTableRow[] = [];
    let curH = 0;
    for (const r of measuredRows) {
      const limit = pages.length === 0 ? maxBodyFirstPage : maxBodyOtherPages;
      if (curRows.length > 0 && curH + r.height > limit) {
        pages.push(curRows);
        curRows = [r];
        curH = r.height;
      } else {
        curRows.push(r);
        curH += r.height;
      }
    }
    if (curRows.length > 0) pages.push(curRows);
  }

  const pdf = new jsPDF({
    orientation,
    unit: 'mm',
    format: 'a4',
    compress: true,
  });
  const pdfW = pdf.internal.pageSize.getWidth();
  const pdfH = pdf.internal.pageSize.getHeight();
  const scale = computeSafeScale(pageLogicalW, pageLogicalH, 2);

  const pagePreviews: string[] = [];

  for (let pIdx = 0; pIdx < pages.length; pIdx += 1) {
    const pageCanvas = document.createElement('canvas');
    pageCanvas.width = Math.round(pageLogicalW * scale);
    pageCanvas.height = Math.round(pageLogicalH * scale);
    const ctx = pageCanvas.getContext('2d');
    if (!ctx) throw new Error('Không thể dựng trang PDF.');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, pageLogicalW, pageLogicalH);

    const isFirst = pIdx === 0;
    const hBlock = drawHeaderBlock(ctx, {
      x: padX,
      y: padY,
      width: tableW,
      title: spec.title,
      subtitle: isFirst ? spec.subtitle : '',
      exportedAt,
      summaryChips: isFirst ? spec.summaryChips : undefined,
      compact: !isFirst,
      pageBadge: `Trang ${pIdx + 1} / ${pages.length}`,
    });

    drawTableSection(ctx, {
      x: padX,
      y: padY + hBlock + gapAfterHeader,
      tableW,
      columns: spec.columns,
      wrappedHeaders,
      tableHeaderH,
      scaleX,
      cellPadX,
      cellPadY,
      headerFontSize,
      mainFontSize,
      subFontSize,
      rows: pages[pIdx],
    });

    // Footer line + metadata + Trang X / Y
    const footerY = pageLogicalH - padY + 4;
    ctx.beginPath();
    ctx.moveTo(padX, footerY - 16);
    ctx.lineTo(pageLogicalW - padX, footerY - 16);
    ctx.strokeStyle = '#E2E8F0';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = '#64748B';
    ctx.font = `400 10.5px ${FONT_FAMILY}`;
    ctx.textAlign = 'left';
    ctx.fillText(
      `${spec.footerNote || `Tổng ${spec.rows.length} bản ghi`} · In lúc ${exportedAt}`,
      padX,
      footerY
    );

    ctx.textAlign = 'right';
    ctx.fillStyle = '#0F172A';
    ctx.font = `700 11px ${FONT_FAMILY}`;
    ctx.fillText(`Trang ${pIdx + 1} / ${pages.length}`, pageLogicalW - padX, footerY);
    ctx.textAlign = 'left';

    const previewDataUrl = pageCanvas.toDataURL('image/jpeg', 0.92);
    pagePreviews.push(previewDataUrl);

    if (pIdx > 0) pdf.addPage('a4', orientation);
    pdf.addImage(previewDataUrl, 'JPEG', 0, 0, pdfW, pdfH, undefined, 'FAST');
  }

  const pdfBlob = pdf.output('blob');
  return {
    blob: pdfBlob,
    fileName,
    pagePreviews,
    pageCount: pages.length,
    rowCount: spec.rows.length,
  };
}

export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Delay 60s before revoking URL to prevent interrupted downloads on iOS/Safari/mobile browsers
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function shareOrDownloadBlob(
  blob: Blob,
  fileName: string,
  title: string,
  text: string
): Promise<'shared' | 'downloaded' | 'aborted'> {
  const file = new File([blob], fileName, {
    type: blob.type || 'application/octet-stream',
  });
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    (!navigator.canShare || navigator.canShare({ files: [file] }))
  ) {
    try {
      await navigator.share({ title, text, files: [file] });
      return 'shared';
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return 'aborted';
      }
    }
  }
  triggerBlobDownload(blob, fileName);
  return 'downloaded';
}
