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
  newDiscountRate: number,
  isBuyOneGetOne = false
): number {
  const basePrice = Math.max(0, Math.round(Number(regularPrice) || 0));
  if (isBuyOneGetOne) {
    return basePrice;
  }
  const rate = Math.max(0, Math.min(100, Number(newDiscountRate) || 0));
  return Math.round(basePrice - basePrice * (rate / 100));
}

export function calcProposalLineTotals(
  quantity: number,
  regularPrice: number,
  newDiscountRate: number,
  isBuyOneGetOne = false
): {
  promoPrice: number;
  totalRegularPrice: number;
  totalPromoPrice: number;
} {
  const qty = Math.max(0, Math.round(Number(quantity) || 0));
  const base = Math.max(0, Math.round(Number(regularPrice) || 0));
  const promoPrice = calcProposalPromoPrice(base, newDiscountRate, isBuyOneGetOne);
  return {
    promoPrice,
    totalRegularPrice: qty * base,
    totalPromoPrice: qty * promoPrice,
  };
}

export function formatProposalDiscountLabel(
  newDiscountRate: number,
  isBuyOneGetOne = false
): string {
  if (isBuyOneGetOne) {
    return 'Mua 1 tặng 1';
  }
  const rate = Math.max(0, Math.min(100, Number(newDiscountRate) || 0));
  return `${rate}%`;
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

export function stripExpiryPromoNoteTag(
  existingNote: string | null | undefined
): string {
  const raw = String(existingNote || '').trim();
  if (!raw) return '';
  return raw
    .replace(
      /(?:\s*·\s*)?(?:Đã đề xuất CTKM|Đề xuất CTKM)\s*\([^)]*\)/gi,
      ''
    )
    .replace(/^\s*·\s*|\s*·\s*$/g, '')
    .trim();
}

export function buildExpiryPromoNoteTag(
  newDiscountRate: number,
  status: 'pending' | 'approved' | 'rejected',
  _rejectionReason = '',
  isBuyOneGetOne = false
): string {
  // Only approved CTKM proposals are displayed in Expiry Control notes
  if (status !== 'approved') {
    return '';
  }
  if (isBuyOneGetOne) {
    return 'Đã đề xuất CTKM (Mua 1 tặng 1 - Đã duyệt)';
  }
  const rate = Math.max(0, Math.min(100, Number(newDiscountRate) || 0));
  return `Đã đề xuất CTKM (Tỷ lệ KM ${rate}% - Đã duyệt)`;
}

export function mergeExpiryPromoNote(
  existingNote: string | null | undefined,
  newDiscountRate: number,
  status: 'pending' | 'approved' | 'rejected',
  rejectionReason = '',
  isBuyOneGetOne = false
): string {
  const stripped = stripExpiryPromoNoteTag(existingNote);
  const tag = buildExpiryPromoNoteTag(
    newDiscountRate,
    status,
    rejectionReason,
    isBuyOneGetOne
  );
  if (!tag) return stripped;
  return stripped ? `${stripped} · ${tag}` : tag;
}

export function normalizePromoCodeKey(rawCode: string | null | undefined): string {
  return String(rawCode || '')
    .trim()
    .replace(/\s+/g, '')
    .toLowerCase();
}

export interface PromoProposalDuplicateCriteria {
  productCode: string | null | undefined;
  expDate: string | null | undefined;
  oldDiscountRate?: number | null;
  isOldBuyOneGetOne?: boolean | null;
  isParallelPromo?: boolean | null;
  proposalDate?: string | null;
  staffUid?: string | null;
  staffEmail?: string | null;
  staffShortName?: string | null;
}

function normalizeUserFold(val: string | null | undefined): string {
  return String(val || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ');
}

function isSamePromoProposalUser(
  a: {
    staffEmail?: string | null;
    staffUid?: string | null;
    staffShortName?: string | null;
  },
  b: {
    staffEmail?: string | null;
    staffUid?: string | null;
    staffShortName?: string | null;
  }
): boolean {
  const aEmail = String(a.staffEmail || '').trim().toLowerCase();
  const bEmail = String(b.staffEmail || '').trim().toLowerCase();
  if (aEmail && bEmail) {
    return aEmail === bEmail;
  }
  const aUid = String(a.staffUid || '').trim();
  const bUid = String(b.staffUid || '').trim();
  if (aUid && bUid && aUid === bUid) {
    return true;
  }
  const aShort = normalizeUserFold(a.staffShortName);
  const bShort = normalizeUserFold(b.staffShortName);
  if (aShort && bShort) {
    return aShort === bShort;
  }
  return false;
}

export function findMatchingPromoProposals<
  T extends {
    id: string;
    productCode: string;
    expDate: string;
    oldDiscountRate?: number;
    isOldBuyOneGetOne?: boolean;
    isParallelPromo?: boolean;
    proposalDate?: string;
    staffUid?: string;
    staffEmail?: string;
    staffShortName?: string;
  },
>(
  proposals: T[],
  criteria: PromoProposalDuplicateCriteria,
  excludeId?: string | null
): T[] {
  const targetCode = normalizePromoCodeKey(criteria.productCode);
  if (!targetCode) return [];
  const targetExp = String(criteria.expDate || '').trim();
  const targetOldBogo = Boolean(criteria.isOldBuyOneGetOne);
  const targetOldRate = targetOldBogo
    ? 0
    : Math.round(
        Math.max(0, Math.min(100, Number(criteria.oldDiscountRate) || 0)) * 100
      );
  const targetParallel = Boolean(criteria.isParallelPromo);
  const targetDate = String(criteria.proposalDate || '').trim();
  if (!targetDate) return [];

  return proposals.filter((p) => {
    if (excludeId && p.id === excludeId) return false;
    if (normalizePromoCodeKey(p.productCode) !== targetCode) return false;
    if (String(p.expDate || '').trim() !== targetExp) return false;
    if (String(p.proposalDate || '').trim() !== targetDate) return false;
    if (Boolean(p.isParallelPromo) !== targetParallel) return false;

    const pOldBogo = Boolean(p.isOldBuyOneGetOne);
    if (pOldBogo !== targetOldBogo) return false;
    if (!targetOldBogo) {
      const pOldRate = Math.round(
        Math.max(0, Math.min(100, Number(p.oldDiscountRate) || 0)) * 100
      );
      if (pOldRate !== targetOldRate) return false;
    }

    return isSamePromoProposalUser(p, criteria);
  });
}
