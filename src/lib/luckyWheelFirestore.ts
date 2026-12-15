import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { OperationType, auth, db, handleFirestoreError } from './firebase';
import type {
  LuckyWheelPrize,
  LuckyWheelResult,
  LuckyWheelTopic,
} from '../types';

export const LUCKY_WHEEL_COLORS = [
  '#0284C7',
  '#059669',
  '#D97706',
  '#E11D48',
  '#4F46E5',
  '#0D9488',
  '#EA580C',
  '#7C3AED',
  '#2563EB',
  '#65A30D',
  '#DB2777',
  '#0891B2',
];

function toIso(val: unknown): string | null {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof (val as Timestamp).toDate === 'function') {
    return (val as Timestamp).toDate().toISOString();
  }
  if (val instanceof Date) return val.toISOString();
  return null;
}

function sanitizeId(raw: string, fallback = 'item'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  return cleaned || fallback;
}

export function generateLuckyWheelPrizeId(index = 0): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `prize_${Date.now().toString(36)}_${index}_${rand}`;
}

function normalizeHexColor(raw: unknown, fallbackIdx = 0): string {
  const str = String(raw || '').trim();
  if (/^#[0-9A-Fa-f]{6}$/.test(str)) {
    return str.toUpperCase();
  }
  return LUCKY_WHEEL_COLORS[fallbackIdx % LUCKY_WHEEL_COLORS.length];
}

function buildMemberUids(primaryUid: string, extraUids: string[] = []): string[] {
  const actorUid = auth.currentUser?.uid || primaryUid;
  const set = new Set<string>();
  if (primaryUid && /^[a-zA-Z0-9_-]+$/.test(primaryUid)) set.add(primaryUid);
  if (actorUid && /^[a-zA-Z0-9_-]+$/.test(actorUid)) set.add(actorUid);
  for (const u of extraUids) {
    if (u && /^[a-zA-Z0-9_-]+$/.test(u) && set.size < 180) {
      set.add(u);
    }
  }
  return Array.from(set);
}

export function formatLuckyWheelFirestoreError(
  err: unknown,
  fallback: string
): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  let inner = raw;
  if (raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        inner = parsed.error;
      }
    } catch {
      // Keep raw string
    }
  }
  const lower = inner.toLowerCase();
  if (
    lower.includes('permission-denied') ||
    lower.includes('missing or insufficient permissions')
  ) {
    return `${fallback}: Tài khoản Google chưa đủ quyền hoặc chưa đồng bộ quyền trên Firestore. Lưu ý: chỉ Giám sát / Quản lý mới có quyền xóa kết quả quay.`;
  }
  if (lower.includes('aborted') || lower.includes('contention')) {
    return `${fallback}: Dữ liệu vòng quay vừa được người khác cập nhật đồng thời, vui lòng thử lại.`;
  }
  if (lower.includes('unauthenticated') || lower.includes('phiên google auth')) {
    return `${fallback}: Phiên Google Auth chưa sẵn sàng hoặc đã hết hạn. Vui lòng kết nối lại Google.`;
  }
  if (
    lower.includes('unavailable') ||
    lower.includes('offline') ||
    lower.includes('network')
  ) {
    return `${fallback}: Không thể kết nối máy chủ Firestore. Vui lòng kiểm tra mạng và thử lại.`;
  }
  return inner ? `${fallback}: ${inner}` : fallback;
}

