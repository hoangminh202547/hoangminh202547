import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  writeBatch,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { OperationType, auth, db, handleFirestoreError } from './firebase';
import { extractShortStaffName } from './permissions';
import { calcProposalLineTotals, stripTrailingBadgeB } from './promoUtils';
import type { PromoProposalItem, PromoProposalStatus } from '../types';

function toIso(val: unknown): string | null {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof (val as Timestamp).toDate === 'function') {
    return (val as Timestamp).toDate().toISOString();
  }
  if (val instanceof Date) return val.toISOString();
  return null;
}

function buildMemberUids(primaryUid: string): string[] {
  const actorUid = auth.currentUser?.uid || primaryUid;
  const set = new Set<string>();
  if (primaryUid && /^[a-zA-Z0-9_-]+$/.test(primaryUid)) set.add(primaryUid);
  if (actorUid && /^[a-zA-Z0-9_-]+$/.test(actorUid)) set.add(actorUid);
  return Array.from(set);
}

function normalizeProposalStatus(raw: unknown): PromoProposalStatus {
  if (raw === 'pending' || raw === 'approved' || raw === 'rejected') {
    return raw;
  }
  // Backward compatibility for records created before approval workflow
  return 'approved';
}

function mapPromoProposal(
  id: string,
  data: Record<string, unknown>
): PromoProposalItem {
  const quantity = Math.max(1, Math.round(Number(data.quantity) || 1));
  const regularPrice = Math.max(0, Math.round(Number(data.regularPrice) || 0));
  const isOldBuyOneGetOne = Boolean(data.isOldBuyOneGetOne);
  const isBuyOneGetOne = Boolean(data.isBuyOneGetOne);
  const oldDiscountRate = isOldBuyOneGetOne
    ? 0
    : Math.max(0, Math.min(100, Number(data.oldDiscountRate) || 0));
  const newDiscountRate = isBuyOneGetOne
    ? 0
    : Math.max(0, Math.min(100, Number(data.newDiscountRate) || 0));
  const computed = calcProposalLineTotals(
    quantity,
    regularPrice,
    newDiscountRate,
    isBuyOneGetOne
  );

  return {
    id,
    proposalDate: String(data.proposalDate || ''),
    staffUid: String(data.staffUid || ''),
    staffEmail: String(data.staffEmail || ''),
    staffShortName: extractShortStaffName(
      String(data.staffShortName || ''),
      String(data.staffEmail || '')
    ),
    productCode: String(data.productCode || ''),
    barcode: String(data.barcode || ''),
    productName: stripTrailingBadgeB(String(data.productName || '')),
    isParallelPromo: Boolean(data.isParallelPromo),
    unit: String(data.unit || 'Hộp'),
    quantity,
    expDate: String(data.expDate || ''),
    oldDiscountRate,
    isOldBuyOneGetOne,
    newDiscountRate,
    isBuyOneGetOne,
    regularPrice,
    promoPrice: isBuyOneGetOne
      ? regularPrice
      : typeof data.promoPrice === 'number' && Number.isFinite(data.promoPrice)
        ? Math.max(0, Math.round(data.promoPrice))
        : computed.promoPrice,
    totalRegularPrice:
      typeof data.totalRegularPrice === 'number' &&
      Number.isFinite(data.totalRegularPrice)
        ? Math.max(0, Math.round(data.totalRegularPrice))
        : computed.totalRegularPrice,
    totalPromoPrice:
      typeof data.totalPromoPrice === 'number' &&
      Number.isFinite(data.totalPromoPrice)
        ? Math.max(0, Math.round(data.totalPromoPrice))
        : computed.totalPromoPrice,
    reason: String(data.reason || ''),
    status: normalizeProposalStatus(data.status),
    sourceExpiryId:
      typeof data.sourceExpiryId === 'string' && data.sourceExpiryId.trim()
        ? data.sourceExpiryId.trim()
        : null,
    approvedBy: String(data.approvedBy || ''),
    approvedAt: toIso(data.approvedAt),
    rejectionReason: String(data.rejectionReason || ''),
    memberUids: Array.isArray(data.memberUids)
      ? data.memberUids.filter((x): x is string => typeof x === 'string')
      : [],
    createdBy: String(data.createdBy || ''),
    updatedBy: String(data.updatedBy || ''),
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt),
  };
}

