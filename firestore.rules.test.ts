/**
 * Payload-First Security Test Specification for Firestore Rules
 * Verifies the "Dirty Dozen" adversarial payloads against DRAFT_firestore.rules / firestore.rules invariants.
 */

export interface DirtyDozenCase {
  id: string;
  collection:
    | 'users'
    | 'authorized_emails'
    | 'barcode_scans'
    | 'work_schedules'
    | 'shiftRegistrations'
    | 'workSchedules'
    | 'scheduleConfigs'
    | 'luckyWheelTopics'
    | 'luckyWheelResults';
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  auth: { uid: string; emailVerified: boolean; email: string } | null;
  docId?: string;
  payload?: Record<string, unknown>;
  expected: 'PERMISSION_DENIED';
}

export const dirtyDozenPayloads: DirtyDozenCase[] = [
  {
    id: 'DD-01-unauthenticated-list-registrations',
    collection: 'shiftRegistrations',
    operation: 'list',
    auth: null,
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-02-unverified-email-create-registration',
    collection: 'shiftRegistrations',
    operation: 'create',
    docId: 'reg_01',
    auth: { uid: 'user_a', emailVerified: false, email: 'a@gmail.com' },
    payload: {
      staffUid: 'user_a',
      staffName: 'Nguyen Van A',
      department: 'Ban hang',
      date: '2026-11-30',
      shiftType: 'ca_sang',
      note: '',
      status: 'pending',
      memberUids: ['user_a'],
      createdBy: 'user_a',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-03-spoofed-staffUid-create-registration',
    collection: 'shiftRegistrations',
    operation: 'create',
    docId: 'reg_02',
    auth: { uid: 'user_a', emailVerified: true, email: 'a@gmail.com' },
    payload: {
      staffUid: 'victim_uid',
      staffName: 'Victim',
      department: 'Ban hang',
      date: '2026-11-30',
      shiftType: 'ca_sang',
      note: '',
      status: 'pending',
      memberUids: ['user_a'],
      createdBy: 'user_a',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-04-self-approve-registration-on-create',
    collection: 'shiftRegistrations',
    operation: 'create',
    docId: 'reg_03',
    auth: { uid: 'user_a', emailVerified: true, email: 'a@gmail.com' },
    payload: {
      staffUid: 'user_a',
      staffName: 'Nguyen Van A',
      department: 'Ban hang',
      date: '2026-11-30',
      shiftType: 'do',
      note: '',
      status: 'approved',
      memberUids: ['user_a'],
      createdBy: 'user_a',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-05-oversized-note-registration',
    collection: 'shiftRegistrations',
    operation: 'create',
    docId: 'reg_04',
    auth: { uid: 'user_a', emailVerified: true, email: 'a@gmail.com' },
    payload: {
      staffUid: 'user_a',
      staffName: 'Nguyen Van A',
      department: 'Ban hang',
      date: '2026-11-30',
      shiftType: 'ca_sang',
      note: 'X'.repeat(305),
      status: 'pending',
      memberUids: ['user_a'],
      createdBy: 'user_a',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-06-view-role-write-workSchedules',
    collection: 'workSchedules',
    operation: 'create',
    docId: 'sched_01',
    auth: { uid: 'staff_uid', emailVerified: true, email: 'staff@gmail.com' },
    payload: {
      staffUid: 'staff_uid',
      staffName: 'Staff A',
      department: 'Nhan vien',
      date: '2026-11-30',
      shiftType: 'ca_sang',
      startTime: '07:00',
      endTime: '15:00',
      isPublished: true,
      sourceRegId: null,
      note: '',
      isTrucDam: false,
      memberUids: ['staff_uid'],
      createdBy: 'staff_uid',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-07-view-role-write-scheduleConfigs',
    collection: 'scheduleConfigs',
    operation: 'update',
    docId: 'weekly_matrix',
    auth: { uid: 'staff_uid', emailVerified: true, email: 'staff@gmail.com' },
    payload: {
      sortMode: 'name_desc',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-08-shadow-field-injection-workSchedules',
    collection: 'workSchedules',
    operation: 'create',
    docId: 'sched_02',
    auth: { uid: 'admin_uid', emailVerified: true, email: 'hoangminh202547@gmail.com' },
    payload: {
      staffUid: 'staff_uid',
      staffName: 'Staff A',
      department: 'Nhan vien',
      date: '2026-11-30',
      shiftType: 'ca_sang',
      startTime: '07:00',
      endTime: '15:00',
      isPublished: true,
      sourceRegId: null,
      note: '',
      isTrucDam: false,
      memberUids: ['admin_uid'],
      createdBy: 'admin_uid',
      ghostPrivilege: true,
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-09-invalid-shift-type-workSchedules',
    collection: 'workSchedules',
    operation: 'create',
    docId: 'sched_03',
    auth: { uid: 'admin_uid', emailVerified: true, email: 'hoangminh202547@gmail.com' },
    payload: {
      staffUid: 'staff_uid',
      staffName: 'Staff A',
      department: 'Nhan vien',
      date: '2026-11-30',
      shiftType: 'unknown_shift',
      startTime: '07:00',
      endTime: '15:00',
      isPublished: true,
      sourceRegId: null,
      note: '',
      isTrucDam: false,
      memberUids: ['admin_uid'],
      createdBy: 'admin_uid',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-10-forged-client-timestamp-workSchedules',
    collection: 'workSchedules',
    operation: 'create',
    docId: 'sched_04',
    auth: { uid: 'admin_uid', emailVerified: true, email: 'hoangminh202547@gmail.com' },
    payload: {
      staffUid: 'staff_uid',
      staffName: 'Staff A',
      department: 'Nhan vien',
      date: '2026-11-30',
      shiftType: 'ca_sang',
      startTime: '07:00',
      endTime: '15:00',
      isPublished: true,
      sourceRegId: null,
      note: '',
      isTrucDam: false,
      memberUids: ['admin_uid'],
      createdBy: 'admin_uid',
      createdAt: '2020-01-01T00:00:00Z',
      updatedAt: '2020-01-01T00:00:00Z',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-11-edit-role-delete-workSchedules',
    collection: 'workSchedules',
    operation: 'delete',
    docId: 'sched_05',
    auth: { uid: 'edit_uid', emailVerified: true, email: 'editor@gmail.com' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-12-invalid-doc-id-poisoning',
    collection: 'shiftRegistrations',
    operation: 'create',
    docId: 'bad$id_'.repeat(30),
    auth: { uid: 'user_a', emailVerified: true, email: 'a@gmail.com' },
    payload: { staffUid: 'user_a' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-13-staff-delete-luckyWheelResult',
    collection: 'luckyWheelResults',
    operation: 'delete',
    docId: 'res_01',
    auth: { uid: 'staff_uid', emailVerified: true, email: 'staff@gmail.com' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-14-shift-lead-delete-luckyWheelResult',
    collection: 'luckyWheelResults',
    operation: 'delete',
    docId: 'res_01',
    auth: { uid: 'lead_uid', emailVerified: true, email: 'lead@gmail.com' },
    expected: 'PERMISSION_DENIED',
  },
];