function mapTopic(id: string, data: Record<string, unknown>): LuckyWheelTopic {
  const rawOrder = Array.isArray(data.prizeOrder)
    ? data.prizeOrder.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : [];
  const rawMap =
    data.prizeMap && typeof data.prizeMap === 'object'
      ? (data.prizeMap as Record<string, Record<string, unknown>>)
      : {};

  const seen = new Set<string>();
  const prizes: LuckyWheelPrize[] = [];

  for (const pid of rawOrder) {
    if (seen.has(pid)) continue;
    const entry = rawMap[pid];
    if (!entry || typeof entry !== 'object') continue;
    seen.add(pid);
    const total = Math.max(0, Math.min(10000, Math.round(Number(entry.total) || 0)));
    const remaining = Math.max(
      0,
      Math.min(total, Math.round(Number(entry.remaining) || 0))
    );
    prizes.push({
      id: pid,
      name: String(entry.name || 'Phần thưởng'),
      total,
      remaining,
      color: normalizeHexColor(entry.color, prizes.length),
    });
  }

  for (const [pid, entry] of Object.entries(rawMap)) {
    if (seen.has(pid) || !entry || typeof entry !== 'object') continue;
    seen.add(pid);
    const total = Math.max(0, Math.min(10000, Math.round(Number(entry.total) || 0)));
    const remaining = Math.max(
      0,
      Math.min(total, Math.round(Number(entry.remaining) || 0))
    );
    prizes.push({
      id: pid,
      name: String(entry.name || 'Phần thưởng'),
      total,
      remaining,
      color: normalizeHexColor(entry.color, prizes.length),
    });
  }

  return {
    id,
    title: String(data.title || 'Chủ đề vòng quay'),
    description: String(data.description || ''),
    isActive: data.isActive !== false,
    allowMultipleSpinsPerUser: Boolean(data.allowMultipleSpinsPerUser),
    prizes,
    totalSpins: Math.max(0, Math.round(Number(data.totalSpins) || 0)),
    lastSpinResultId: String(data.lastSpinResultId || ''),
    lastSpinPrizeId: String(data.lastSpinPrizeId || ''),
    lastSpinBy: String(data.lastSpinBy || ''),
    memberUids: Array.isArray(data.memberUids)
      ? data.memberUids.filter((x): x is string => typeof x === 'string')
      : [],
    createdBy: String(data.createdBy || ''),
    createdByName: String(data.createdByName || ''),
    updatedBy: String(data.updatedBy || ''),
    updatedByName: String(data.updatedByName || ''),
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt),
  };
}

function mapResult(id: string, data: Record<string, unknown>): LuckyWheelResult {
  return {
    id,
    topicId: String(data.topicId || ''),
    topicTitle: String(data.topicTitle || ''),
    prizeId: String(data.prizeId || ''),
    prizeName: String(data.prizeName || ''),
    prizeColor: normalizeHexColor(data.prizeColor, 0),
    spinnerUid: String(data.spinnerUid || ''),
    spinnerEmail: String(data.spinnerEmail || ''),
    spinnerName: String(data.spinnerName || ''),
    spinnerDepartment: String(data.spinnerDepartment || ''),
    memberUids: Array.isArray(data.memberUids)
      ? data.memberUids.filter((x): x is string => typeof x === 'string')
      : [],
    spunAt: toIso(data.spunAt),
  };
}

