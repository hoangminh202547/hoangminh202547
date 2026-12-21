import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { auth, db } from './firebase';
import {
  ROLE_DEFAULT_PERMS,
  SUPER_ADMIN_EMAIL,
  emailToKey,
  normalizeEmail,
} from './permissions';
import type { AuthorizedEmail, SchedulePermissionLevel } from '../types';

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

interface FirestoreAccessFields {
  displayName: string;
  role: 'admin' | 'manager' | 'staff';
  allowBarcode: boolean;
  allowSchedule: boolean;
  allowExport: boolean;
  allowSupabase: boolean;
  scheduleLevel: SchedulePermissionLevel;
  active: boolean;
  note: string;
  grantedBy: string;
}

export interface AccessFirestoreSyncResult {
  syncedCount: number;
  failedCount: number;
  totalEligible: number;
  firstError: string | null;
}

function mapMemberToFirestoreAccess(
  member: Pick<
    AuthorizedEmail,
    | 'email'
    | 'displayName'
    | 'role'
    | 'active'
    | 'barcodeView'
    | 'barcodeCreate'
    | 'scheduleView'
    | 'scheduleCreate'
    | 'scheduleLevel'
    | 'allowExport'
    | 'allowSupabase'
    | 'modulePerms'
    | 'note'
    | 'grantedBy'
  >,
  fallbackGrantedBy: string
): {
  docId: string;
  cleanEmail: string;
  fields: FirestoreAccessFields;
} | null {
  const cleanEmail = normalizeEmail(member.email);
  if (!cleanEmail || !cleanEmail.includes('@') || cleanEmail === SUPER_ADMIN_EMAIL) {
    return null;
  }

  const docId = emailToKey(cleanEmail);
  if (!VALID_DOC_ID_RE.test(docId)) {
    return null;
  }

  const role: FirestoreAccessFields['role'] =
    member.role === 'store_manager'
      ? 'admin'
      : member.role === 'supervisor' || member.role === 'shift_lead'
        ? 'manager'
        : 'staff';

  const scheduleLevel: SchedulePermissionLevel =
    member.scheduleLevel ||
    ROLE_DEFAULT_PERMS[member.role].scheduleLevel ||
    'view';

  const safeName = (
    member.displayName.trim() ||
    cleanEmail.split('@')[0] ||
    'Nhân sự'
  ).slice(0, 120);

  const rawGrantedBy = normalizeEmail(
    member.grantedBy || fallbackGrantedBy || SUPER_ADMIN_EMAIL
  );
  const safeGrantedBy = (
    rawGrantedBy.length >= 3 ? rawGrantedBy : SUPER_ADMIN_EMAIL
  ).slice(0, 254);

  const allowBarcode = Boolean(
    (member.barcodeView || member.barcodeCreate) &&
      member.modulePerms?.scanner !== false
  );
  const allowSchedule = Boolean(
    (member.scheduleView || member.scheduleCreate) &&
      member.modulePerms?.schedule !== false
  );

  return {
    docId,
    cleanEmail,
    fields: {
      displayName: safeName,
      role,
      allowBarcode,
      allowSchedule,
      allowExport: Boolean(member.allowExport),
      allowSupabase: Boolean(member.allowSupabase),
      scheduleLevel,
      active: Boolean(member.active),
      note: String(member.note || '').slice(0, 300),
      grantedBy: safeGrantedBy,
    },
  };
}

const ALLOWED_FIRESTORE_ACCESS_KEYS = new Set([
  'email',
  'displayName',
  'role',
  'allowBarcode',
  'allowSchedule',
  'allowExport',
  'allowSupabase',
  'scheduleLevel',
  'active',
  'note',
  'grantedBy',
  'createdAt',
  'updatedAt',
]);

function hasUnexpectedKeysOrInvalidShape(
  existingData: Record<string, unknown>,
  expectedEmail: string
): boolean {
  if (String(existingData.email || '') !== expectedEmail) return true;
  if (!existingData.createdAt) return true;
  for (const key of Object.keys(existingData)) {
    if (!ALLOWED_FIRESTORE_ACCESS_KEYS.has(key)) {
      return true;
    }
  }
  return false;
}

