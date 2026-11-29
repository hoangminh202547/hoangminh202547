import { jsPDF } from 'jspdf';

export type ExportOrientation = 'landscape' | 'portrait';

export interface CompressedImageBundle {
  mainBlob: Blob;
  thumbBlob: Blob;
  width: number;
  height: number;
  sizeBytes: number;
  thumbSizeBytes: number;
  mimeType: string;
}

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Không thể đọc tệp ảnh. Vui lòng chọn ảnh PNG, JPG hoặc WebP hợp lệ.'));
    };
    img.src = url;
  });
}

function renderScaledWebP(
  img: HTMLImageElement,
  maxDimension: number,
  quality: number
): Promise<{ blob: Blob; width: number; height: number }> {
  const ratio = Math.min(1, maxDimension / Math.max(img.width, img.height));
  const targetW = Math.max(1, Math.round(img.width * ratio));
  const targetH = Math.max(1, Math.round(img.height * ratio));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Trình duyệt không hỗ trợ Canvas nén ảnh.');
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          canvas.toBlob(
            (jpgBlob) => {
              if (!jpgBlob) {
                reject(new Error('Không thể nén ảnh trước khi tải lên.'));
                return;
              }
              resolve({ blob: jpgBlob, width: targetW, height: targetH });
            },
            'image/jpeg',
            quality
          );
          return;
        }
        resolve({ blob, width: targetW, height: targetH });
      },
      'image/webp',
      quality
    );
  });
}

export async function compressImageToWebP(
  file: File,
  options?: { maxDim?: number; thumbDim?: number; quality?: number }
): Promise<CompressedImageBundle> {
  const img = await loadImageElement(file);
  const maxDim = options?.maxDim ?? 1280;
  const thumbDim = options?.thumbDim ?? 260;
  const baseQuality = options?.quality ?? 0.78;

  let main = await renderScaledWebP(img, maxDim, baseQuality);
  if (main.blob.size > 280 * 1024) {
    main = await renderScaledWebP(img, 1024, 0.68);
  }
  const thumb = await renderScaledWebP(img, thumbDim, 0.7);

  return {
    mainBlob: main.blob,
    thumbBlob: thumb.blob,
    width: main.width,
    height: main.height,
    sizeBytes: main.blob.size,
    thumbSizeBytes: thumb.blob.size,
    mimeType: main.blob.type || 'image/webp',
  };
}