export function subscribeLuckyWheelTopics(
  onData: (topics: LuckyWheelTopic[]) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  const path = 'luckyWheelTopics';
  const q = query(collection(db, path), limit(100));

  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs.map((d) =>
        mapTopic(d.id, d.data() as Record<string, unknown>)
      );
      items.sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return (b.updatedAt || b.createdAt || '').localeCompare(
          a.updatedAt || a.createdAt || ''
        );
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

export function subscribeLuckyWheelResults(
  onData: (results: LuckyWheelResult[]) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  const path = 'luckyWheelResults';
  const q = query(
    collection(db, path),
    orderBy('spunAt', 'desc'),
    limit(500)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs.map((d) =>
        mapResult(d.id, d.data() as Record<string, unknown>)
      );
      items.sort((a, b) => (b.spunAt || '').localeCompare(a.spunAt || ''));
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

export interface LuckyWheelTopicInput {
  title: string;
  description: string;
  isActive: boolean;
  allowMultipleSpinsPerUser: boolean;
  prizes: LuckyWheelPrize[];
  actorName: string;
}

function buildNormalizedPrizeStructure(prizes: LuckyWheelPrize[]) {
  if (prizes.length < 2 || prizes.length > 20) {
    throw new Error('Mỗi chủ đề cần từ 2 đến 20 phần thưởng.');
  }

  const prizeOrder: string[] = [];
  const prizeMap: Record<
    string,
    { name: string; total: number; remaining: number; color: string }
  > = {};
  const usedIds = new Set<string>();

  prizes.forEach((prize, index) => {
    const cleanName = String(prize.name || '').trim().slice(0, 80);
    if (!cleanName) {
      throw new Error(`Phần thưởng #${index + 1} chưa có tên.`);
    }
    let pid = sanitizeId(prize.id || '', generateLuckyWheelPrizeId(index));
    while (usedIds.has(pid)) {
      pid = generateLuckyWheelPrizeId(index);
    }
    usedIds.add(pid);

    const total = Math.max(0, Math.min(10000, Math.round(Number(prize.total) || 0)));
    const remaining = Math.max(
      0,
      Math.min(total, Math.round(Number(prize.remaining) || 0))
    );
    const color = normalizeHexColor(prize.color, index);

    prizeOrder.push(pid);
    prizeMap[pid] = {
      name: cleanName,
      total,
      remaining,
      color,
    };
  });

  return { prizeOrder, prizeMap };
}

export async function createLuckyWheelTopic(
  input: LuckyWheelTopicInput
): Promise<string> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng. Vui lòng kết nối lại Google.');
  }
  const cleanTitle = input.title.trim().slice(0, 120);
  if (!cleanTitle) {
    throw new Error('Vui lòng nhập tên chủ đề vòng quay.');
  }
  const cleanActorName = (input.actorName || auth.currentUser?.displayName || auth.currentUser?.email || 'Quản lý')
    .trim()
    .slice(0, 120);
  const { prizeOrder, prizeMap } = buildNormalizedPrizeStructure(input.prizes);

  const ref = doc(collection(db, 'luckyWheelTopics'));
  try {
    await setDoc(ref, {
      title: cleanTitle,
      description: input.description.trim().slice(0, 300),
      isActive: Boolean(input.isActive),
      allowMultipleSpinsPerUser: Boolean(input.allowMultipleSpinsPerUser),
      prizeOrder,
      prizeMap,
      totalSpins: 0,
      lastSpinResultId: '',
      lastSpinPrizeId: '',
      lastSpinBy: '',
      memberUids: buildMemberUids(uid),
      createdBy: uid,
      createdByName: cleanActorName,
      updatedBy: uid,
      updatedByName: cleanActorName,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return ref.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `luckyWheelTopics/${ref.id}`);
  }
}

export async function updateLuckyWheelTopic(
  topicId: string,
  input: LuckyWheelTopicInput
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng. Vui lòng kết nối lại Google.');
  }
  const cleanTitle = input.title.trim().slice(0, 120);
  if (!cleanTitle) {
    throw new Error('Vui lòng nhập tên chủ đề vòng quay.');
  }
  const cleanActorName = (input.actorName || auth.currentUser?.displayName || auth.currentUser?.email || 'Quản lý')
    .trim()
    .slice(0, 120);
  const { prizeOrder, prizeMap } = buildNormalizedPrizeStructure(input.prizes);

  const topicRef = doc(db, 'luckyWheelTopics', topicId);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(topicRef);
      if (!snap.exists()) {
        throw new Error('Chủ đề vòng quay không tồn tại hoặc đã bị xóa.');
      }
      const existing = snap.data() as Record<string, unknown>;
      const existingMembers = Array.isArray(existing.memberUids)
        ? existing.memberUids.filter((x): x is string => typeof x === 'string')
        : [];
      tx.update(topicRef, {
        title: cleanTitle,
        description: input.description.trim().slice(0, 300),
        isActive: Boolean(input.isActive),
        allowMultipleSpinsPerUser: Boolean(input.allowMultipleSpinsPerUser),
        prizeOrder,
        prizeMap,
        memberUids: buildMemberUids(String(existing.createdBy || uid), existingMembers),
        updatedBy: uid,
        updatedByName: cleanActorName,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `luckyWheelTopics/${topicId}`);
  }
}

export async function resetLuckyWheelTopicStock(
  topicId: string,
  actorName: string
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng. Vui lòng kết nối lại Google.');
  }
  const cleanActorName = (actorName || auth.currentUser?.displayName || auth.currentUser?.email || 'Quản lý')
    .trim()
    .slice(0, 120);

  const topicRef = doc(db, 'luckyWheelTopics', topicId);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(topicRef);
      if (!snap.exists()) {
        throw new Error('Chủ đề vòng quay không tồn tại.');
      }
      const mapped = mapTopic(snap.id, snap.data() as Record<string, unknown>);
      const nextPrizeMap: Record<
        string,
        { name: string; total: number; remaining: number; color: string }
      > = {};
      for (const p of mapped.prizes) {
        nextPrizeMap[p.id] = {
          name: p.name,
          total: p.total,
          remaining: p.total,
          color: p.color,
        };
      }
      tx.update(topicRef, {
        prizeMap: nextPrizeMap,
        totalSpins: 0,
        lastSpinResultId: '',
        lastSpinPrizeId: '',
        lastSpinBy: '',
        updatedBy: uid,
        updatedByName: cleanActorName,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `luckyWheelTopics/${topicId}`);
  }
}

