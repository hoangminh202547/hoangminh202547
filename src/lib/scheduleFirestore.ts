import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import { OperationType, auth, db, handleFirestoreError } from './firebase';
import { formatYmd, getShiftMeta, isValidScheduleShiftCode } from './scheduleMeta';
import type {
  OfficialWorkSchedule,
  ScheduleMatrixConfig,
  ScheduleMatrixSortMode,
  ScheduleShiftCode,
  ScheduleWheelPool,
  ScheduleWheelSettings,
  ScheduleWheelShiftCode,
  ScheduleWheelSlotConfig,
  ScheduleWheelSpin,
  ShiftRegistration,
  ShiftRegistrationStatus,
} from '../types';

function toIso(val: unknown): string | null {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof (val as Timestamp).toDate === 'function') {
    return (val as Timestamp).toDate().toISOString();
  }
  if (val instanceof Date) return val.toISOString();
  return null;
}

export function formatScheduleFirestoreError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  let inner = raw;
  if (raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        inner = parsed.error;
      }
    } catch {
      // Keep raw message if JSON parsing fails
    }
  }
  const lower = inner.toLowerCase();
  if (
    lower.includes('permission-denied') ||
    lower.includes('missing or insufficient permissions')
  ) {
    return `${fallback}: Tài khoản Google chưa được đồng bộ quyền Lịch làm việc trên Firestore. Vui lòng nhờ Quản lý mở ứng dụng (có kết nối Google) hoặc lưu lại phân quyền của bạn.`;
  }
  if (lower.includes('aborted') || lower.includes('contention')) {
    return `${fallback}: Có lượt quay đồng thời từ nhân sự khác, vui lòng bấm Quay lại.`;
  }
  if (lower.includes('unauthenticated') || lower.includes('phiên google auth')) {
    return `${fallback}: Phiên Google Auth chưa sẵn sàng hoặc đã hết hạn. Vui lòng kết nối lại Google Auth.`;
  }
  if (lower.includes('failed-precondition') || lower.includes('index')) {
    return `${fallback}: Thiếu chỉ mục truy vấn Firestore. Vui lòng liên hệ Quản trị viên.`;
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

function mapRegistration(id: string, data: Record<string, unknown>): ShiftRegistration {
  const rawShift = data.shiftType;
  const shiftType: ScheduleShiftCode = isValidScheduleShiftCode(rawShift)
    ? rawShift
    : 'ca_sang';
  const rawStatus = String(data.status || 'pending');
  const status: ShiftRegistrationStatus =
    rawStatus === 'approved' || rawStatus === 'rejected' ? rawStatus : 'pending';

  return {
    id,
    staffUid: String(data.staffUid || ''),
    staffName: String(data.staffName || ''),
    department: String(data.department || ''),
    date: String(data.date || ''),
    shiftType,
    note: String(data.note || ''),
    status,
    memberUids: Array.isArray(data.memberUids)
      ? data.memberUids.filter((x): x is string => typeof x === 'string')
      : [],
    createdBy: String(data.createdBy || ''),
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt),
  };
}

function mapWorkSchedule(
  id: string,
  data: Record<string, unknown>
): OfficialWorkSchedule {
  const rawShift = data.shiftType;
  const shiftType: ScheduleShiftCode = isValidScheduleShiftCode(rawShift)
    ? rawShift
    : 'ca_sang';
  const meta = getShiftMeta(shiftType);

  return {
    id,
    staffUid: String(data.staffUid || ''),
    staffName: String(data.staffName || ''),
    department: String(data.department || ''),
    date: String(data.date || ''),
    shiftType,
    startTime: String(data.startTime || meta.startTime),
    endTime: String(data.endTime || meta.endTime),
    isPublished: data.isPublished !== false,
    sourceRegId: typeof data.sourceRegId === 'string' ? data.sourceRegId : null,
    note: String(data.note || ''),
    isTrucDam: Boolean(data.isTrucDam),
    memberUids: Array.isArray(data.memberUids)
      ? data.memberUids.filter((x): x is string => typeof x === 'string')
      : [],
    createdBy: String(data.createdBy || ''),
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt),
  };
}

