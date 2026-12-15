import type { ReturnRecordItem, ReturnWithdrawalAlertItem } from '../types';

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2100) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const d = new Date(year, month - 1, day);
  return (
    d.getFullYear() === year &&
    d.getMonth() === month - 1 &&
    d.getDate() === day
  );
}

function toYmdStrict(year: number, month: number, day: number): string | null {
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Extracts all day-level calendar dates (YYYY-MM-DD) found in free-form Vietnamese product text.
 * Supports:
 * - YYYY-MM-DD, YYYY/MM/DD, YYYY.MM.DD
 * - DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
 * - DD/MM/YY, DD-MM-YY, DD.MM.YY (2-digit year -> 20YY)
 * Ignores month-only strings like 08/2026 since they do not have a specific day for 1-day-prior alerts.
 */
export function extractDayDatesFromText(text: string): string[] {
  const source = (text || '').trim();
  if (!source) return [];

  const found: string[] = [];
  const seen = new Set<string>();
  const addDate = (ymd: string | null) => {
    if (ymd && !seen.has(ymd)) {
      seen.add(ymd);
      found.push(ymd);
    }
  };

  // 1. YYYY[-/.]MM[-/.]DD
  const ymdRegex = /(?<!\d)(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g;
  for (const match of source.matchAll(ymdRegex)) {
    addDate(toYmdStrict(Number(match[1]), Number(match[2]), Number(match[3])));
  }

  // 2. DD[-/.]MM[-/.]YYYY
  const dmy4Regex = /(?<!\d)(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})(?!\d)/g;
  for (const match of source.matchAll(dmy4Regex)) {
    addDate(toYmdStrict(Number(match[3]), Number(match[2]), Number(match[1])));
  }

  // 3. DD[-/.]MM[-/.]YY (must not be preceded/followed by digits or separators that belong to 4-digit dates)
  const dmy2Regex = /(?<![\d./-])(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})(?![\d./-])/g;
  for (const match of source.matchAll(dmy2Regex)) {
    addDate(toYmdStrict(2000 + Number(match[3]), Number(match[2]), Number(match[1])));
  }

  return found;
}

/**
 * Finds return records (progress !== 'completed') containing items whose expiry date matches targetYmd
 * (typically tomorrow, i.e., 1 day before the item's expiry date).
 */
export function extractReturnWithdrawalAlerts(
  records: ReturnRecordItem[],
  targetYmd: string
): ReturnWithdrawalAlertItem[] {
  if (!targetYmd) return [];
  const alerts: ReturnWithdrawalAlertItem[] = [];

  for (const record of records) {
    if (record.progress === 'completed') continue;
    const rawLines = (record.productSummary || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (rawLines.length === 0) continue;

    rawLines.forEach((line, idx) => {
      const dates = extractDayDatesFromText(line);
      if (dates.includes(targetYmd)) {
        alerts.push({
          id: `${record.id}::${idx}`,
          recordId: record.id,
          ptCode: record.ptCode,
          supplierSystemName: record.supplierSystemName,
          itemSummary: line,
          fullProductSummary: record.productSummary,
          expDate: targetYmd,
          returnMethod: record.returnMethod,
          reportedDate: record.reportedDate,
          progress: record.progress,
        });
      }
    });
  }

  alerts.sort((a, b) => {
    const supCmp = a.supplierSystemName.localeCompare(b.supplierSystemName, 'vi', {
      sensitivity: 'base',
    });
    if (supCmp !== 0) return supCmp;
    return a.itemSummary.localeCompare(b.itemSummary, 'vi', { sensitivity: 'base' });
  });

  return alerts;
}
