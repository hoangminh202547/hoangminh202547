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
    member.barcodeView || member.barcodeCreate || member.modulePerms?.scanner
  );
  const allowSchedule = Boolean(
    member.scheduleView || member.scheduleCreate || member.modulePerms?.schedule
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
    if (!hasAccessFieldsChanged(existingData, mapped.fields)) {
      return false;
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

export async function syncAllMembersToFirestore(
  members: AuthorizedEmail[],
  fallbackGrantedBy: string
): Promise<number> {
  if (!auth.currentUser || members.length === 0) return 0;

  const existingSnap = await getDocs(collection(db, 'authorized_emails'));
  const existingById = new Map<string, Record<string, unknown>>();
  for (const d of existingSnap.docs) {
    existingById.set(d.id, d.data() as Record<string, unknown>);
  }

  const pendingOps: Array<
    | {
        type: 'create';
        docId: string;
        cleanEmail: string;
        fields: FirestoreAccessFields;
      }
    | {
        type: 'update';
        docId: string;
        fields: FirestoreAccessFields;
      }
  > = [];

  for (const member of members) {
    const mapped = mapMemberToFirestoreAccess(member, fallbackGrantedBy);
    if (!mapped) continue;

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

    if (
      String(existingData.email || '') === mapped.cleanEmail &&
      existingData.createdAt &&
      hasAccessFieldsChanged(existingData, mapped.fields)
    ) {
      pendingOps.push({
        type: 'update',
        docId: mapped.docId,
        fields: mapped.fields,
      });
    }
  }

  if (pendingOps.length === 0) return 0;

  const chunkSize = 400;
  for (let i = 0; i < pendingOps.length; i += chunkSize) {
    const chunk = pendingOps.slice(i, i + chunkSize);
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
  }

  return pendingOps.length;
}