export function subscribeShiftRegistrations(
  staffUid: string,
  canManageAll: boolean,
  onData: (rows: ShiftRegistration[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'shiftRegistrations';
  if (canManageAll) {
    return onSnapshot(
      query(collection(db, path), limit(1000)),
      (snapshot) => {
        const list = snapshot.docs.map((d) =>
          mapRegistration(d.id, d.data() as Record<string, unknown>)
        );
        onData(list);
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, path);
        } catch (wrapped) {
          onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
        }
      }
    );
  }

  let ownDocs = new Map<string, ShiftRegistration>();
  let doDocs = new Map<string, ShiftRegistration>();
  let reportedError = false;

  const emitMerged = () => {
    const merged = new Map<string, ShiftRegistration>(doDocs);
    for (const [id, item] of ownDocs) {
      merged.set(id, item);
    }
    onData(Array.from(merged.values()));
  };

  const handleSubError = (error: unknown) => {
    if (reportedError) return;
    reportedError = true;
    try {
      handleFirestoreError(error, OperationType.LIST, path);
    } catch (wrapped) {
      onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
    }
  };

  const unsubOwn = onSnapshot(
    query(collection(db, path), where('staffUid', '==', staffUid), limit(500)),
    (snapshot) => {
      ownDocs = new Map(
        snapshot.docs.map((d) => [
          d.id,
          mapRegistration(d.id, d.data() as Record<string, unknown>),
        ])
      );
      emitMerged();
    },
    handleSubError
  );

  const unsubDo = onSnapshot(
    query(collection(db, path), where('shiftType', '==', 'do'), limit(500)),
    (snapshot) => {
      doDocs = new Map(
        snapshot.docs.map((d) => [
          d.id,
          mapRegistration(d.id, d.data() as Record<string, unknown>),
        ])
      );
      emitMerged();
    },
    handleSubError
  );

  return () => {
    unsubOwn();
    unsubDo();
  };
}

