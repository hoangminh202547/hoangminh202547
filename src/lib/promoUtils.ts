export const BUY_1_GET_1_RATE = 0;

export function isBuyOneGetOneRate(discountRate: number | null | undefined): boolean {
  return Math.round(Number(discountRate) || 0) <= 0;
}

export function calcPromoPrice(regularPrice: number, discountRate: number): number {
  const basePrice = Math.max(0, Number(regularPrice) || 0);
  if (isBuyOneGetOneRate(discountRate)) {
    return Math.round(basePrice);
  }
  const rate = Math.max(0, Math.min(100, Number(discountRate) || 0));
  return Math.round(basePrice * (1 - rate / 100));
}

export function formatDiscountRateLabel(discountRate: number | null | undefined): string {
  if (isBuyOneGetOneRate(discountRate)) {
    return 'Mua 1 tặng 1';
  }
  return `${Number(discountRate)}%`;
}

export function parsePromotionDiscountRate(rawCell: unknown): number {
  if (typeof rawCell === 'number' && Number.isFinite(rawCell)) {
    return Math.max(0, Math.min(100, rawCell));
  }
  const raw = rawCell === null || rawCell === undefined ? '' : String(rawCell).trim();
  if (!raw) return 0;

  const folded = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    /mua\s*1\s*tang\s*1/.test(folded) ||
    /1\s*tang\s*1/.test(folded) ||
    /\bm1t1\b/.test(folded) ||
    /\bbogo\b/.test(folded) ||
    /^1\s*\+\s*1$/.test(folded)
  ) {
    return BUY_1_GET_1_RATE;
  }

  const cleaned = raw.replace(/[^\d.,-]/g, '').replace(/,/g, '');
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, num));
}

export function calcProposalPromoPrice(
  regularPrice: number,
  newDiscountRate: number
): number {
  const basePrice = Math.max(0, Number(regularPrice) || 0);
  const rate = Math.max(0, Math.min(100, Number(newDiscountRate) || 0));
  return Math.round(basePrice - basePrice * (rate / 100));
}

export function calcProposalLineTotals(
  quantity: number,
  regularPrice: number,
  newDiscountRate: number
): {
  promoPrice: number;
  totalRegularPrice: number;
  totalPromoPrice: number;
} {
  const qty = Math.max(0, Math.round(Number(quantity) || 0));
  const base = Math.max(0, Math.round(Number(regularPrice) || 0));
  const promoPrice = calcProposalPromoPrice(base, newDiscountRate);
  return {
    promoPrice,
    totalRegularPrice: qty * base,
    totalPromoPrice: qty * promoPrice,
  };
}

export function stripTrailingBadgeB(rawName: string): string {
  return String(rawName || '')
    .trim()
    .replace(/\s*\(B\)\s*$/i, '')
    .trim();
}

export function formatProposalProductName(
  productName: string,
  isParallelPromo: boolean
): string {
  const clean = stripTrailingBadgeB(productName);
  if (!clean) return '';
  return isParallelPromo ? `${clean} (B)` : clean;
}

export function buildExpiryPromoNoteTag(
  newDiscountRate: number,
  status: 'pending' | 'approved' | 'rejected',
  rejectionReason = ''
): string {
  const rate = Math.max(0, Math.min(100, Number(newDiscountRate) || 0));
  if (status === 'approved') {
    return `Đã đề xuất CTKM (Tỷ lệ KM ${rate}% - Đã duyệt)`;
  }
  if (status === 'rejected') {
    const cleanReason = String(rejectionReason || '').trim();
    return cleanReason
      ? `Đề xuất CTKM (Tỷ lệ KM ${rate}% - Từ chối: ${cleanReason})`
      : `Đề xuất CTKM (Tỷ lệ KM ${rate}% - Từ chối)`;
  }
  return `Đã đề xuất CTKM (Tỷ lệ KM ${rate}% - Chờ duyệt)`;
}

export function mergeExpiryPromoNote(
  existingNote: string | null | undefined,
  newDiscountRate: number,
  status: 'pending' | 'approved' | 'rejected',
  rejectionReason = ''
): string {
  const tag = buildExpiryPromoNoteTag(newDiscountRate, status, rejectionReason);
  const raw = String(existingNote || '').trim();
  const stripped = raw
    .replace(
      /(?:\s*·\s*)?(?:Đã đề xuất CTKM|Đề xuất CTKM)\s*\([^)]*\)/gi,
      ''
    )
    .replace(/^\s*·\s*|\s*·\s*$/g, '')
    .trim();
  return stripped ? `${stripped} · ${tag}` : tag;
}


