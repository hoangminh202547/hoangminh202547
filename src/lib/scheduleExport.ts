import * as XLSX from 'xlsx';
import { triggerBlobDownload } from './exportEngine';
import type { ExportOrientation } from './media';
import {
  SHIFT_ORDER,
  formatViDate,
  formatYmd,
  getShiftMeta,
  type WeekDayInfo,
} from './scheduleMeta';
import type {
  OfficialWorkSchedule,
  ScheduleShiftCode,
  ScheduleStaffMember,
} from '../types';

export interface MatrixExportRow {
  staff: ScheduleStaffMember;
  byDate: Map<string, OfficialWorkSchedule[]>;
}

const MAX_CANVAS_SIDE = 8192;
const MAX_CANVAS_AREA = 15_000_000;
const BRAND_ACCENT = '#0369A1';
const FONT_FAMILY = '"Roboto", sans-serif';

export async function exportWeeklyMatrixToExcel(params: {
  rows: MatrixExportRow[];
  weekDays: WeekDayInfo[];
  orientation?: ExportOrientation;
}): Promise<{ fileName: string; rowCount: number }> {
  const { rows, weekDays } = params;
  const header = [
    'Ngày',
    'Họ và tên',
    'Chức vụ',
    'Ca làm việc',
    'Trực đàm (TĐ)',
    'Giờ bắt đầu',
    'Giờ kết thúc',
    'Trạng thái',
    'Ghi chú',
  ];

  const excelRows: Array<Array<string | number>> = [];
  for (const row of rows) {
    for (const day of weekDays) {
      const items = row.byDate.get(day.ymd) || [];
      for (const s of items) {
        const meta = getShiftMeta(s.shiftType);
        excelRows.push([
          `${day.weekday} (${formatViDate(day.ymd)})`,
          row.staff.name,
          row.staff.department || 'Nhân viên',
          meta.label,
          s.isTrucDam ? 'TĐ' : '',
          meta.isOffDay ? '—' : s.startTime,
          meta.isOffDay ? '—' : s.endTime,
          meta.isOffDay ? 'Nghỉ' : s.isPublished ? 'Đã xuất bản' : 'Nháp',
          s.note || '',
        ]);
      }
    }
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([header, ...excelRows]);
  ws['!cols'] = [
    { wch: 18 },
    { wch: 24 },
    { wch: 20 },
    { wch: 22 },
    { wch: 14 },
    { wch: 13 },
    { wch: 13 },
    { wch: 15 },
    { wch: 30 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Lịch tuần chính thức');

  const fileName = `lich-lam-viec-${weekDays[0]?.ymd || formatYmd(new Date())}.xlsx`;
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  const blob = new Blob([out], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerBlobDownload(blob, fileName);

  return { fileName, rowCount: excelRows.length };
}

export type ExportCanvasLayout = 'desktop' | 'mobile';

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function wrapCanvasLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  const effectiveMax = Math.max(24, maxWidth);
  const paragraphs = raw.split(/\r?\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= effectiveMax) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current);
          current = '';
        }
        if (ctx.measureText(word).width <= effectiveMax) {
          current = word;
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
          current = chunk;
        }
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

function computeSafeScale(logicalW: number, logicalH: number): number {
  const maxBySide = Math.min(MAX_CANVAS_SIDE / logicalW, MAX_CANVAS_SIDE / logicalH);
  const maxByArea = Math.sqrt(MAX_CANVAS_AREA / (logicalW * logicalH));
  return Math.floor(Math.min(2, maxBySide, maxByArea) * 100) / 100;
}

function formatScheduleExportTimestamp(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const mo = String(now.getMonth() + 1).padStart(2, '0');
  const yyyy = now.getFullYear();
  return `${hh}:${mm} · ${dd}/${mo}/${yyyy}`;
}

function computeDailySummary(
  rows: MatrixExportRow[],
  ymd: string
): { work: number; trucDam: number; off: number; parts: string[]; lines: string[] } {
  let work = 0;
  let trucDam = 0;
  let off = 0;
  const byShift: Partial<Record<ScheduleShiftCode, number>> = {};
  for (const row of rows) {
    const items = row.byDate.get(ymd) || [];
    for (const s of items) {
      byShift[s.shiftType] = (byShift[s.shiftType] || 0) + 1;
      const meta = getShiftMeta(s.shiftType);
      if (meta.isOffDay) {
        off += 1;
      } else {
        work += 1;
        if (s.isTrucDam) trucDam += 1;
      }
    }
  }
  const parts: string[] = [];
  for (const code of SHIFT_ORDER) {
    const c = byShift[code] || 0;
    if (c > 0) {
      parts.push(`${getShiftMeta(code).shortLabel}:${c}`);
    }
  }
  if (trucDam > 0) parts.push(`TĐ:${trucDam}`);
  if (parts.length === 0) parts.push('0 ca');

  const lines: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    lines.push(parts.slice(i, i + 2).join(' · '));
  }
  return { work, trucDam, off, parts, lines };
}

function drawScheduleHeaderBlock(
  ctx: CanvasRenderingContext2D,
  params: {
    x: number;
    y: number;
    width: number;
    weekRangeLabel: string;
    exportedAt: string;
    staffCount: number;
    totalWork: number;
    totalTd: number;
    totalOff: number;
    compact?: boolean;
  }
): number {
  const {
    x,
    y,
    width,
    weekRangeLabel,
    exportedAt,
    staffCount,
    totalWork,
    totalTd,
    totalOff,
    compact = false,
  } = params;
  const blockH = compact ? 98 : 88;

  drawRoundRect(ctx, x, y, width, blockH, 10);
  ctx.fillStyle = '#F8FAFC';
  ctx.fill();
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 1;
  ctx.stroke();

  // #0369A1 left accent bar
  drawRoundRect(ctx, x, y, 6, blockH, 4);
  ctx.fillStyle = BRAND_ACCENT;
  ctx.fill();

  ctx.textAlign = 'left';
  ctx.fillStyle = '#0F172A';
  ctx.font = `700 ${compact ? 17 : 20}px ${FONT_FAMILY}`;
  ctx.fillText('LỊCH LÀM VIỆC TUẦN CHÍNH THỨC', x + 20, y + 30);

  ctx.fillStyle = '#475569';
  ctx.font = `400 ${compact ? 12 : 13}px ${FONT_FAMILY}`;
  ctx.fillText(`Tuần: ${weekRangeLabel}`, x + 20, y + 51);

  if (!compact) {
    ctx.textAlign = 'right';
    ctx.fillStyle = '#475569';
    ctx.font = `500 11.5px ${FONT_FAMILY}`;
    ctx.fillText(`Xuất lúc: ${exportedAt}`, x + width - 16, y + 28);
    ctx.textAlign = 'left';
  } else {
    ctx.fillStyle = '#64748B';
    ctx.font = `500 11px ${FONT_FAMILY}`;
    ctx.fillText(`Xuất lúc: ${exportedAt}`, x + 20, y + 88);
  }

  // Summary chips
  const chips = [
    { label: `Nhân sự: ${staffCount}`, bg: '#EFF6FF', border: '#BFDBFE', text: '#0369A1' },
    { label: `Tổng ca làm: ${totalWork}`, bg: '#ECFDF5', border: '#A7F3D0', text: '#047857' },
    { label: `Trực đàm: ${totalTd}`, bg: '#FFF7ED', border: '#FED7AA', text: '#C2410C' },
    { label: `Nghỉ DO/OFF: ${totalOff}`, bg: '#F1F5F9', border: '#CBD5E1', text: '#334155' },
  ];
  let cx = x + 20;
  const chipY = y + 58;
  ctx.font = `600 11px ${FONT_FAMILY}`;
  for (const chip of chips) {
    const cw = Math.ceil(ctx.measureText(chip.label).width + 18);
    if (cx + cw > x + width - 14) break;
    drawRoundRect(ctx, cx, chipY, cw, 22, 6);
    ctx.fillStyle = chip.bg;
    ctx.fill();
    ctx.strokeStyle = chip.border;
    ctx.stroke();
    ctx.fillStyle = chip.text;
    ctx.fillText(chip.label, cx + 9, chipY + 15);
    cx += cw + 7;
  }

  return blockH;
}

export function renderScheduleMatrixCanvas(params: {
  rows: MatrixExportRow[];
  weekDays: WeekDayInfo[];
  layout: ExportCanvasLayout;
  showNotes: boolean;
}): HTMLCanvasElement {
  const { rows, weekDays, layout, showNotes } = params;
  const weekRangeLabel = `${formatViDate(weekDays[0].ymd)} – ${formatViDate(
    weekDays[6].ymd
  )}`;
  const exportedAt = formatScheduleExportTimestamp();

  let totalWork = 0;
  let totalTd = 0;
  let totalOff = 0;
  for (const d of weekDays) {
    const s = computeDailySummary(rows, d.ymd);
    totalWork += s.work;
    totalTd += s.trucDam;
    totalOff += s.off;
  }

  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  if (!mCtx) throw new Error('Không thể khởi tạo Canvas.');

  if (layout === 'desktop') {
    const padX = 28;
    const padY = 24;
    const bannerH = 88;
    const headerRowH = 52;
    const staffColW = 216;
    const dayColW = 164;
    const tableW = staffColW + dayColW * 7;
    const canvasW = tableW + padX * 2;
    const cardGap = 6;
    const cellPadY = 8;

    const rowLayouts = rows.map((row) => {
      mCtx.font = `700 13px ${FONT_FAMILY}`;
      const nameLines = wrapCanvasLines(mCtx, row.staff.name, staffColW - 24);
      mCtx.font = `400 11.5px ${FONT_FAMILY}`;
      const deptLines = wrapCanvasLines(
        mCtx,
        row.staff.department || 'Nhân viên',
        staffColW - 24
      );
      const staffBlockH =
        12 + nameLines.length * 17 + deptLines.length * 15 + 10;

      const dayCards = weekDays.map((d) => {
        const items = row.byDate.get(d.ymd) || [];
        return items.map((shift) => {
          const meta = getShiftMeta(shift.shiftType);
          const sw = dayColW - 12;
          mCtx.font = `700 11.5px ${FONT_FAMILY}`;
          const titleMaxW = shift.isTrucDam ? sw - 42 : sw - 14;
          const titleLines = wrapCanvasLines(mCtx, meta.shortLabel, titleMaxW);
          mCtx.font = `400 10.5px ${FONT_FAMILY}`;
          const noteLines =
            showNotes && shift.note
              ? wrapCanvasLines(mCtx, shift.note, sw - 14)
              : [];
          const cardH =
            8 +
            Math.max(1, titleLines.length) * 14 +
            14 +
            (noteLines.length > 0 ? 4 + noteLines.length * 13 : 0) +
            6;
          return { shift, meta, titleLines, noteLines, cardH };
        });
      });

      const maxDayColH = Math.max(
        0,
        ...dayCards.map(
          (cards) =>
            cards.reduce((s, c) => s + c.cardH, 0) +
            Math.max(0, cards.length - 1) * cardGap +
            cellPadY * 2
        )
      );
      const height = Math.max(58, staffBlockH, maxDayColH);
      return { nameLines, deptLines, dayCards, height };
    });

    const footerSummaries = weekDays.map((d) => {
      const sum = computeDailySummary(rows, d.ymd);
      mCtx.font = `600 11px ${FONT_FAMILY}`;
      const wrapped = sum.parts;
      const lines: string[] = [];
      let cur = '';
      for (const token of wrapped) {
        const cand = cur ? `${cur} · ${token}` : token;
        if (mCtx.measureText(cand).width <= dayColW - 14) {
          cur = cand;
        } else {
          if (cur) lines.push(cur);
          cur = token;
        }
      }
      if (cur) lines.push(cur);
      return lines.length > 0 ? lines : ['0 ca'];
    });

    const maxFooterLines = Math.max(1, ...footerSummaries.map((l) => l.length));
    const footerRowH = Math.max(46, 18 + maxFooterLines * 15);
    const totalRowsH =
      rows.length > 0 ? rowLayouts.reduce((a, b) => a + b.height, 0) : 64;
    const canvasH =
      padY + bannerH + 16 + headerRowH + totalRowsH + footerRowH + padY + 24;

    const scale = computeSafeScale(canvasW, canvasH);
    if (scale < 0.5) {
      throw new Error(
        'Bảng lịch làm việc quá lớn vượt giới hạn bộ nhớ ảnh. Vui lòng lọc bớt nhân sự.'
      );
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(canvasW * scale);
    canvas.height = Math.round(canvasH * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Không thể khởi tạo Canvas.');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvasW, canvasH);

    drawScheduleHeaderBlock(ctx, {
      x: padX,
      y: padY,
      width: tableW,
      weekRangeLabel,
      exportedAt,
      staffCount: rows.length,
      totalWork,
      totalTd,
      totalOff,
    });

    const tableY = padY + bannerH + 16;

    // Table Header (#0369A1 accent)
    ctx.fillStyle = BRAND_ACCENT;
    ctx.fillRect(padX, tableY, tableW, headerRowH);
    ctx.strokeStyle = '#0284C7';
    ctx.lineWidth = 1;
    ctx.strokeRect(padX, tableY, tableW, headerRowH);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = `700 13px ${FONT_FAMILY}`;
    ctx.fillText('Họ và tên / Chức vụ', padX + 14, tableY + 31);

    weekDays.forEach((d, idx) => {
      const cx = padX + staffColW + idx * dayColW;
      ctx.beginPath();
      ctx.moveTo(cx, tableY);
      ctx.lineTo(cx, tableY + headerRowH);
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.stroke();

      if (d.isWeekend) {
        ctx.fillStyle = 'rgba(254, 243, 199, 0.22)';
        ctx.fillRect(cx + 1, tableY + 1, dayColW - 2, headerRowH - 2);
      }

      ctx.textAlign = 'center';
      ctx.fillStyle = d.isWeekend ? '#FEF3C7' : '#FFFFFF';
      ctx.font = `700 13px ${FONT_FAMILY}`;
      ctx.fillText(d.weekday, cx + dayColW / 2, tableY + 22);

      ctx.fillStyle = d.isWeekend ? '#FDE68A' : '#E0F2FE';
      ctx.font = `500 11.5px ${FONT_FAMILY}`;
      ctx.fillText(d.ddMm, cx + dayColW / 2, tableY + 40);
    });
    ctx.textAlign = 'left';

    // Body rows
    let curY = tableY + headerRowH;
    if (rows.length === 0) {
      ctx.strokeStyle = '#E2E8F0';
      ctx.strokeRect(padX, curY, tableW, 64);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#64748B';
      ctx.font = `400 13px ${FONT_FAMILY}`;
      ctx.fillText('Không có nhân sự phù hợp bộ lọc', padX + tableW / 2, curY + 36);
      ctx.textAlign = 'left';
      curY += 64;
    } else {
      rows.forEach((_, rIdx) => {
        const layoutRow = rowLayouts[rIdx];
        const rh = layoutRow.height;
        ctx.fillStyle = rIdx % 2 === 1 ? '#F8FAFC' : '#FFFFFF';
        ctx.fillRect(padX, curY, tableW, rh);
        ctx.strokeStyle = '#E2E8F0';
        ctx.strokeRect(padX, curY, tableW, rh);

        let syText = curY + 22;
        ctx.fillStyle = '#0F172A';
        ctx.font = `700 13px ${FONT_FAMILY}`;
        layoutRow.nameLines.forEach((line) => {
          ctx.fillText(line, padX + 12, syText);
          syText += 17;
        });
        ctx.fillStyle = '#64748B';
        ctx.font = `400 11.5px ${FONT_FAMILY}`;
        layoutRow.deptLines.forEach((line) => {
          ctx.fillText(line, padX + 12, syText);
          syText += 15;
        });

        weekDays.forEach((_, dIdx) => {
          const cx = padX + staffColW + dIdx * dayColW;
          ctx.beginPath();
          ctx.moveTo(cx, curY);
          ctx.lineTo(cx, curY + rh);
          ctx.strokeStyle = '#E2E8F0';
          ctx.stroke();

          const cards = layoutRow.dayCards[dIdx];
          let cardTop = curY + cellPadY;
          cards.forEach((c) => {
            const { shift, meta, titleLines, noteLines, cardH } = c;
            const sx = cx + 6;
            const sy = cardTop;
            const sw = dayColW - 12;

            drawRoundRect(ctx, sx, sy, sw, cardH, 6);
            ctx.fillStyle = meta.hexBg;
            ctx.fill();
            ctx.strokeStyle = meta.hexBorder;
            ctx.lineWidth = 1;
            ctx.stroke();

            ctx.fillStyle = meta.hexText;
            ctx.font = `700 11.5px ${FONT_FAMILY}`;
            let innerY = sy + 16;
            titleLines.forEach((tl) => {
              ctx.fillText(tl, sx + 7, innerY);
              innerY += 14;
            });

            if (shift.isTrucDam) {
              drawRoundRect(ctx, sx + sw - 31, sy + 4, 25, 15, 4);
              ctx.fillStyle = '#EA580C';
              ctx.fill();
              ctx.fillStyle = '#FFFFFF';
              ctx.font = `700 9px ${FONT_FAMILY}`;
              ctx.textAlign = 'center';
              ctx.fillText('TĐ', sx + sw - 18.5, sy + 14.5);
              ctx.textAlign = 'left';
            }

            ctx.fillStyle = meta.hexAccent;
            ctx.font = `500 10.5px ${FONT_FAMILY}`;
            const timeText = meta.isOffDay
              ? 'Nghỉ'
              : `${shift.startTime}–${shift.endTime}`;
            ctx.fillText(timeText, sx + 7, innerY);
            innerY += 14;

            if (noteLines.length > 0) {
              ctx.fillStyle = '#334155';
              ctx.font = `400 10.5px ${FONT_FAMILY}`;
              noteLines.forEach((nl) => {
                ctx.fillText(nl, sx + 7, innerY);
                innerY += 13;
              });
            }

            cardTop += cardH + cardGap;
          });
        });

        curY += rh;
      });
    }

    // Footer summary row
    ctx.fillStyle = '#F1F5F9';
    ctx.fillRect(padX, curY, tableW, footerRowH);
    ctx.strokeStyle = '#CBD5E1';
    ctx.strokeRect(padX, curY, tableW, footerRowH);

    ctx.fillStyle = '#0F172A';
    ctx.font = `700 12.5px ${FONT_FAMILY}`;
    ctx.fillText('Tổng hợp trong ngày', padX + 12, curY + 26);

    weekDays.forEach((_, idx) => {
      const cx = padX + staffColW + idx * dayColW;
      ctx.beginPath();
      ctx.moveTo(cx, curY);
      ctx.lineTo(cx, curY + footerRowH);
      ctx.strokeStyle = '#CBD5E1';
      ctx.stroke();

      const lines = footerSummaries[idx];
      ctx.textAlign = 'center';
      ctx.fillStyle = '#1E293B';
      ctx.font = `600 11px ${FONT_FAMILY}`;
      const startLineY = curY + (footerRowH - (lines.length - 1) * 15) / 2 + 4;
      lines.forEach((line, lIdx) => {
        ctx.fillText(line, cx + dayColW / 2, startLineY + lIdx * 15);
      });
    });
    ctx.textAlign = 'left';

    return canvas;
  }

  // Mobile vertical card layout
  const padX = 20;
  const padY = 20;
  const canvasW = 580;
  const innerW = canvasW - padX * 2;
  const bannerH = 98;
  const cardGap = 14;

  const dayLayouts = weekDays.map((d) => {
    const entries: Array<{
      staff: ScheduleStaffMember;
      shift: OfficialWorkSchedule;
      meta: ReturnType<typeof getShiftMeta>;
      noteLines: string[];
      cardH: number;
    }> = [];

    const rw = innerW - 24;
    for (const row of rows) {
      const items = row.byDate.get(d.ymd) || [];
      for (const s of items) {
        const meta = getShiftMeta(s.shiftType);
        mCtx.font = `400 11px ${FONT_FAMILY}`;
        const noteLines =
          showNotes && s.note
            ? wrapCanvasLines(mCtx, `Ghi chú: ${s.note}`, rw - 20)
            : [];
        const cardH = 38 + (noteLines.length > 0 ? noteLines.length * 14 + 6 : 0);
        entries.push({ staff: row.staff, shift: s, meta, noteLines, cardH });
      }
    }

    const sum = computeDailySummary(rows, d.ymd);
    mCtx.font = `600 11px ${FONT_FAMILY}`;
    const sumLines = wrapCanvasLines(mCtx, sum.parts.join(' · '), innerW - 28);
    const headerH = 32 + sumLines.length * 15 + 6;
    const entriesH =
      entries.length === 0
        ? 38
        : entries.reduce((acc, e) => acc + e.cardH, 0) +
          Math.max(0, entries.length - 1) * 6;
    const totalH = headerH + 10 + entriesH + 14;
    return { entries, sumLines, headerH, totalH };
  });

  const canvasH =
    padY +
    bannerH +
    16 +
    dayLayouts.reduce((a, b) => a + b.totalH, 0) +
    (weekDays.length - 1) * cardGap +
    padY;

  const scale = computeSafeScale(canvasW, canvasH);
  if (scale < 0.5) {
    throw new Error(
      'Danh sách thẻ lịch làm việc quá dài vượt giới hạn bộ nhớ ảnh. Vui lòng lọc bớt nhân sự.'
    );
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(canvasW * scale);
  canvas.height = Math.round(canvasH * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Không thể khởi tạo Canvas.');
  ctx.scale(scale, scale);

  ctx.fillStyle = '#F1F5F9';
  ctx.fillRect(0, 0, canvasW, canvasH);

  drawScheduleHeaderBlock(ctx, {
    x: padX,
    y: padY,
    width: innerW,
    weekRangeLabel,
    exportedAt,
    staffCount: rows.length,
    totalWork,
    totalTd,
    totalOff,
    compact: true,
  });

  let curY = padY + bannerH + 16;

  weekDays.forEach((d, dIdx) => {
    const dl = dayLayouts[dIdx];
    const dh = dl.totalH;
    drawRoundRect(ctx, padX, curY, innerW, dh, 10);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1;
    ctx.stroke();

    drawRoundRect(ctx, padX, curY, innerW, dl.headerH, 10);
    ctx.fillStyle = d.isWeekend ? '#FEF3C7' : '#EFF6FF';
    ctx.fill();

    ctx.fillStyle = d.isWeekend ? '#92400E' : '#0369A1';
    ctx.font = `700 13.5px ${FONT_FAMILY}`;
    ctx.fillText(`${d.weekday} · ${formatViDate(d.ymd)}`, padX + 14, curY + 23);

    ctx.fillStyle = '#475569';
    ctx.font = `600 11px ${FONT_FAMILY}`;
    dl.sumLines.forEach((sl, sIdx) => {
      ctx.fillText(sl, padX + 14, curY + 41 + sIdx * 15);
    });

    if (dl.entries.length === 0) {
      ctx.fillStyle = '#94A3B8';
      ctx.font = `400 12.5px ${FONT_FAMILY}`;
      ctx.fillText('Không có lịch phân công', padX + 14, curY + dl.headerH + 25);
    } else {
      let entryY = curY + dl.headerH + 10;
      dl.entries.forEach((entry) => {
        const { meta, noteLines, cardH } = entry;
        const rx = padX + 12;
        const ry = entryY;
        const rw = innerW - 24;

        drawRoundRect(ctx, rx, ry, rw, cardH, 8);
        ctx.fillStyle = meta.hexBg;
        ctx.fill();
        ctx.strokeStyle = meta.hexBorder;
        ctx.stroke();

        const timeLabel = meta.isOffDay
          ? meta.shortLabel
          : `${meta.shortLabel} (${entry.shift.startTime}–${entry.shift.endTime})`;
        ctx.font = `700 11.5px ${FONT_FAMILY}`;
        const timeW = ctx.measureText(timeLabel).width;
        const badgeOffset = entry.shift.isTrucDam ? 36 : 0;
        const maxNameW = rw - timeW - badgeOffset - 28;

        ctx.fillStyle = '#0F172A';
        ctx.font = `700 12.5px ${FONT_FAMILY}`;
        const nameLines = wrapCanvasLines(
          ctx,
          entry.staff.name,
          Math.max(100, maxNameW)
        );
        ctx.fillText(nameLines[0] || entry.staff.name, rx + 10, ry + 23);

        ctx.textAlign = 'right';
        ctx.fillStyle = meta.hexText;
        ctx.font = `700 11.5px ${FONT_FAMILY}`;
        ctx.fillText(timeLabel, rx + rw - 10 - badgeOffset, ry + 23);
        ctx.textAlign = 'left';

        if (entry.shift.isTrucDam) {
          drawRoundRect(ctx, rx + rw - 38, ry + 10, 28, 17, 4);
          ctx.fillStyle = '#EA580C';
          ctx.fill();
          ctx.fillStyle = '#FFFFFF';
          ctx.font = `700 9.5px ${FONT_FAMILY}`;
          ctx.textAlign = 'center';
          ctx.fillText('TĐ', rx + rw - 24, ry + 22);
          ctx.textAlign = 'left';
        }

        if (noteLines.length > 0) {
          ctx.fillStyle = '#334155';
          ctx.font = `400 11px ${FONT_FAMILY}`;
          noteLines.forEach((nl, nIdx) => {
            ctx.fillText(nl, rx + 10, ry + 41 + nIdx * 14);
          });
        }

        entryY += cardH + 6;
      });
    }

    curY += dh + cardGap;
  });

  return canvas;
}

export async function canvasToPngBlob(
  canvas: HTMLCanvasElement
): Promise<{ blob: Blob; mimeType: string }> {
  const pngBlob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), 'image/png');
    } catch {
      resolve(null);
    }
  });
  if (pngBlob && pngBlob.size > 0) {
    return { blob: pngBlob, mimeType: 'image/png' };
  }
  const jpgBlob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.92);
    } catch {
      resolve(null);
    }
  });
  if (jpgBlob && jpgBlob.size > 0) {
    return { blob: jpgBlob, mimeType: 'image/jpeg' };
  }
  throw new Error(
    'Ảnh lịch làm việc vượt quá giới hạn bộ nhớ trình duyệt. Vui lòng lọc bớt nhân sự.'
  );
}

export function downloadPngBlob(blob: Blob, fileName: string): void {
  triggerBlobDownload(blob, fileName);
}