export function subscribeWorkSchedules(
  canEditOrMore: boolean,
  onData: (rows: OfficialWorkSchedule[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'workSchedules';
  const ref = canEditOrMore
    ? collection(db, path)
    : query(collection(db, path), where('isPublished', '==', true));

  return onSnapshot(
    ref,
    (snapshot) => {
      const list = snapshot.docs.map((d) =>
        mapWorkSchedule(d.id, d.data() as Record<string, unknown>)
      );
      list.sort((a, b) => {
        if (a.date !== b.date) return a.date.localeCompare(b.date);
        return a.startTime.localeCompare(b.startTime);
      });
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

const DEFAULT_MATRIX_CONFIG: ScheduleMatrixConfig = {
  sortMode: 'name_asc',
  customOrder: [],
  hiddenUids: [],
  memberUids: [],
  updatedBy: '',
  updatedByName: '',
  createdAt: null,
  updatedAt: null,
};

export function subscribeScheduleMatrixConfig(
  onData: (config: ScheduleMatrixConfig | null) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'scheduleConfigs/weekly_matrix';
  return onSnapshot(
    doc(db, 'scheduleConfigs', 'weekly_matrix'),
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      const data = snap.data() as Record<string, unknown>;
      const rawSort = String(data.sortMode || 'name_asc');
      const sortMode: ScheduleMatrixSortMode =
        rawSort === 'custom' ||
        rawSort === 'name_asc' ||
        rawSort === 'name_desc' ||
        rawSort === 'position_asc' ||
        rawSort === 'shifts_desc'
          ? rawSort
          : 'name_asc';
      onData({
        sortMode,
        customOrder: Array.isArray(data.customOrder)
          ? data.customOrder.filter((x): x is string => typeof x === 'string')
          : [],
        hiddenUids: Array.isArray(data.hiddenUids)
          ? data.hiddenUids.filter((x): x is string => typeof x === 'string')
          : [],
        memberUids: Array.isArray(data.memberUids)
          ? data.memberUids.filter((x): x is string => typeof x === 'string')
          : [],
        updatedBy: String(data.updatedBy || ''),
        updatedByName: String(data.updatedByName || ''),
        createdAt: toIso(data.createdAt),
        updatedAt: toIso(data.updatedAt),
      });
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export async function createShiftRegistrationsBatch(params: {
  staffUid: string;
  staffName: string;
  department: string;
  shiftType: ScheduleShiftCode;
  dates: string[];
  note: string;
  memberUids?: string[];
}): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng. Vui lòng đăng nhập lại.');
  }
  const path = 'shiftRegistrations';
  try {
    const batch = writeBatch(db);
    const safeName = (params.staffName.trim() || 'Nhân viên').slice(0, 120);
    const safeDept = params.department.trim().slice(0, 120);
    const safeNote = params.note.trim().slice(0, 300);
    const members = buildMemberUids(params.staffUid, params.memberUids);

    for (const date of params.dates) {
      const ref = doc(collection(db, path));
      batch.set(ref, {
        staffUid: params.staffUid,
        staffName: safeName,
        department: safeDept,
        date,
        shiftType: params.shiftType,
        note: safeNote,
        status: 'pending',
        memberUids: members,
        createdBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function approveRegistrationsAndPublish(
  regs: ShiftRegistration[],
  memberUids: string[] = []
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng.');
  }
  if (regs.length === 0) return;

  // Firestore batches support up to 500 writes (each reg takes 2 ops -> max 200 per batch)
  const chunkSize = 200;
  for (let i = 0; i < regs.length; i += chunkSize) {
    const chunk = regs.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const reg of chunk) {
      const regRef = doc(db, 'shiftRegistrations', reg.id);
      const schedRef = doc(collection(db, 'workSchedules'));
      const meta = getShiftMeta(reg.shiftType);
      const members = buildMemberUids(reg.staffUid, [
        ...reg.memberUids,
        ...memberUids,
      ]);

      batch.update(regRef, {
        status: 'approved',
        updatedAt: serverTimestamp(),
      });

      batch.set(schedRef, {
        staffUid: reg.staffUid,
        staffName: (reg.staffName || 'Nhân viên').slice(0, 120),
        department: (reg.department || '').slice(0, 120),
        date: reg.date,
        shiftType: reg.shiftType,
        startTime: meta.startTime,
        endTime: meta.endTime,
        isPublished: true,
        sourceRegId: reg.id,
        note: (reg.note || '').slice(0, 300),
        isTrucDam: false,
        memberUids: members,
        createdBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'shiftRegistrations');
    }
  }
}

export async function markShiftRegistrationsApprovedOnly(
  regIds: string[]
): Promise<void> {
  if (regIds.length === 0) return;
  const chunkSize = 400;
  for (let i = 0; i < regIds.length; i += chunkSize) {
    const chunk = regIds.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const regId of chunk) {
      batch.update(doc(db, 'shiftRegistrations', regId), {
        status: 'approved',
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'shiftRegistrations');
    }
  }
}

export async function rejectShiftRegistration(regId: string): Promise<void> {
  const path = `shiftRegistrations/${regId}`;
  try {
    await updateDoc(doc(db, 'shiftRegistrations', regId), {
      status: 'rejected',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteShiftRegistration(regId: string): Promise<void> {
  const path = `shiftRegistrations/${regId}`;
  try {
    await deleteDoc(doc(db, 'shiftRegistrations', regId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createOfficialWorkSchedule(params: {
  staffUid: string;
  staffName: string;
  department: string;
  date: string;
  shiftType: ScheduleShiftCode;
  startTime: string;
  endTime: string;
  isTrucDam: boolean;
  note: string;
  memberUids?: string[];
}): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng.');
  }
  const path = 'workSchedules';
  try {
    const meta = getShiftMeta(params.shiftType);
    const members = buildMemberUids(params.staffUid, params.memberUids);
    await addDoc(collection(db, path), {
      staffUid: params.staffUid,
      staffName: (params.staffName.trim() || 'Nhân viên').slice(0, 120),
      department: params.department.trim().slice(0, 120),
      date: params.date,
      shiftType: params.shiftType,
      startTime: meta.isOffDay ? '00:00' : params.startTime || meta.startTime,
      endTime: meta.isOffDay ? '00:00' : params.endTime || meta.endTime,
      isPublished: true,
      sourceRegId: null,
      note: params.note.trim().slice(0, 300),
      isTrucDam: meta.isOffDay ? false : Boolean(params.isTrucDam),
      memberUids: members,
      createdBy: uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateOfficialWorkSchedule(
  scheduleId: string,
  updates: {
    staffUid: string;
    staffName: string;
    department: string;
    date: string;
    shiftType: ScheduleShiftCode;
    startTime: string;
    endTime: string;
    isTrucDam: boolean;
    note: string;
    memberUids?: string[];
  }
): Promise<void> {
  const path = `workSchedules/${scheduleId}`;
  try {
    const meta = getShiftMeta(updates.shiftType);
    const members = buildMemberUids(updates.staffUid, updates.memberUids);
    await updateDoc(doc(db, 'workSchedules', scheduleId), {
      staffUid: updates.staffUid,
      staffName: (updates.staffName.trim() || 'Nhân viên').slice(0, 120),
      department: updates.department.trim().slice(0, 120),
      date: updates.date,
      shiftType: updates.shiftType,
      startTime: meta.isOffDay ? '00:00' : updates.startTime || meta.startTime,
      endTime: meta.isOffDay ? '00:00' : updates.endTime || meta.endTime,
      isPublished: true,
      note: updates.note.trim().slice(0, 300),
      isTrucDam: meta.isOffDay ? false : Boolean(updates.isTrucDam),
      memberUids: members,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteOfficialWorkSchedule(scheduleId: string): Promise<void> {
  const path = `workSchedules/${scheduleId}`;
  try {
    await deleteDoc(doc(db, 'workSchedules', scheduleId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function saveScheduleMatrixConfig(params: {
  sortMode: ScheduleMatrixSortMode;
  customOrder: string[];
  hiddenUids: string[];
  memberUids?: string[];
  updatedByName: string;
}): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng.');
  }
  const path = 'scheduleConfigs/weekly_matrix';
  const ref = doc(db, 'scheduleConfigs', 'weekly_matrix');
  const members = buildMemberUids(uid, params.memberUids);
  const cleanOrder = params.customOrder
    .filter((id) => /^[a-zA-Z0-9_-]+$/.test(id))
    .slice(0, 300);
  const cleanHidden = params.hiddenUids
    .filter((id) => /^[a-zA-Z0-9_-]+$/.test(id))
    .slice(0, 300);

  try {
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      await updateDoc(ref, {
        sortMode: params.sortMode,
        customOrder: cleanOrder,
        hiddenUids: cleanHidden,
        memberUids: members,
        updatedBy: uid,
        updatedByName: (params.updatedByName.trim() || 'Quản lý').slice(0, 120),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        sortMode: params.sortMode,
        customOrder: cleanOrder,
        hiddenUids: cleanHidden,
        memberUids: members,
        updatedBy: uid,
        updatedByName: (params.updatedByName.trim() || 'Quản lý').slice(0, 120),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export { DEFAULT_MATRIX_CONFIG };

// ============================================================================
// Schedule Spin Wheel (Vòng quay xếp lịch làm việc)
// ============================================================================

export const WHEEL_SHIFT_ORDER: readonly ScheduleWheelShiftCode[] = [
  'ca_sang',
  'hanh_chinh',
  'ca_chieu',
  'do',
  'may_man',
] as const;

export interface WheelSlotDisplayMeta {
  code: ScheduleWheelShiftCode;
  label: string;
  shortLabel: string;
  subLabel: string;
  isShift: boolean;
  cardBgClass: string;
  cardBorderClass: string;
  cardTextClass: string;
  hexAccent: string;
}

export function getWheelSlotMeta(code: ScheduleWheelShiftCode): WheelSlotDisplayMeta {
  if (code === 'may_man') {
    return {
      code: 'may_man',
      label: 'May mắn',
      shortLabel: 'May mắn',
      subLabel: 'Phần thưởng đặc biệt',
      isShift: false,
      cardBgClass: 'bg-emerald-50',
      cardBorderClass: 'border-emerald-300',
      cardTextClass: 'text-emerald-900',
      hexAccent: '#10B981',
    };
  }
  const shiftMeta = getShiftMeta(code);
  const hexMap: Record<'ca_sang' | 'hanh_chinh' | 'ca_chieu' | 'do', string> = {
    ca_sang: '#0284C7',
    hanh_chinh: '#4F46E5',
    ca_chieu: '#D97706',
    do: '#475569',
  };
  return {
    code,
    label: shiftMeta.label,
    shortLabel: shiftMeta.shortLabel,
    subLabel: shiftMeta.isOffDay
      ? 'Nghỉ phép tuần'
      : `${shiftMeta.startTime} – ${shiftMeta.endTime}`,
    isShift: true,
    cardBgClass: shiftMeta.cardBgClass,
    cardBorderClass: shiftMeta.cardBorderClass,
    cardTextClass: shiftMeta.cardTextClass,
    hexAccent: hexMap[code],
  };
}

export interface WheelModePreset {
  id: string;
  label: string;
  description: string;
  slots: Record<ScheduleWheelShiftCode, { enabled: boolean; total: number }>;
}

export const WHEEL_MODE_PRESETS: readonly WheelModePreset[] = [
  {
    id: 'weekday_standard',
    label: 'Ngày thường (T2–T6)',
    description: 'Đầy đủ 4 ô: Sáng, Hành chính, Chiều và tối đa 2 DO',
    slots: {
      ca_sang: { enabled: true, total: 4 },
      hanh_chinh: { enabled: true, total: 2 },
      ca_chieu: { enabled: true, total: 4 },
      do: { enabled: true, total: 2 },
      may_man: { enabled: false, total: 0 },
    },
  },
  {
    id: 'weekend_standard',
    label: 'Cuối tuần (T7–CN)',
    description: 'Ưu tiên ca Sáng / Chiều, tối đa 1 DO cuối tuần',
    slots: {
      ca_sang: { enabled: true, total: 5 },
      hanh_chinh: { enabled: true, total: 1 },
      ca_chieu: { enabled: true, total: 5 },
      do: { enabled: true, total: 1 },
      may_man: { enabled: false, total: 0 },
    },
  },
  {
    id: 'work_shifts_only',
    label: 'Chỉ quay ca làm',
    description: 'Chỉ bật 3 ca làm việc (tắt ô Nghỉ DO)',
    slots: {
      ca_sang: { enabled: true, total: 4 },
      hanh_chinh: { enabled: true, total: 2 },
      ca_chieu: { enabled: true, total: 4 },
      do: { enabled: false, total: 0 },
      may_man: { enabled: false, total: 0 },
    },
  },
  {
    id: 'custom',
    label: 'Tùy chỉnh số lượng',
    description: 'Tự chỉnh số lượng từng ô và mở thêm ô phần thưởng May mắn',
    slots: {
      ca_sang: { enabled: true, total: 3 },
      hanh_chinh: { enabled: true, total: 2 },
      ca_chieu: { enabled: true, total: 3 },
      do: { enabled: true, total: 1 },
      may_man: { enabled: true, total: 1 },
    },
  },
];

export const DEFAULT_WHEEL_SETTINGS: ScheduleWheelSettings = {
  enabled: false,
  activeDate: '',
  modeLabel: 'Ngày thường (T2–T6)',
  memberUids: [],
  updatedBy: '',
  updatedByName: '',
  createdAt: null,
  updatedAt: null,
};

export function createDefaultWheelSlots(): Record<
  ScheduleWheelShiftCode,
  ScheduleWheelSlotConfig
> {
  return {
    ca_sang: { enabled: true, total: 4, remaining: 4 },
    hanh_chinh: { enabled: true, total: 2, remaining: 2 },
    ca_chieu: { enabled: true, total: 4, remaining: 4 },
    do: { enabled: true, total: 2, remaining: 2 },
    may_man: { enabled: false, total: 0, remaining: 0 },
  };
}

function isWheelShiftCode(val: unknown): val is ScheduleWheelShiftCode {
  return (
    val === 'ca_sang' ||
    val === 'hanh_chinh' ||
    val === 'ca_chieu' ||
    val === 'do' ||
    val === 'may_man'
  );
}

function normalizeWheelSlot(
  raw: unknown,
  fallbackEnabled: boolean,
  fallbackTotal: number
): ScheduleWheelSlotConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : fallbackEnabled;
  const rawTotal = Number(obj.total);
  const total =
    Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.min(100, Math.floor(rawTotal))
      : fallbackTotal;
  const rawRem = Number(obj.remaining);
  const remaining =
    Number.isFinite(rawRem) && rawRem >= 0
      ? Math.min(total, Math.floor(rawRem))
      : enabled
        ? total
        : 0;
  return {
    enabled,
    total,
    remaining: enabled ? remaining : 0,
  };
}

function mapWheelPool(id: string, data: Record<string, unknown>): ScheduleWheelPool {
  const rawSlots = (data.slots && typeof data.slots === 'object'
    ? data.slots
    : {}) as Record<string, unknown>;
  const defaults = createDefaultWheelSlots();

  return {
    date: String(data.date || id),
    modeLabel: String(data.modeLabel || 'Tùy chỉnh số lượng'),
    isActiveForSpin: data.isActiveForSpin !== false,
    slots: {
      ca_sang: normalizeWheelSlot(
        rawSlots.ca_sang,
        defaults.ca_sang.enabled,
        defaults.ca_sang.total
      ),
      hanh_chinh: normalizeWheelSlot(
        rawSlots.hanh_chinh,
        defaults.hanh_chinh.enabled,
        defaults.hanh_chinh.total
      ),
      ca_chieu: normalizeWheelSlot(
        rawSlots.ca_chieu,
        defaults.ca_chieu.enabled,
        defaults.ca_chieu.total
      ),
      do: normalizeWheelSlot(rawSlots.do, defaults.do.enabled, defaults.do.total),
      may_man: normalizeWheelSlot(
        rawSlots.may_man,
        defaults.may_man.enabled,
        defaults.may_man.total
      ),
    },
    spunUids: Array.isArray(data.spunUids)
      ? data.spunUids.filter((x): x is string => typeof x === 'string')
      : [],
    memberUids: Array.isArray(data.memberUids)
      ? data.memberUids.filter((x): x is string => typeof x === 'string')
      : [],
    updatedBy: String(data.updatedBy || ''),
    updatedByName: String(data.updatedByName || ''),
    createdAt: toIso(data.createdAt),
    updatedAt: toIso(data.updatedAt),
  };
}

function mapWheelSpin(id: string, data: Record<string, unknown>): ScheduleWheelSpin {
  const shiftType: ScheduleWheelShiftCode = isWheelShiftCode(data.shiftType)
    ? data.shiftType
    : 'ca_sang';
  return {
    id,
    date: String(data.date || ''),
    staffUid: String(data.staffUid || ''),
    staffName: String(data.staffName || ''),
    department: String(data.department || ''),
    shiftType,
    scheduleId: String(data.scheduleId || ''),
    createdBy: String(data.createdBy || ''),
    createdAt: toIso(data.createdAt),
  };
}

export function subscribeScheduleWheelSettings(
  onData: (settings: ScheduleWheelSettings | null) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'scheduleConfigs/wheel_settings';
  return onSnapshot(
    doc(db, 'scheduleConfigs', 'wheel_settings'),
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      const data = snap.data() as Record<string, unknown>;
      onData({
        enabled: data.enabled === true,
        activeDate: typeof data.activeDate === 'string' ? data.activeDate : '',
        modeLabel: String(data.modeLabel || 'Ngày thường (T2–T6)'),
        memberUids: Array.isArray(data.memberUids)
          ? data.memberUids.filter((x): x is string => typeof x === 'string')
          : [],
        updatedBy: String(data.updatedBy || ''),
        updatedByName: String(data.updatedByName || ''),
        createdAt: toIso(data.createdAt),
        updatedAt: toIso(data.updatedAt),
      });
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export function subscribeScheduleWheelPools(
  isAdmin: boolean,
  onData: (pools: ScheduleWheelPool[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'scheduleWheelPools';
  const ref = isAdmin
    ? query(collection(db, path), limit(120))
    : query(collection(db, path), where('isActiveForSpin', '==', true), limit(60));

  return onSnapshot(
    ref,
    (snapshot) => {
      const list = snapshot.docs.map((d) =>
        mapWheelPool(d.id, d.data() as Record<string, unknown>)
      );
      list.sort((a, b) => a.date.localeCompare(b.date));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export function subscribeScheduleWheelSpins(
  staffUid: string,
  isManager: boolean,
  onData: (spins: ScheduleWheelSpin[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = 'scheduleWheelSpins';
  const ref = isManager
    ? query(collection(db, path), limit(400))
    : query(collection(db, path), where('staffUid', '==', staffUid), limit(200));

  return onSnapshot(
    ref,
    (snapshot) => {
      const list = snapshot.docs.map((d) =>
        mapWheelSpin(d.id, d.data() as Record<string, unknown>)
      );
      list.sort((a, b) => {
        const ta = a.createdAt || '';
        const tb = b.createdAt || '';
        return tb.localeCompare(ta);
      });
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export async function saveScheduleWheelSettings(params: {
  enabled: boolean;
  activeDate: string;
  modeLabel: string;
  memberUids?: string[];
  updatedByName: string;
}): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng.');
  }
  const path = 'scheduleConfigs/wheel_settings';
  const ref = doc(db, 'scheduleConfigs', 'wheel_settings');
  const members = buildMemberUids(uid, params.memberUids);
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(params.activeDate)
    ? params.activeDate
    : formatYmd(new Date());
  const cleanModeLabel = (params.modeLabel.trim() || 'Ngày thường (T2–T6)').slice(0, 80);
  const cleanUpdater = (params.updatedByName.trim() || 'Quản trị').slice(0, 120);

  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        enabled: Boolean(params.enabled),
        activeDate: cleanDate,
        modeLabel: cleanModeLabel,
        memberUids: members,
        updatedBy: uid,
        updatedByName: cleanUpdater,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        enabled: Boolean(params.enabled),
        activeDate: cleanDate,
        modeLabel: cleanModeLabel,
        memberUids: members,
        updatedBy: uid,
        updatedByName: cleanUpdater,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveScheduleWheelPool(params: {
  date: string;
  modeLabel: string;
  isActiveForSpin: boolean;
  slots: Record<ScheduleWheelShiftCode, { enabled: boolean; total: number }>;
  resetRemaining?: boolean;
  memberUids?: string[];
  updatedByName: string;
}): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date)) {
    throw new Error('Ngày quay không hợp lệ (định dạng YYYY-MM-DD).');
  }
  const path = `scheduleWheelPools/${params.date}`;
  const ref = doc(db, 'scheduleWheelPools', params.date);
  const members = buildMemberUids(uid, params.memberUids);
  const cleanModeLabel = (params.modeLabel.trim() || 'Tùy chỉnh số lượng').slice(0, 80);
  const cleanUpdater = (params.updatedByName.trim() || 'Quản trị').slice(0, 120);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const existingData = snap.exists() ? (snap.data() as Record<string, unknown>) : null;
      const existingSlots = existingData?.slots as
        | Record<string, { enabled?: boolean; total?: number; remaining?: number }>
        | undefined;
      const existingSpunUids = Array.isArray(existingData?.spunUids)
        ? existingData.spunUids.filter((x): x is string => typeof x === 'string')
        : [];

      const nextSlots = {} as Record<ScheduleWheelShiftCode, ScheduleWheelSlotConfig>;
      for (const code of WHEEL_SHIFT_ORDER) {
        const input = params.slots[code];
        const enabled = Boolean(input?.enabled);
        const total = Math.max(0, Math.min(100, Math.floor(Number(input?.total) || 0)));
        const prevSlot = existingSlots?.[code];
        const prevTotal = Math.max(0, Math.floor(Number(prevSlot?.total) || 0));
        const prevRemaining = Math.max(0, Math.floor(Number(prevSlot?.remaining) || 0));
        const usedCount = Math.max(0, prevTotal - prevRemaining);

        let remaining = enabled ? total : 0;
        if (!params.resetRemaining && existingData && enabled) {
          remaining = Math.max(0, total - usedCount);
        }

        nextSlots[code] = {
          enabled,
          total,
          remaining,
        };
      }

      if (snap.exists()) {
        tx.update(ref, {
          modeLabel: cleanModeLabel,
          isActiveForSpin: Boolean(params.isActiveForSpin),
          slots: nextSlots,
          spunUids: params.resetRemaining ? [] : existingSpunUids,
          memberUids: members,
          updatedBy: uid,
          updatedByName: cleanUpdater,
          updatedAt: serverTimestamp(),
        });
      } else {
        tx.set(ref, {
          date: params.date,
          modeLabel: cleanModeLabel,
          isActiveForSpin: Boolean(params.isActiveForSpin),
          slots: nextSlots,
          spunUids: [],
          memberUids: members,
          updatedBy: uid,
          updatedByName: cleanUpdater,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteScheduleWheelPool(date: string): Promise<void> {
  const path = `scheduleWheelPools/${date}`;
  try {
    await deleteDoc(doc(db, 'scheduleWheelPools', date));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function spinScheduleWheelTransaction(params: {
  date: string;
  staffName: string;
  department: string;
  memberUids?: string[];
}): Promise<{
  wonShift: ScheduleWheelShiftCode;
  scheduleId: string;
  spinId: string;
}> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng. Vui lòng kết nối lại Google.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date)) {
    throw new Error('Ngày quay không hợp lệ.');
  }

  const spinId = `${params.date}__${uid}`;
  const officialScheduleId = `wheel_${params.date}_${uid}`;
  const luckyRewardId = `lucky_${params.date}_${uid}`;
  const settingsRef = doc(db, 'scheduleConfigs', 'wheel_settings');
  const poolRef = doc(db, 'scheduleWheelPools', params.date);
  const spinRef = doc(db, 'scheduleWheelSpins', spinId);
  const schedRef = doc(db, 'workSchedules', officialScheduleId);

  const safeName = (params.staffName.trim() || 'Nhân viên').slice(0, 120);
  const safeDept = (params.department.trim() || 'Nhân viên').slice(0, 120);
  const members = buildMemberUids(uid, params.memberUids);

  try {
    return await runTransaction(db, async (tx) => {
      // ALL reads MUST execute before any writes inside Firestore transactions
      const settingsSnap = await tx.get(settingsRef);
      const poolSnap = await tx.get(poolRef);
      const spinSnap = await tx.get(spinRef);
      const schedSnap = await tx.get(schedRef);

      if (!settingsSnap.exists() || settingsSnap.data()?.enabled !== true) {
        throw new Error('Vòng quay xếp lịch hiện đang tạm tắt bởi Quản trị viên.');
      }
      if (!poolSnap.exists()) {
        throw new Error(`Ngày ${params.date} chưa được Quản trị cấu hình ô quay.`);
      }

      const rawPoolData = poolSnap.data() as Record<string, unknown>;
      const rawSlotsObj = (rawPoolData.slots && typeof rawPoolData.slots === 'object'
        ? rawPoolData.slots
        : {}) as Record<string, unknown>;
      const hasMayManKey = 'may_man' in rawSlotsObj;

      const pool = mapWheelPool(poolSnap.id, rawPoolData);

      if (!pool.isActiveForSpin) {
        throw new Error(`Ngày ${params.date} hiện đang khóa lượt quay.`);
      }
      if (pool.spunUids.includes(uid) || spinSnap.exists()) {
        throw new Error('Bạn đã hoàn tất lượt quay cho ngày này rồi.');
      }
      if (schedSnap.exists()) {
        throw new Error('Ca làm việc từ vòng quay ngày này đã được ghi nhận.');
      }

      const candidates: Array<{ code: ScheduleWheelShiftCode; weight: number }> = [];
      let totalRemaining = 0;
      for (const code of WHEEL_SHIFT_ORDER) {
        const slot = pool.slots[code];
        if (slot.enabled && slot.remaining > 0) {
          candidates.push({ code, weight: slot.remaining });
          totalRemaining += slot.remaining;
        }
      }

      if (candidates.length === 0 || totalRemaining <= 0) {
        throw new Error(
          'Tất cả phần thưởng cho ngày này đã hết lượt. Vui lòng chọn ngày khác hoặc báo Quản trị.'
        );
      }

      let cursor = Math.random() * totalRemaining;
      let wonShift: ScheduleWheelShiftCode = candidates[candidates.length - 1].code;
      for (const cand of candidates) {
        cursor -= cand.weight;
        if (cursor <= 0) {
          wonShift = cand.code;
          break;
        }
      }

      const nextSlotsPayload: Record<string, ScheduleWheelSlotConfig> = {
        ca_sang: { ...pool.slots.ca_sang },
        hanh_chinh: { ...pool.slots.hanh_chinh },
        ca_chieu: { ...pool.slots.ca_chieu },
        do: { ...pool.slots.do },
      };
      if (hasMayManKey || wonShift === 'may_man') {
        nextSlotsPayload.may_man = { ...pool.slots.may_man };
      }
      nextSlotsPayload[wonShift] = {
        ...nextSlotsPayload[wonShift],
        remaining: Math.max(0, nextSlotsPayload[wonShift].remaining - 1),
      };

      const isLuckyPrize = wonShift === 'may_man';
      const targetScheduleId = isLuckyPrize ? luckyRewardId : officialScheduleId;

      tx.update(poolRef, {
        slots: nextSlotsPayload,
        spunUids: [...pool.spunUids, uid],
        updatedBy: uid,
        updatedByName: safeName,
        updatedAt: serverTimestamp(),
      });

      tx.set(spinRef, {
        date: params.date,
        staffUid: uid,
        staffName: safeName,
        department: safeDept,
        shiftType: wonShift,
        scheduleId: targetScheduleId,
        createdBy: uid,
        createdAt: serverTimestamp(),
      });

      if (wonShift !== 'may_man') {
        const meta = getShiftMeta(wonShift);
        tx.set(schedRef, {
          staffUid: uid,
          staffName: safeName,
          department: safeDept,
          date: params.date,
          shiftType: wonShift,
          startTime: meta.isOffDay ? '00:00' : meta.startTime,
          endTime: meta.isOffDay ? '00:00' : meta.endTime,
          isPublished: true,
          sourceRegId: null,
          note: `Xếp lịch vòng quay (${pool.modeLabel})`.slice(0, 300),
          isTrucDam: false,
          memberUids: members,
          createdBy: uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      return { wonShift, scheduleId: targetScheduleId, spinId };
    });
  } catch (error) {
    if (
      error instanceof Error &&
      !error.message.toLowerCase().includes('permission') &&
      !error.message.toLowerCase().includes('firestore')
    ) {
      throw error;
    }
    handleFirestoreError(error, OperationType.WRITE, `scheduleWheelPools/${params.date}`);
  }
}

export async function resetWheelSpinAdmin(
  spin: ScheduleWheelSpin,
  deleteOfficialSchedule = true
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Phiên Google Auth chưa sẵn sàng.');
  }
  const poolRef = doc(db, 'scheduleWheelPools', spin.date);
  const spinRef = doc(db, 'scheduleWheelSpins', spin.id);
  const shouldCheckSched =
    deleteOfficialSchedule &&
    spin.shiftType !== 'may_man' &&
    Boolean(spin.scheduleId);
  const schedRef = shouldCheckSched ? doc(db, 'workSchedules', spin.scheduleId) : null;

  try {
    await runTransaction(db, async (tx) => {
      const poolSnap = await tx.get(poolRef);
      const spinSnap = await tx.get(spinRef);
      const schedSnap = schedRef ? await tx.get(schedRef) : null;

      if (poolSnap.exists()) {
        const rawPoolData = poolSnap.data() as Record<string, unknown>;
        const rawSlotsObj = (rawPoolData.slots && typeof rawPoolData.slots === 'object'
          ? rawPoolData.slots
          : {}) as Record<string, unknown>;
        const hasMayManKey = 'may_man' in rawSlotsObj;

        const pool = mapWheelPool(poolSnap.id, rawPoolData);
        const nextSlotsPayload: Record<string, ScheduleWheelSlotConfig> = {
          ca_sang: { ...pool.slots.ca_sang },
          hanh_chinh: { ...pool.slots.hanh_chinh },
          ca_chieu: { ...pool.slots.ca_chieu },
          do: { ...pool.slots.do },
        };
        if (hasMayManKey) {
          nextSlotsPayload.may_man = { ...pool.slots.may_man };
        }
        const targetSlot = nextSlotsPayload[spin.shiftType];
        if (targetSlot && targetSlot.enabled) {
          targetSlot.remaining = Math.min(targetSlot.total, targetSlot.remaining + 1);
        }
        tx.update(poolRef, {
          slots: nextSlotsPayload,
          spunUids: pool.spunUids.filter((id) => id !== spin.staffUid),
          updatedBy: uid,
          updatedByName: 'Quản trị',
          updatedAt: serverTimestamp(),
        });
      }

      if (spinSnap.exists()) {
        tx.delete(spinRef);
      }

      if (schedRef && schedSnap?.exists()) {
        tx.delete(schedRef);
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `scheduleWheelSpins/${spin.id}`);
  }
}