export interface CanvasTableColumn {
  header: string;
  width: number;
  align?: 'left' | 'right' | 'center';
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapCanvasText(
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
      lines.push('');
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

function buildLandscapePageCanvases(
  title: string,
  subtitle: string,
  columns: CanvasTableColumn[],
  rows: Array<Array<string | number>>,
  maxPageHeight: number
): HTMLCanvasElement[] {
  const paddingX = 28;
  const paddingTop = 26;
  const paddingBottom = 32;
  const lineH = 17;
  const cellPadX = 10;
  const cellPadY = 9;
  const totalTableW = columns.reduce((acc, c) => acc + c.width, 0);
  const canvasW = Math.max(1120, totalTableW + paddingX * 2);
  const tableW = canvasW - paddingX * 2;
  const scaleX = tableW / totalTableW;
  const scale = 2;

  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  if (!mCtx) throw new Error('Không thể khởi tạo canvas xuất tệp.');

  mCtx.font = 'bold 20px Roboto, Arial, sans-serif';
  const titleLines = wrapCanvasText(mCtx, title, tableW - 8);
  mCtx.font = '13px Roboto, Arial, sans-serif';
  const subtitleLines = wrapCanvasText(mCtx, subtitle, tableW - 8);
  const headerBlockH =
    titleLines.length * 25 + subtitleLines.length * 18 + 18;

  mCtx.font = 'bold 12px Roboto, Arial, sans-serif';
  const wrappedHeaders = columns.map((col) =>
    wrapCanvasText(mCtx, col.header, col.width * scaleX - cellPadX * 2)
  );
  const maxHeaderLines = Math.max(1, ...wrappedHeaders.map((l) => l.length));
  const tableHeaderH = Math.max(40, maxHeaderLines * lineH + cellPadY * 2);

  // Pre-measure every row and split into pages bounded by maxPageHeight
  mCtx.font = '12.5px Roboto, Arial, sans-serif';
  const measuredRows = rows.map((row) => {
    const cells = columns.map((col, cIdx) => {
      const colW = col.width * scaleX;
      return wrapCanvasText(mCtx, String(row[cIdx] ?? ''), colW - cellPadX * 2);
    });
    const maxLines = Math.max(1, ...cells.map((l) => l.length));
    const height = Math.max(36, maxLines * lineH + cellPadY * 2);
    return { cells, height };
  });

  const fixedChromeH = paddingTop + headerBlockH + tableHeaderH + paddingBottom + 24;
  const maxBodyH = Math.max(360, maxPageHeight - fixedChromeH);

  const pages: Array<typeof measuredRows> = [];
  if (measuredRows.length === 0) {
    pages.push([]);
  } else {
    let current: typeof measuredRows = [];
    let currentH = 0;
    for (const r of measuredRows) {
      if (current.length > 0 && currentH + r.height > maxBodyH) {
        pages.push(current);
        current = [r];
        currentH = r.height;
      } else {
        current.push(r);
        currentH += r.height;
      }
    }
    if (current.length > 0) pages.push(current);
  }

  return pages.map((pageRows, pageIdx) => {
    const totalBodyH =
      pageRows.length === 0
        ? 48
        : pageRows.reduce((sum, r) => sum + r.height, 0);

    const canvasH = fixedChromeH + totalBodyH;
    const canvas = document.createElement('canvas');
    canvas.width = canvasW * scale;
    canvas.height = canvasH * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Không thể khởi tạo canvas xuất tệp.');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvasW, canvasH);

    let curHeaderY = paddingTop + 18;
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 20px Roboto, Arial, sans-serif';
    ctx.textAlign = 'left';
    for (const line of titleLines) {
      ctx.fillText(line, paddingX, curHeaderY);
      curHeaderY += 25;
    }

    ctx.fillStyle = '#475569';
    ctx.font = '13px Roboto, Arial, sans-serif';
    const pageSuffix =
      pages.length > 1 ? ` · Trang ${pageIdx + 1}/${pages.length}` : '';
    const subWithPage =
      pageSuffix && subtitleLines.length > 0
        ? [
            ...subtitleLines.slice(0, -1),
            `${subtitleLines[subtitleLines.length - 1]}${pageSuffix}`,
          ]
        : subtitleLines;
    for (const line of subWithPage) {
      ctx.fillText(line, paddingX, curHeaderY);
      curHeaderY += 18;
    }

    const tableY = paddingTop + headerBlockH;
    drawRoundedRect(ctx, paddingX, tableY, tableW, tableHeaderH, 6);
    ctx.fillStyle = '#EFF6FF';
    ctx.fill();
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 12px Roboto, Arial, sans-serif';
    let curX = paddingX;
    columns.forEach((col, colIdx) => {
      const colW = col.width * scaleX;
      if (colIdx > 0) {
        ctx.beginPath();
        ctx.moveTo(curX, tableY);
        ctx.lineTo(curX, tableY + tableHeaderH);
        ctx.strokeStyle = '#CBD5E1';
        ctx.stroke();
      }
      const lines = wrappedHeaders[colIdx];
      const blockH = lines.length * lineH;
      const startY = tableY + (tableHeaderH - blockH) / 2 + 13;
      lines.forEach((line, lIdx) => {
        if (col.align === 'right') {
          ctx.textAlign = 'right';
          ctx.fillText(line, curX + colW - cellPadX, startY + lIdx * lineH);
        } else if (col.align === 'center') {
          ctx.textAlign = 'center';
          ctx.fillText(line, curX + colW / 2, startY + lIdx * lineH);
        } else {
          ctx.textAlign = 'left';
          ctx.fillText(line, curX + cellPadX, startY + lIdx * lineH);
        }
      });
      curX += colW;
    });

    let curRowY = tableY + tableHeaderH;
    if (pageRows.length === 0) {
      ctx.strokeStyle = '#E2E8F0';
      ctx.strokeRect(paddingX, curRowY, tableW, 48);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#64748B';
      ctx.font = '13px Roboto, Arial, sans-serif';
      ctx.fillText('Không có dữ liệu', paddingX + tableW / 2, curRowY + 29);
    } else {
      pageRows.forEach((layout, rIdx) => {
        const ry = curRowY;
        const rh = layout.height;
        if (rIdx % 2 === 1) {
          ctx.fillStyle = '#F8FAFC';
          ctx.fillRect(paddingX, ry, tableW, rh);
        }
        ctx.strokeStyle = '#E2E8F0';
        ctx.lineWidth = 1;
        ctx.strokeRect(paddingX, ry, tableW, rh);

        let cellX = paddingX;
        ctx.font = '12.5px Roboto, Arial, sans-serif';
        columns.forEach((col, cIdx) => {
          const colW = col.width * scaleX;
          if (cIdx > 0) {
            ctx.beginPath();
            ctx.moveTo(cellX, ry);
            ctx.lineTo(cellX, ry + rh);
            ctx.strokeStyle = '#E2E8F0';
            ctx.stroke();
          }
          const lines = layout.cells[cIdx];
          const textStartY = ry + cellPadY + 13;
          ctx.fillStyle = '#0F172A';
          lines.forEach((line, lIdx) => {
            if (col.align === 'right') {
              ctx.textAlign = 'right';
              ctx.fillText(line, cellX + colW - cellPadX, textStartY + lIdx * lineH);
            } else if (col.align === 'center') {
              ctx.textAlign = 'center';
              ctx.fillText(line, cellX + colW / 2, textStartY + lIdx * lineH);
            } else {
              ctx.textAlign = 'left';
              ctx.fillText(line, cellX + cellPadX, textStartY + lIdx * lineH);
            }
          });
          cellX += colW;
        });

        curRowY += rh;
      });
    }

    ctx.textAlign = 'left';
    ctx.fillStyle = '#64748B';
    ctx.font = '11.5px Roboto, Arial, sans-serif';
    ctx.fillText(
      `Xuất lúc ${new Intl.DateTimeFormat('vi-VN', {
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date())} · Tổng dữ liệu xuất: ${rows.length} dòng`,
      paddingX,
      canvasH - 12
    );

    return canvas;
  });
}

function buildPortraitPageCanvases(
  title: string,
  subtitle: string,
  columns: CanvasTableColumn[],
  rows: Array<Array<string | number>>,
  maxPageHeight: number
): HTMLCanvasElement[] {
  const paddingX = 22;
  const paddingTop = 22;
  const paddingBottom = 30;
  const canvasW = 780;
  const innerW = canvasW - paddingX * 2;
  const scale = 2;
  const cardGap = 10;

  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  if (!mCtx) throw new Error('Không thể khởi tạo canvas xuất tệp.');

  mCtx.font = 'bold 19px Roboto, Arial, sans-serif';
  const titleLines = wrapCanvasText(mCtx, title, innerW - 8);
  mCtx.font = '12.5px Roboto, Arial, sans-serif';
  const subtitleLines = wrapCanvasText(mCtx, subtitle, innerW - 8);
  const headerBlockH = titleLines.length * 24 + subtitleLines.length * 17 + 14;

  const hasSttCol = columns[0]?.header.trim().toUpperCase() === 'STT';
  const titleColIdx = hasSttCol && columns.length > 1 ? 1 : 0;
  const fieldStartIdx = titleColIdx + 1;
  const colGap = 14;
  const cardInnerPadX = 14;
  const halfColW = (innerW - cardInnerPadX * 2 - colGap) / 2;
  const fullColW = innerW - cardInnerPadX * 2;

  interface PortraitFieldLayout {
    label: string;
    lines: string[];
    wide: boolean;
    height: number;
  }
  interface PortraitCardLayout {
    badge: string;
    cardTitleLines: string[];
    cardHeaderH: number;
    gridRows: Array<{ left: PortraitFieldLayout; right?: PortraitFieldLayout; height: number }>;
    totalH: number;
  }

  const cardLayouts: PortraitCardLayout[] = rows.map((row, rIdx) => {
    const sttVal = hasSttCol ? String(row[0] ?? rIdx + 1) : String(rIdx + 1);
    const primaryVal = String(row[titleColIdx] ?? '—').trim() || '—';

    mCtx.font = 'bold 13.5px Roboto, Arial, sans-serif';
    const cardTitleLines = wrapCanvasText(
      mCtx,
      `#${sttVal} · ${primaryVal}`,
      innerW - cardInnerPadX * 2
    );
    const cardHeaderH = Math.max(32, cardTitleLines.length * 18 + 12);

    const fields: PortraitFieldLayout[] = [];
    for (let c = fieldStartIdx; c < columns.length; c += 1) {
      const label = columns[c]?.header || '';
      const val = String(row[c] ?? '').trim() || '—';
      mCtx.font = '12.5px Roboto, Arial, sans-serif';
      const valWidth = mCtx.measureText(val).width;
      const isLongField =
        valWidth > halfColW - 8 ||
        val.includes('\n') ||
        /ghi chú|cảnh báo|nội dung|chính sách|hàng đổi trả|tên hàng/i.test(label);
      const lines = wrapCanvasText(mCtx, val, isLongField ? fullColW : halfColW);
      const height = 16 + lines.length * 16 + 6;
      fields.push({ label, lines, wide: isLongField, height });
    }

    const gridRows: PortraitCardLayout['gridRows'] = [];
    let pendingHalf: PortraitFieldLayout | null = null;
    for (const f of fields) {
      if (f.wide) {
        if (pendingHalf) {
          gridRows.push({ left: pendingHalf, height: pendingHalf.height });
          pendingHalf = null;
        }
        gridRows.push({ left: f, height: f.height });
      } else if (!pendingHalf) {
        pendingHalf = f;
      } else {
        gridRows.push({
          left: pendingHalf,
          right: f,
          height: Math.max(pendingHalf.height, f.height),
        });
        pendingHalf = null;
      }
    }
    if (pendingHalf) {
      gridRows.push({ left: pendingHalf, height: pendingHalf.height });
    }

    const bodyH =
      gridRows.length === 0
        ? 10
        : gridRows.reduce((acc, g) => acc + g.height, 0) + 12;
    const totalH = cardHeaderH + bodyH;

    return {
      badge: `#${sttVal}`,
      cardTitleLines,
      cardHeaderH,
      gridRows,
      totalH,
    };
  });

  const fixedChromeH = paddingTop + headerBlockH + paddingBottom + 20;
  const maxBodyH = Math.max(480, maxPageHeight - fixedChromeH);

  const pages: PortraitCardLayout[][] = [];
  if (cardLayouts.length === 0) {
    pages.push([]);
  } else {
    let current: PortraitCardLayout[] = [];
    let currentH = 0;
    for (const card of cardLayouts) {
      const nextAdd = card.totalH + (current.length > 0 ? cardGap : 0);
      if (current.length > 0 && currentH + nextAdd > maxBodyH) {
        pages.push(current);
        current = [card];
        currentH = card.totalH;
      } else {
        current.push(card);
        currentH += nextAdd;
      }
    }
    if (current.length > 0) pages.push(current);
  }

  return pages.map((pageCards, pageIdx) => {
    const bodyH =
      pageCards.length === 0
        ? 56
        : pageCards.reduce((sum, c) => sum + c.totalH, 0) +
          Math.max(0, pageCards.length - 1) * cardGap;

    const canvasH = fixedChromeH + bodyH;
    const canvas = document.createElement('canvas');
    canvas.width = canvasW * scale;
    canvas.height = canvasH * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Không thể khởi tạo canvas xuất tệp.');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, canvasW, canvasH);

    // Header bar
    let curHeaderY = paddingTop + 16;
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 19px Roboto, Arial, sans-serif';
    ctx.textAlign = 'left';
    for (const line of titleLines) {
      ctx.fillText(line, paddingX, curHeaderY);
      curHeaderY += 24;
    }

    ctx.fillStyle = '#475569';
    ctx.font = '12.5px Roboto, Arial, sans-serif';
    const pageSuffix =
      pages.length > 1 ? ` · Trang ${pageIdx + 1}/${pages.length}` : '';
    const subWithPage =
      pageSuffix && subtitleLines.length > 0
        ? [
            ...subtitleLines.slice(0, -1),
            `${subtitleLines[subtitleLines.length - 1]}${pageSuffix}`,
          ]
        : subtitleLines;
    for (const line of subWithPage) {
      ctx.fillText(line, paddingX, curHeaderY);
      curHeaderY += 17;
    }

    let curY = paddingTop + headerBlockH;

    if (pageCards.length === 0) {
      drawRoundedRect(ctx, paddingX, curY, innerW, 56, 10);
      ctx.fillStyle = '#FFFFFF';
      ctx.fill();
      ctx.strokeStyle = '#E2E8F0';
      ctx.stroke();
      ctx.fillStyle = '#64748B';
      ctx.font = '13px Roboto, Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Không có dữ liệu', paddingX + innerW / 2, curY + 33);
    } else {
      for (const card of pageCards) {
        drawRoundedRect(ctx, paddingX, curY, innerW, card.totalH, 10);
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();
        ctx.strokeStyle = '#CBD5E1';
        ctx.lineWidth = 1;
        ctx.stroke();

        // Card Header Strip
        drawRoundedRect(ctx, paddingX, curY, innerW, card.cardHeaderH, 10);
        ctx.fillStyle = '#EFF6FF';
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(paddingX, curY + card.cardHeaderH);
        ctx.lineTo(paddingX + innerW, curY + card.cardHeaderH);
        ctx.strokeStyle = '#DBEAFE';
        ctx.stroke();

        ctx.fillStyle = '#0F172A';
        ctx.font = 'bold 13.5px Roboto, Arial, sans-serif';
        ctx.textAlign = 'left';
        card.cardTitleLines.forEach((line, lIdx) => {
          ctx.fillText(line, paddingX + cardInnerPadX, curY + 21 + lIdx * 18);
        });

        let fieldY = curY + card.cardHeaderH + 10;
        for (const rowGrid of card.gridRows) {
          const drawField = (field: PortraitFieldLayout, fx: number) => {
            ctx.fillStyle = '#64748B';
            ctx.font = 'bold 10.5px Roboto, Arial, sans-serif';
            ctx.fillText(field.label, fx, fieldY + 10);

            ctx.fillStyle = '#0F172A';
            ctx.font = '12.5px Roboto, Arial, sans-serif';
            field.lines.forEach((line, lIdx) => {
              ctx.fillText(line, fx, fieldY + 26 + lIdx * 16);
            });
          };

          drawField(rowGrid.left, paddingX + cardInnerPadX);
          if (rowGrid.right) {
            drawField(rowGrid.right, paddingX + cardInnerPadX + halfColW + colGap);
          }
          fieldY += rowGrid.height;
        }

        curY += card.totalH + cardGap;
      }
    }

    ctx.textAlign = 'left';
    ctx.fillStyle = '#64748B';
    ctx.font = '11.5px Roboto, Arial, sans-serif';
    ctx.fillText(
      `Xuất lúc ${new Intl.DateTimeFormat('vi-VN', {
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date())} · Tổng dữ liệu xuất: ${rows.length} dòng`,
      paddingX,
      canvasH - 10
    );

    return canvas;
  });
}

function triggerDownloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportTableToPng(
  title: string,
  subtitle: string,
  columns: CanvasTableColumn[],
  rows: Array<Array<string | number>>,
  filename: string,
  orientation: ExportOrientation = 'landscape'
): Promise<string> {
  if (typeof document !== 'undefined' && 'fonts' in document) {
    await document.fonts.ready;
  }
  const canvases =
    orientation === 'portrait'
      ? buildPortraitPageCanvases(title, subtitle, columns, rows, 1380)
      : buildLandscapePageCanvases(title, subtitle, columns, rows, 1500);

  for (let idx = 0; idx < canvases.length; idx += 1) {
    const canvas = canvases[idx];
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Không thể tạo ảnh PNG.'))),
        'image/png'
      );
    });
    const outName =
      canvases.length === 1
        ? filename
        : filename.replace(/\.png$/i, `_P${idx + 1}.png`);
    triggerDownloadBlob(blob, outName);
  }
  return filename;
}

export async function exportTableToPdf(
  title: string,
  subtitle: string,
  columns: CanvasTableColumn[],
  rows: Array<Array<string | number>>,
  filename: string,
  orientation: ExportOrientation = 'landscape'
): Promise<string> {
  if (typeof document !== 'undefined' && 'fonts' in document) {
    await document.fonts.ready;
  }
  const canvases =
    orientation === 'portrait'
      ? buildPortraitPageCanvases(title, subtitle, columns, rows, 1080)
      : buildLandscapePageCanvases(title, subtitle, columns, rows, 760);

  const doc = new jsPDF({
    orientation,
    unit: 'pt',
    format: 'a4',
  });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 18;

  canvases.forEach((canvas, idx) => {
    if (idx > 0) doc.addPage();
    const imgData = canvas.toDataURL('image/png');
    const availW = pageW - margin * 2;
    const availH = pageH - margin * 2;
    const ratio = Math.min(availW / canvas.width, availH / canvas.height);
    const drawW = canvas.width * ratio;
    const drawH = canvas.height * ratio;
    const offsetX = margin + (availW - drawW) / 2;
    doc.addImage(imgData, 'PNG', offsetX, margin, drawW, drawH);
  });

  doc.save(filename);
  return filename;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}