function hasAccessFieldsChanged(
  existingData: Record<string, unknown>,
  fields: FirestoreAccessFields
): boolean {
  return (
    String(existingData.displayName || '') !== fields.displayName ||
    String(existingData.role || '') !== fields.role ||
    Boolean(existingData.allowBarcode) !== fields.allowBarcode ||
    Boolean(existingData.allowSchedule) !== fields.allowSchedule ||
    Boolean(existingData.allowExport) !== fields.allowExport ||
    Boolean(existingData.allowSupabase) !== fields.allowSupabase ||
    String(existingData.scheduleLevel || '') !== fields.scheduleLevel ||
    Boolean(existingData.active) !== fields.active ||
    String(existingData.note || '') !== fields.note ||
    String(existingData.grantedBy || '') !== fields.grantedBy
  );
}

async function recreateAccessDoc(
  docId: string,
  cleanEmail: string,
  fields: FirestoreAccessFields
): Promise<void> {
  const ref = doc(db, 'authorized_emails', docId);
  try {
    await deleteDoc(ref);
  } catch {
    // Proceed to setDoc if doc didn't exist or couldn't be deleted first
  }
  await setDoc(ref, {
    email: cleanEmail,
    ...fields,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
}

export async function syncSingleMemberToFirestore(
  member: AuthorizedEmail,
  fallbackGrantedBy: string
): Promise<boolean> {
  if (!auth.currentUser) return false;
  const mapped = mapMemberToFirestoreAccess(member, fallbackGrantedBy);
  if (!mapped) return false;

  const ref = doc(db, 'authorized_emails', mapped.docId);
  const existing = await getDoc(ref);
  if (existing.exists()) {
    const existingData = existing.data() as Record<string, unknown>;
    const needsRecreate = hasUnexpectedKeysOrInvalidShape(
      existingData,
      mapped.cleanEmail
    );
    if (!needsRecreate && !hasAccessFieldsChanged(existingData, mapped.fields)) {
      return false;
    }
    if (needsRecreate) {
      await recreateAccessDoc(mapped.docId, mapped.cleanEmail, mapped.fields);
      return true;
    }
    await updateDoc(ref, {
      ...mapped.fields,
      updatedAt: serverTimestamp(),
    });
    return true;
  }

  await setDoc(ref, {
    email: mapped.cleanEmail,
    ...mapped.fields,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return true;
}

export async function deleteMemberFromFirestore(
  idOrEmail: string
): Promise<boolean> {
  if (!auth.currentUser) return false;
  const raw = idOrEmail.trim();
  if (!raw) return false;
  const docId = raw.includes('@') ? emailToKey(raw) : raw;
  if (!VALID_DOC_ID_RE.test(docId) || docId === emailToKey(SUPER_ADMIN_EMAIL)) {
    return false;
  }
  await deleteDoc(doc(db, 'authorized_emails', docId));
  return true;
}

type PendingSyncOp =
  | {
      type: 'create';
      docId: string;
      cleanEmail: string;
      fields: FirestoreAccessFields;
    }
  | {
      type: 'update';
      docId: string;
      cleanEmail: string;
      fields: FirestoreAccessFields;
    }
  | {
      type: 'recreate';
      docId: string;
      cleanEmail: string;
      fields: FirestoreAccessFields;
    };

let inFlightSyncAll: Promise<AccessFirestoreSyncResult> | null = null;
let queuedSyncAllArgs: {
  members: AuthorizedEmail[];
  fallbackGrantedBy: string;
} | null = null;

async function runSyncAllMembersToFirestoreOnce(
  members: AuthorizedEmail[],
  fallbackGrantedBy: string
): Promise<AccessFirestoreSyncResult> {
  if (!auth.currentUser || members.length === 0) {
    return { syncedCount: 0, failedCount: 0, totalEligible: 0, firstError: null };
  }

  const existingSnap = await getDocs(collection(db, 'authorized_emails'));
  const existingById = new Map<string, Record<string, unknown>>();
  for (const d of existingSnap.docs) {
    existingById.set(d.id, d.data() as Record<string, unknown>);
  }

  const pendingOps: PendingSyncOp[] = [];
  let totalEligible = 0;

  for (const member of members) {
    const mapped = mapMemberToFirestoreAccess(member, fallbackGrantedBy);
    if (!mapped) continue;
    totalEligible += 1;

    const existingData = existingById.get(mapped.docId);
    if (!existingData) {
      pendingOps.push({
        type: 'create',
        docId: mapped.docId,
        cleanEmail: mapped.cleanEmail,
        fields: mapped.fields,
      });
      continue;
    }

    if (hasUnexpectedKeysOrInvalidShape(existingData, mapped.cleanEmail)) {
      pendingOps.push({
        type: 'recreate',
        docId: mapped.docId,
        cleanEmail: mapped.cleanEmail,
        fields: mapped.fields,
      });
      continue;
    }

    if (hasAccessFieldsChanged(existingData, mapped.fields)) {
      pendingOps.push({
        type: 'update',
        docId: mapped.docId,
        cleanEmail: mapped.cleanEmail,
        fields: mapped.fields,
      });
    }
  }

  if (pendingOps.length === 0) {
    return { syncedCount: 0, failedCount: 0, totalEligible, firstError: null };
  }

  let syncedCount = 0;
  let failedCount = 0;
  let firstError: string | null = null;
  const recordErr = (err: unknown) => {
    failedCount += 1;
    if (!firstError) {
      firstError = err instanceof Error ? err.message : String(err || 'Lỗi không xác định');
    }
  };

  const recreateOps = pendingOps.filter((op) => op.type === 'recreate');
  const batchableOps = pendingOps.filter((op) => op.type !== 'recreate');

  for (const op of recreateOps) {
    try {
      await recreateAccessDoc(op.docId, op.cleanEmail, op.fields);
      syncedCount += 1;
    } catch (err) {
      recordErr(err);
      console.warn(`Không thể tái tạo quyền Firestore cho ${op.cleanEmail}:`, err);
    }
  }

  const chunkSize = 400;
  for (let i = 0; i < batchableOps.length; i += chunkSize) {
    const chunk = batchableOps.slice(i, i + chunkSize);
    try {
      const batch = writeBatch(db);
      for (const op of chunk) {
        const ref = doc(db, 'authorized_emails', op.docId);
        if (op.type === 'create') {
          batch.set(ref, {
            email: op.cleanEmail,
            ...op.fields,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.update(ref, {
            ...op.fields,
            updatedAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
      syncedCount += chunk.length;
    } catch (batchErr) {
      console.warn(
        'Đồng bộ theo lô thất bại, đang chuyển sang đồng bộ từng tài khoản:',
        batchErr
      );
      for (const op of chunk) {
        const ref = doc(db, 'authorized_emails', op.docId);
        try {
          if (op.type === 'create') {
            await setDoc(ref, {
              email: op.cleanEmail,
              ...op.fields,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          } else {
            await updateDoc(ref, {
              ...op.fields,
              updatedAt: serverTimestamp(),
            });
          }
          syncedCount += 1;
        } catch {
          try {
            await recreateAccessDoc(op.docId, op.cleanEmail, op.fields);
            syncedCount += 1;
          } catch (singleErr) {
            recordErr(singleErr);
            console.warn(
              `Không thể đồng bộ quyền Firestore cho ${op.cleanEmail}:`,
              singleErr
            );
          }
        }
      }
    }
  }

  return { syncedCount, failedCount, totalEligible, firstError };
}

export async function syncAllMembersToFirestore(
  members: AuthorizedEmail[],
  fallbackGrantedBy: string
): Promise<AccessFirestoreSyncResult> {
  if (!auth.currentUser || members.length === 0) {
    return { syncedCount: 0, failedCount: 0, totalEligible: 0, firstError: null };
  }

  if (inFlightSyncAll) {
    queuedSyncAllArgs = { members, fallbackGrantedBy };
    return inFlightSyncAll;
  }

  const run = (async (): Promise<AccessFirestoreSyncResult> => {
    let totalSynced = 0;
    let lastFailed = 0;
    let lastEligible = 0;
    let lastError: string | null = null;
    let currentArgs: {
      members: AuthorizedEmail[];
      fallbackGrantedBy: string;
    } | null = { members, fallbackGrantedBy };

    while (currentArgs) {
      const nextBatch = currentArgs;
      queuedSyncAllArgs = null;
      const res = await runSyncAllMembersToFirestoreOnce(
        nextBatch.members,
        nextBatch.fallbackGrantedBy
      );
      totalSynced += res.syncedCount;
      lastFailed = res.failedCount;
      lastEligible = res.totalEligible;
      lastError = res.firstError;
      currentArgs = queuedSyncAllArgs;
    }
    return {
      syncedCount: totalSynced,
      failedCount: lastFailed,
      totalEligible: lastEligible,
      firstError: lastError,
    };
  })();

  inFlightSyncAll = run;
  try {
    return await run;
  } finally {
    if (inFlightSyncAll === run) {
      inFlightSyncAll = null;
    }
  }
}