export async function deleteLuckyWheelTopic(topicId: string): Promise<void> {
  const path = `luckyWheelTopics/${topicId}`;
  try {
    await deleteDoc(doc(db, 'luckyWheelTopics', topicId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export interface SpinLuckyWheelInput {
  topicId: string;
  staffName: string;
  staffEmail: string;
  department: string;
}

export interface SpinLuckyWheelOutcome {
  resultId: string;
  topicId: string;
  topicTitle: string;
  prizeId: string;
  prizeName: string;
  prizeColor: string;
  spunAt: string;
}

export async function spinLuckyWheelTransaction(
  input: SpinLuckyWheelInput
): Promise<SpinLuckyWheelOutcome> {
  const firebaseUser = auth.currentUser;
  if (!firebaseUser) {
    throw new Error('Phiên Google Auth chưa sẵn sàng. Vui lòng kết nối lại Google.');
  }
  const uid = firebaseUser.uid;
  const cleanEmail = (firebaseUser.email || input.staffEmail || '').trim().slice(0, 254);
  if (cleanEmail.length < 3) {
    throw new Error('Tài khoản Google chưa có email hợp lệ.');
  }
  const cleanName = (input.staffName || firebaseUser.displayName || cleanEmail.split('@')[0] || 'Nhân viên')
    .trim()
    .slice(0, 120);
  const cleanDept = (input.department || '').trim().slice(0, 120);

  const topicRef = doc(db, 'luckyWheelTopics', input.topicId);

  try {
    return await runTransaction(db, async (tx) => {
      const topicSnap = await tx.get(topicRef);
      if (!topicSnap.exists()) {
        throw new Error('Chủ đề vòng quay không tồn tại hoặc đã bị xóa.');
      }

      const rawTopic = topicSnap.data() as Record<string, unknown>;
      const topic = mapTopic(topicSnap.id, rawTopic);

      if (!topic.isActive) {
        throw new Error('Chủ đề này đang tạm đóng, chưa thể quay.');
      }

      const resultId = topic.allowMultipleSpinsPerUser
        ? doc(collection(db, 'luckyWheelResults')).id
        : `once_${topic.id}__${uid}`;
      const resultRef = doc(db, 'luckyWheelResults', resultId);

      if (!topic.allowMultipleSpinsPerUser) {
        const existingResultSnap = await tx.get(resultRef);
        if (existingResultSnap.exists()) {
          throw new Error(
            'Bạn đã tham gia quay chủ đề này rồi (mỗi tài khoản chỉ quay 1 lần).'
          );
        }
      }

      const available = topic.prizes.filter((p) => p.remaining > 0);
      if (available.length === 0) {
        throw new Error('Tất cả phần thưởng trong chủ đề này đã được quay hết.');
      }

      const totalRemaining = available.reduce((sum, p) => sum + p.remaining, 0);
      let cursor = Math.random() * totalRemaining;
      let wonPrize = available[available.length - 1];
      for (const candidate of available) {
        cursor -= candidate.remaining;
        if (cursor < 0) {
          wonPrize = candidate;
          break;
        }
      }

      const nextPrizeMap: Record<
        string,
        { name: string; total: number; remaining: number; color: string }
      > = {};
      for (const p of topic.prizes) {
        nextPrizeMap[p.id] = {
          name: p.name,
          total: p.total,
          remaining: p.id === wonPrize.id ? p.remaining - 1 : p.remaining,
          color: p.color,
        };
      }

      const memberUids = buildMemberUids(uid, topic.memberUids);

      tx.update(topicRef, {
        prizeMap: nextPrizeMap,
        totalSpins: topic.totalSpins + 1,
        lastSpinResultId: resultId,
        lastSpinPrizeId: wonPrize.id,
        lastSpinBy: uid,
        updatedBy: uid,
        updatedByName: cleanName,
        updatedAt: serverTimestamp(),
      });

      tx.set(resultRef, {
        topicId: topic.id,
        topicTitle: topic.title.slice(0, 120),
        prizeId: wonPrize.id,
        prizeName: wonPrize.name.slice(0, 80),
        prizeColor: wonPrize.color,
        spinnerUid: uid,
        spinnerEmail: cleanEmail,
        spinnerName: cleanName,
        spinnerDepartment: cleanDept,
        memberUids,
        spunAt: serverTimestamp(),
      });

      return {
        resultId,
        topicId: topic.id,
        topicTitle: topic.title,
        prizeId: wonPrize.id,
        prizeName: wonPrize.name,
        prizeColor: wonPrize.color,
        spunAt: new Date().toISOString(),
      };
    });
  } catch (error) {
    if (
      error instanceof Error &&
      !error.message.includes('permission-denied') &&
      !error.message.includes('Missing or insufficient permissions') &&
      (error.message.includes('đã tham gia quay') ||
        error.message.includes('đã được quay hết') ||
        error.message.includes('đang tạm đóng') ||
        error.message.includes('không tồn tại'))
    ) {
      throw error;
    }
    handleFirestoreError(error, OperationType.WRITE, `luckyWheelTopics/${input.topicId}`);
  }
}

export async function deleteLuckyWheelResult(
  result: LuckyWheelResult,
  restoreStock: boolean,
  actorName: string
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng. Vui lòng kết nối lại Google.');
  }
  const cleanActorName = (actorName || auth.currentUser?.displayName || auth.currentUser?.email || 'Giám sát')
    .trim()
    .slice(0, 120);
  const resultRef = doc(db, 'luckyWheelResults', result.id);

  if (!restoreStock) {
    try {
      await deleteDoc(resultRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `luckyWheelResults/${result.id}`);
    }
    return;
  }

  const topicRef = doc(db, 'luckyWheelTopics', result.topicId);
  try {
    await runTransaction(db, async (tx) => {
      const resultSnap = await tx.get(resultRef);
      if (!resultSnap.exists()) return;

      const topicSnap = await tx.get(topicRef);
      if (topicSnap.exists()) {
        const topic = mapTopic(topicSnap.id, topicSnap.data() as Record<string, unknown>);
        const hasPrize = topic.prizes.some((p) => p.id === result.prizeId);
        if (hasPrize) {
          const nextPrizeMap: Record<
            string,
            { name: string; total: number; remaining: number; color: string }
          > = {};
          for (const p of topic.prizes) {
            nextPrizeMap[p.id] = {
              name: p.name,
              total: p.total,
              remaining:
                p.id === result.prizeId
                  ? Math.min(p.total, p.remaining + 1)
                  : p.remaining,
              color: p.color,
            };
          }
          tx.update(topicRef, {
            prizeMap: nextPrizeMap,
            totalSpins: Math.max(0, topic.totalSpins - 1),
            updatedBy: uid,
            updatedByName: cleanActorName,
            updatedAt: serverTimestamp(),
          });
        }
      }

      tx.delete(resultRef);
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `luckyWheelResults/${result.id}`);
  }
}