export function subscribePromoProposals(
  onData: (rows: PromoProposalItem[]) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  const path = 'promoProposals';
  const q = query(
    collection(db, path),
    orderBy('proposalDate', 'desc'),
    limit(500)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs.map((d) =>
        mapPromoProposal(d.id, d.data() as Record<string, unknown>)
      );
      items.sort((a, b) => {
        const dateCmp = b.proposalDate.localeCompare(a.proposalDate);
        if (dateCmp !== 0) return dateCmp;
        return (b.createdAt || '').localeCompare(a.createdAt || '');
      });
      onData(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        if (onError) onError(wrapped);
      }
    }
  );
}

export interface PromoProposalInput {
  proposalDate: string;
  staffUid: string;
  staffEmail: string;
  staffShortName: string;
  productCode: string;
  barcode: string;
  productName: string;
  isParallelPromo: boolean;
  unit: string;
  quantity: number;
  expDate: string;
  oldDiscountRate: number;
  isOldBuyOneGetOne?: boolean;
  newDiscountRate: number;
  isBuyOneGetOne?: boolean;
  regularPrice: number;
  reason: string;
  status?: PromoProposalStatus;
  sourceExpiryId?: string | null;
  approvedBy?: string;
  rejectionReason?: string;
  updatedBy: string;
}

function normalizeProposalPayload(input: PromoProposalInput) {
  const actorUid = auth.currentUser?.uid || input.staffUid;
  const cleanStaffUid = /^[a-zA-Z0-9_-]+$/.test(input.staffUid)
    ? input.staffUid.slice(0, 128)
    : actorUid;
  const quantity = Math.max(
    1,
    Math.min(999999, Math.round(Number(input.quantity) || 1))
  );
  const regularPrice = Math.max(
    0,
    Math.min(1000000000, Math.round(Number(input.regularPrice) || 0))
  );
  const isOldBuyOneGetOne = Boolean(input.isOldBuyOneGetOne);
  const isBuyOneGetOne = Boolean(input.isBuyOneGetOne);
  const oldDiscountRate = isOldBuyOneGetOne
    ? 0
    : Math.max(0, Math.min(100, Number(input.oldDiscountRate) || 0));
  const newDiscountRate = isBuyOneGetOne
    ? 0
    : Math.max(0, Math.min(100, Number(input.newDiscountRate) || 0));
  const totals = calcProposalLineTotals(
    quantity,
    regularPrice,
    newDiscountRate,
    isBuyOneGetOne
  );

  const cleanShortName = (
    extractShortStaffName(input.staffShortName, input.staffEmail) || 'NV'
  ).slice(0, 80);

  const cleanSourceExpiryId =
    input.sourceExpiryId && input.sourceExpiryId.trim()
      ? input.sourceExpiryId.trim().slice(0, 128)
      : null;

  return {
    proposalDate: input.proposalDate.trim().slice(0, 10),
    staffUid: cleanStaffUid,
    staffEmail: input.staffEmail.trim().toLowerCase().slice(0, 254),
    staffShortName: cleanShortName,
    productCode: input.productCode.trim().slice(0, 80),
    barcode: input.barcode.trim().slice(0, 80),
    productName: stripTrailingBadgeB(input.productName).slice(0, 240),
    isParallelPromo: Boolean(input.isParallelPromo),
    unit: (input.unit.trim() || 'Hộp').slice(0, 40),
    quantity,
    expDate: input.expDate.trim().slice(0, 10),
    oldDiscountRate: Math.round(oldDiscountRate * 100) / 100,
    isOldBuyOneGetOne,
    newDiscountRate: Math.round(newDiscountRate * 100) / 100,
    isBuyOneGetOne,
    regularPrice,
    promoPrice: totals.promoPrice,
    totalRegularPrice: totals.totalRegularPrice,
    totalPromoPrice: totals.totalPromoPrice,
    reason: input.reason.trim().slice(0, 500),
    sourceExpiryId: cleanSourceExpiryId,
    memberUids: buildMemberUids(cleanStaffUid),
    updatedBy: (input.updatedBy || auth.currentUser?.email || '')
      .trim()
      .toLowerCase()
      .slice(0, 254),
  };
}

export async function createPromoProposal(
  input: PromoProposalInput
): Promise<string> {
  const actorUid = auth.currentUser?.uid;
  if (!actorUid) {
    throw new Error('Phiên đăng nhập Firebase chưa sẵn sàng.');
  }
  const path = 'promoProposals';
  const payload = normalizeProposalPayload(input);
  const targetStatus: PromoProposalStatus =
    input.status === 'approved' ? 'approved' : 'pending';
  const cleanApprovedBy =
    targetStatus === 'approved'
      ? (input.approvedBy || payload.staffShortName || 'Quản lý').slice(0, 120)
      : '';

  try {
    const docRef = await addDoc(collection(db, path), {
      ...payload,
      status: targetStatus,
      approvedBy: cleanApprovedBy,
      approvedAt: targetStatus === 'approved' ? serverTimestamp() : null,
      rejectionReason: '',
      createdBy: actorUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return docRef.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updatePromoProposal(
  proposalId: string,
  input: PromoProposalInput
): Promise<void> {
  const path = `promoProposals/${proposalId}`;
  const payload = normalizeProposalPayload(input);
  try {
    const updateData: Record<string, unknown> = {
      ...payload,
      rejectionReason:
        input.status === 'rejected'
          ? (input.rejectionReason || '').trim().slice(0, 500)
          : input.status === 'approved' || input.status === 'pending'
            ? ''
            : (input.rejectionReason ?? '').trim().slice(0, 500),
      updatedAt: serverTimestamp(),
    };
    if (input.status) {
      updateData.status = input.status;
      if (input.status === 'pending') {
        updateData.approvedBy = '';
        updateData.approvedAt = null;
      } else if (input.approvedBy !== undefined) {
        updateData.approvedBy = input.approvedBy.slice(0, 120);
        updateData.approvedAt = serverTimestamp();
      }
    }
    await updateDoc(doc(db, 'promoProposals', proposalId), updateData);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function reviewPromoProposal(
  proposalId: string,
  decision: 'approved' | 'rejected',
  approverShortName: string,
  actorEmail: string,
  rejectionReason = ''
): Promise<void> {
  const path = `promoProposals/${proposalId}`;
  const cleanApprover = (
    extractShortStaffName(approverShortName, actorEmail) || 'Quản lý'
  ).slice(0, 120);
  const cleanRejectionReason =
    decision === 'rejected' ? rejectionReason.trim().slice(0, 500) : '';
  if (decision === 'rejected' && !cleanRejectionReason) {
    throw new Error('Vui lòng nhập ghi chú lý do không duyệt đề xuất.');
  }
  try {
    await updateDoc(doc(db, 'promoProposals', proposalId), {
      status: decision,
      approvedBy: cleanApprover,
      approvedAt: serverTimestamp(),
      rejectionReason: cleanRejectionReason,
      updatedBy: actorEmail.trim().toLowerCase().slice(0, 254),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function approvePromoProposalsBatch(
  proposalIds: string[],
  approverShortName: string,
  actorEmail: string
): Promise<void> {
  if (proposalIds.length === 0) return;
  const path = 'promoProposals';
  const cleanApprover = (
    extractShortStaffName(approverShortName, actorEmail) || 'Quản lý'
  ).slice(0, 120);
  const cleanUpdater = actorEmail.trim().toLowerCase().slice(0, 254);

  try {
    const batch = writeBatch(db);
    for (const id of proposalIds.slice(0, 400)) {
      batch.update(doc(db, path, id), {
        status: 'approved',
        approvedBy: cleanApprover,
        approvedAt: serverTimestamp(),
        rejectionReason: '',
        updatedBy: cleanUpdater,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deletePromoProposal(proposalId: string): Promise<void> {
  const path = `promoProposals/${proposalId}`;
  try {
    await deleteDoc(doc(db, 'promoProposals', proposalId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function deletePromoProposalsBatch(
  proposalIds: string[]
): Promise<void> {
  if (proposalIds.length === 0) return;
  const path = 'promoProposals';
  try {
    const batch = writeBatch(db);
    for (const id of proposalIds.slice(0, 400)) {
      batch.delete(doc(db, path, id));
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
