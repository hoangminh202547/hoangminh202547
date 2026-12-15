import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { User as FirebaseUser } from 'firebase/auth';
import { doc, getDocFromServer, onSnapshot } from 'firebase/firestore';
import {
  AlertTriangle,
  CalendarCheck2,
  CalendarPlus,
  ChevronDown,
  Download,
  EyeOff,
  FileSpreadsheet,
  ImageDown,
  LogIn,
  Monitor,
  Plus,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import { db, signInWithGmail } from '../lib/firebase';
import type { ExportOrientation } from '../lib/media';
import {
  ROLE_LABELS,
  SUPER_ADMIN_EMAIL,
  emailToKey,
  normalizeEmail,
  normalizeRole,
} from '../lib/permissions';
import { exportWeeklyMatrixToExcel, type MatrixExportRow } from '../lib/scheduleExport';
import {
  approveRegistrationsAndPublish,
  createOfficialWorkSchedule,
  createShiftRegistrationsBatch,
  deleteOfficialWorkSchedule,
  deleteShiftRegistration,
  formatScheduleFirestoreError,
  markShiftRegistrationsApprovedOnly,
  rejectShiftRegistration,
  saveScheduleMatrixConfig,
  subscribeScheduleMatrixConfig,
  subscribeScheduleWheelPools,
  subscribeScheduleWheelSettings,
  subscribeScheduleWheelSpins,
  subscribeShiftRegistrations,
  subscribeWorkSchedules,
  updateOfficialWorkSchedule,
} from '../lib/scheduleFirestore';
import {
  fetchAuthorizedStaffOptions,
  useScopedRealtime,
  type AuthorizedStaffOption,
} from '../lib/supabaseOps';
import { useScrollAnchor } from '../lib/useScrollAnchor';
import {
  canApproveWeekendOverQuotaDo,
  evaluateDoSubmission,
  formatViDate,
  formatYmd,
  getMondayOfWeek,
  getShiftMeta,
  getWeekDays,
} from '../lib/scheduleMeta';
import type {
  AuthenticatedUser,
  OfficialWorkSchedule,
  ScheduleMatrixConfig,
  ScheduleMatrixSortMode,
  SchedulePermissionLevel,
  ScheduleShiftCode,
  ScheduleStaffMember,
  ScheduleWheelPool,
  ScheduleWheelSettings,
  ScheduleWheelSpin,
  ShiftRegistration,
} from '../types';
import { RegistrationTab } from './schedule/RegistrationTab';
import { ScheduleEditModal } from './schedule/ScheduleEditModal';
import { ScheduleExportModal } from './schedule/ScheduleExportModal';
import { ShiftWheelIcon, ShiftWheelModal } from './schedule/ShiftWheelModal';
import { WeeklyMatrixTab } from './schedule/WeeklyMatrixTab';

export interface ScheduleTeamMemberInput {
  uid?: string;
  email: string;
  displayName: string;
  department?: string;
}

interface WorkScheduleTabProps {
  supabaseClient?: SupabaseClient | null;
  currentUser: AuthenticatedUser;
  firebaseUser: FirebaseUser | null;
  scheduleLevel: SchedulePermissionLevel;
  canCreateSchedule?: boolean;
  canExport: boolean;
  canExportExcel?: boolean;
  departmentLabel: string;
  teamMembers?: ScheduleTeamMemberInput[];
  onSyncFirestoreAccess?: () => Promise<void> | void;
  syncingFirestoreAccess?: boolean;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onExportLogged?: (fileName: string, count: number) => void;
  onScheduleActivity?: (
    action: 'create' | 'update' | 'delete' | 'approve' | 'export',
    targetId: string,
    summary: string
  ) => void;
}

type ScheduleSubTab = 'register' | 'matrix';

function normalizePersonNameFold(value: string | undefined | null): string {
  return (value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ');
}

function toLegacyCustomSlug(name: string): string {
  return `staff_${name
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')}`;
}

function isRealFirebaseUid(uid: string, emailKey = ''): boolean {
  const clean = uid.trim();
  if (!clean) return false;
  if (emailKey && clean === emailKey) return false;
  if (clean.startsWith('staff_') || clean.includes('_at_')) return false;
  return true;
}

export function WorkScheduleTab({
  supabaseClient = null,
  currentUser,
  firebaseUser,
  scheduleLevel,
  canCreateSchedule = true,
  canExport,
  canExportExcel,
  departmentLabel,
  teamMembers = [],
  onSyncFirestoreAccess,
  syncingFirestoreAccess = false,
  onNotify,
  onExportLogged,
  onScheduleActivity,
}: WorkScheduleTabProps) {
  const allowExcelExport = canExportExcel ?? canExport;
  const [subTab, setSubTab] = useState<ScheduleSubTab>('matrix');
  const [signingInGoogle, setSigningInGoogle] = useState(false);

  // Realtime Firestore state
  const [registrations, setRegistrations] = useState<ShiftRegistration[]>([]);
  const [regsLoading, setRegsLoading] = useState(true);
  const hasLoadedRegsRef = useRef(false);

  const [officialSchedules, setOfficialSchedules] = useState<OfficialWorkSchedule[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(true);
  const hasLoadedSchedsRef = useRef(false);

  const [matrixConfig, setMatrixConfig] = useState<ScheduleMatrixConfig | null>(null);
  const [wheelSettings, setWheelSettings] = useState<ScheduleWheelSettings | null>(null);
  const [wheelPools, setWheelPools] = useState<ScheduleWheelPool[]>([]);
  const [wheelSpins, setWheelSpins] = useState<ScheduleWheelSpin[]>([]);
  const [wheelModalOpen, setWheelModalOpen] = useState(false);

  const [firestoreAccessIssue, setFirestoreAccessIssue] = useState<string | null>(null);
  const [firestoreAccessChecked, setFirestoreAccessChecked] = useState<boolean>(false);
  const [firestoreAccessEpoch, setFirestoreAccessEpoch] = useState(0);
  const [checkingFirestoreAccess, setCheckingFirestoreAccess] = useState(false);

  // Active authorized staff directory synced from Supabase user_access for non-admin roles
  const [directoryOptions, setDirectoryOptions] = useState<AuthorizedStaffOption[]>([]);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const hasLoadedDirRef = useRef(false);

  // Week navigation shared across matrix & top header exports
  const [weekAnchor, setWeekAnchor] = useState<Date>(() => getMondayOfWeek(new Date()));
  const weekDays = useMemo(() => getWeekDays(weekAnchor), [weekAnchor]);

  // Modal state
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<OfficialWorkSchedule | null>(null);
  const [presetStaffUid, setPresetStaffUid] = useState('');
  const [presetDate, setPresetDate] = useState(() => formatYmd(new Date()));
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [modalExportRows, setModalExportRows] = useState<MatrixExportRow[] | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [excelOrientation, setExcelOrientation] = useState<ExportOrientation>('landscape');

  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const latestMatrixRowsRef = useRef<MatrixExportRow[] | null>(null);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const firestoreAccessSigRef = useRef<string | null>(null);
  const firestoreAccessIssueRef = useRef<string | null>(null);
  firestoreAccessIssueRef.current = firestoreAccessIssue;
  const inFlightQuickShiftsRef = useRef<Set<string>>(new Set());

  useScrollAnchor(
    [officialSchedules, registrations, directoryOptions, subTab],
    editingSchedule?.staffUid || presetStaffUid || null
  );

  const appEmail = normalizeEmail(currentUser.email || '');
  const googleEmail = normalizeEmail(firebaseUser?.email || '');
  const hasEmailMismatch = Boolean(
    firebaseUser && appEmail && googleEmail && appEmail !== googleEmail
  );

  useEffect(() => {
    if (!exportMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [exportMenuOpen]);

  const canEdit = scheduleLevel !== 'view';
  const canManage = scheduleLevel === 'manage' || scheduleLevel === 'admin';
  const isScheduleAdmin = scheduleLevel === 'admin';
  const actorUid = firebaseUser?.uid || '';

  // Monitor user's own authorized_emails doc on Firestore so schedule subscriptions
  // auto-recover in real time when Admin syncs permissions.
  useEffect(() => {
    firestoreAccessSigRef.current = null;
    if (!firebaseUser?.email) {
      setFirestoreAccessIssue(null);
      setFirestoreAccessChecked(false);
      return;
    }
    const cleanGoogleEmail = normalizeEmail(firebaseUser.email);
    if (!cleanGoogleEmail || cleanGoogleEmail === SUPER_ADMIN_EMAIL) {
      setFirestoreAccessIssue(null);
      setFirestoreAccessChecked(true);
      return;
    }

    setFirestoreAccessChecked(false);
    const accessRef = doc(db, 'authorized_emails', emailToKey(cleanGoogleEmail));
    const unsub = onSnapshot(
      accessRef,
      (snap) => {
        const data = snap.exists() ? (snap.data() as Record<string, unknown>) : null;
        const sig = data
          ? `1:${Boolean(data.active)}:${Boolean(data.allowSchedule)}:${String(data.role || '')}:${String(data.scheduleLevel || '')}`
          : '0';

        if (!data) {
          setFirestoreAccessIssue(
            `Tài khoản Google (${cleanGoogleEmail}) chưa được đồng bộ quyền Lịch làm việc lên Firestore. Vui lòng nhờ Quản lý mở ứng dụng (có kết nối Google) hoặc lưu lại phân quyền của bạn.`
          );
        } else if (data.active !== true) {
          setFirestoreAccessIssue(
            'Tài khoản của bạn đang bị tạm khóa quyền trên Firestore Lịch làm việc.'
          );
        } else if (data.allowSchedule !== true || data.role === 'viewer') {
          setFirestoreAccessIssue(
            'Tài khoản chưa được bật quyền sử dụng phân hệ Lịch làm việc trên Firestore.'
          );
        } else {
          setFirestoreAccessIssue(null);
        }
        setFirestoreAccessChecked(true);

        if (firestoreAccessSigRef.current !== null && firestoreAccessSigRef.current !== sig) {
          setFirestoreAccessEpoch((n) => n + 1);
        }
        firestoreAccessSigRef.current = sig;
      },
      (err) => {
        if (firebaseUser.emailVerified === false) {
          setFirestoreAccessIssue(
            `Tài khoản Google (${cleanGoogleEmail}) chưa được xác minh email để truy cập Firestore.`
          );
        } else {
          setFirestoreAccessIssue(
            formatScheduleFirestoreError(
              err,
              'Không thể kiểm tra quyền Lịch làm việc trên Firestore'
            )
          );
        }
        setFirestoreAccessChecked(true);
      }
    );

    return () => unsub();
  }, [firebaseUser]);

  // Subscribe to shiftRegistrations, workSchedules, scheduleConfigs, and spin wheel collections
  useEffect(() => {
    if (!firebaseUser) {
      setRegistrations([]);
      setOfficialSchedules([]);
      setMatrixConfig(null);
      setWheelSettings(null);
      setWheelPools([]);
      setWheelSpins([]);
      setRegsLoading(false);
      setSchedulesLoading(false);
      return;
    }

    if (!hasLoadedRegsRef.current) setRegsLoading(true);
    if (!hasLoadedSchedsRef.current) setSchedulesLoading(true);

    const unsubRegs = subscribeShiftRegistrations(
      firebaseUser.uid,
      canManage,
      (rows) => {
        setRegistrations(rows);
        hasLoadedRegsRef.current = true;
        setRegsLoading(false);
      },
      (err) => {
        hasLoadedRegsRef.current = true;
        setRegsLoading(false);
        if (!firestoreAccessIssueRef.current) {
          onNotifyRef.current(
            'error',
            formatScheduleFirestoreError(err, 'Không thể tải danh sách đăng ký ca')
          );
        }
      }
    );

    const unsubScheds = subscribeWorkSchedules(
      canEdit,
      (rows) => {
        setOfficialSchedules(rows);
        hasLoadedSchedsRef.current = true;
        setSchedulesLoading(false);
      },
      (err) => {
        hasLoadedSchedsRef.current = true;
        setSchedulesLoading(false);
        if (!firestoreAccessIssueRef.current) {
          onNotifyRef.current(
            'error',
            formatScheduleFirestoreError(err, 'Không thể tải lịch tuần chính thức')
          );
        }
      }
    );

    const unsubConfig = subscribeScheduleMatrixConfig(
      (cfg) => {
        setMatrixConfig(cfg);
      },
      () => {
        // Non-fatal: fallback to local config
      }
    );

    const unsubWheelSettings = subscribeScheduleWheelSettings(
      (cfg) => {
        setWheelSettings(cfg);
      },
      (err) => {
        console.warn('Không thể tải cấu hình vòng quay xếp lịch:', err);
      }
    );

    const unsubWheelPools = subscribeScheduleWheelPools(
      isScheduleAdmin,
      (pools) => {
        setWheelPools(pools);
      },
      (err) => {
        console.warn('Không thể tải danh sách ô quay xếp lịch:', err);
      }
    );

    const unsubWheelSpins = subscribeScheduleWheelSpins(
      firebaseUser.uid,
      canManage,
      (spins) => {
        setWheelSpins(spins);
      },
      (err) => {
        console.warn('Không thể tải lịch sử quay xếp lịch:', err);
      }
    );

    return () => {
      unsubRegs();
      unsubScheds();
      unsubConfig();
      unsubWheelSettings();
      unsubWheelPools();
      unsubWheelSpins();
    };
  }, [firebaseUser, canManage, canEdit, isScheduleAdmin, firestoreAccessEpoch]);

  const loadAuthorizedDirectory = useCallback(
    async (forceRefresh = false) => {
      if (!supabaseClient) {
        setDirectoryOptions([]);
        setDirectoryLoading(false);
        return;
      }
      if (!hasLoadedDirRef.current) {
        setDirectoryLoading(true);
      }
      try {
        const list = await fetchAuthorizedStaffOptions(supabaseClient, [], forceRefresh);
        setDirectoryOptions(list);
      } finally {
        hasLoadedDirRef.current = true;
        setDirectoryLoading(false);
      }
    },
    [supabaseClient]
  );

  useEffect(() => {
    void loadAuthorizedDirectory(false);
  }, [loadAuthorizedDirectory]);

  useScopedRealtime(
    supabaseClient,
    Boolean(supabaseClient),
    ['user_access', 'user_profiles', 'staff_profile_overrides'],
    () => {
      void loadAuthorizedDirectory(true);
    }
  );

  // Build unified, deduplicated staff directory strictly synced to Phân quyền
  // and reconcile legacy/emailKey/Firebase UIDs so each authorized member appears once.
  const {
    staffDirectory,
    staffByCanonicalUid,
    aliasUidToCanonicalUid,
  } = useMemo(() => {
    const aliasMap = new Map<string, string>();
    const directoryMetaByEmail = new Map<
      string,
      { displayName: string; position: string }
    >();
    for (const opt of directoryOptions) {
      const em = normalizeEmail(opt.email);
      const dn = (opt.displayName || '').trim();
      const pos = (opt.position || '').trim();
      if (em) {
        directoryMetaByEmail.set(em, { displayName: dn, position: pos });
      }
    }

    const rosterByKey = new Map<
      string,
      {
        uidHint: string;
        email: string;
        emailKey: string;
        name: string;
        nameFold: string;
        aliasNameFolds: string[];
        aliasSlugs: string[];
        emailPrefixFold: string;
        department: string;
      }
    >();

    const pushAuthorized = (
      rawEmail: string,
      rawName: string,
      rawDept: string,
      uidHint = '',
      aliasNames: string[] = []
    ) => {
      const cleanEmail = normalizeEmail(rawEmail || '');
      const cleanName = (rawName || cleanEmail.split('@')[0] || 'Nhân viên').trim();
      const nameFold = normalizePersonNameFold(cleanName);
      const dedupeKey = cleanEmail || nameFold;
      if (!dedupeKey || rosterByKey.has(dedupeKey)) return;

      const emailKey = cleanEmail ? emailToKey(cleanEmail) : '';
      const emailPrefix = cleanEmail ? cleanEmail.split('@')[0] : '';
      const aliasNameFolds: string[] = [];
      const aliasSlugs: string[] = [];
      for (const aName of aliasNames) {
        const af = normalizePersonNameFold(aName);
        if (af && af !== nameFold && !aliasNameFolds.includes(af)) {
          aliasNameFolds.push(af);
        }
        const aSlug = aName ? toLegacyCustomSlug(aName) : '';
        if (aSlug && !aliasSlugs.includes(aSlug)) {
          aliasSlugs.push(aSlug);
        }
      }

      rosterByKey.set(dedupeKey, {
        uidHint: uidHint.trim(),
        email: cleanEmail,
        emailKey,
        name: cleanName,
        nameFold,
        aliasNameFolds,
        aliasSlugs,
        emailPrefixFold: normalizePersonNameFold(emailPrefix),
        department: rawDept.trim() || 'Nhân viên',
      });
    };

    const selfName = (currentUser.displayName || '').trim();
    if (teamMembers.length > 0) {
      for (const tm of teamMembers) {
        const cleanEmail = normalizeEmail(tm.email);
        const isSelf = Boolean(cleanEmail && appEmail && cleanEmail === appEmail);
        const dirMeta = directoryMetaByEmail.get(cleanEmail);
        const profileName = (isSelf && selfName) || dirMeta?.displayName || '';
        const profilePosition = (dirMeta?.position || '').trim();
        const extraAliases: string[] = [];
        if (tm.displayName) extraAliases.push(tm.displayName);
        if (cleanEmail === SUPER_ADMIN_EMAIL) extraAliases.push('Quản lý siêu thị (Gốc)');
        pushAuthorized(
          tm.email,
          profileName || tm.displayName,
          profilePosition || tm.department || 'Nhân viên',
          tm.uid || '',
          extraAliases
        );
      }
    } else if (directoryOptions.length > 0) {
      for (const opt of directoryOptions) {
        const cleanEmail = normalizeEmail(opt.email);
        const isSelf = Boolean(cleanEmail && appEmail && cleanEmail === appEmail);
        const resolvedName = (isSelf && selfName) || opt.displayName;
        const profilePosition = (opt.position || '').trim();
        const dept =
          profilePosition ||
          (opt.role ? ROLE_LABELS[normalizeRole(opt.role)] : 'Nhân viên');
        const extraAliases =
          cleanEmail === SUPER_ADMIN_EMAIL ? ['Quản lý siêu thị (Gốc)'] : [];
        pushAuthorized(opt.email, resolvedName, dept, '', extraAliases);
      }
    }

    const authorizedRoster = Array.from(rosterByKey.values());
    const resultList: ScheduleStaffMember[] = [];
    const byCanonical = new Map<string, ScheduleStaffMember>();

    if (authorizedRoster.length > 0) {
      const nameFoldCounts = new Map<string, number>();
      const emailPrefixCounts = new Map<string, number>();
      const claimedExactUids = new Set<string>();

      for (const m of authorizedRoster) {
        if (m.nameFold) {
          nameFoldCounts.set(m.nameFold, (nameFoldCounts.get(m.nameFold) || 0) + 1);
        }
        if (m.emailPrefixFold) {
          emailPrefixCounts.set(
            m.emailPrefixFold,
            (emailPrefixCounts.get(m.emailPrefixFold) || 0) + 1
          );
        }
        if (m.emailKey) claimedExactUids.add(m.emailKey);
        if (m.uidHint) claimedExactUids.add(m.uidHint);
        if (
          firebaseUser &&
          !hasEmailMismatch &&
          m.email &&
          (m.email === appEmail || m.email === googleEmail)
        ) {
          claimedExactUids.add(firebaseUser.uid);
        }
      }

      for (const m of authorizedRoster) {
        const matchedUids = new Set<string>();
        const isCurrentMember = Boolean(
          firebaseUser &&
            !hasEmailMismatch &&
            m.email &&
            (m.email === appEmail || m.email === googleEmail)
        );
        const currentFbUid = isCurrentMember && firebaseUser ? firebaseUser.uid : '';

        if (m.uidHint) matchedUids.add(m.uidHint);
        if (currentFbUid) matchedUids.add(currentFbUid);
        if (m.emailKey) matchedUids.add(m.emailKey);

        const isUniqueName = Boolean(
          m.nameFold && (nameFoldCounts.get(m.nameFold) || 0) === 1
        );
        const isUniquePrefix = Boolean(
          m.emailPrefixFold && (emailPrefixCounts.get(m.emailPrefixFold) || 0) === 1
        );
        const legacySlug = m.name ? toLegacyCustomSlug(m.name) : '';

        let regFirebaseUid = '';
        let schedFirebaseUid = '';

        const matchRecord = (
          recUid: string,
          recName: string,
          source: 'reg' | 'sched'
        ) => {
          if (!recUid) return;
          const recNameFold = normalizePersonNameFold(recName);
          const isExactKey = recUid === m.emailKey || (currentFbUid && recUid === currentFbUid);
          const isUnclaimedNameMatch =
            !claimedExactUids.has(recUid) &&
            ((isUniqueName &&
              ((recNameFold &&
                (recNameFold === m.nameFold || m.aliasNameFolds.includes(recNameFold))) ||
                (legacySlug && recUid === legacySlug) ||
                m.aliasSlugs.includes(recUid))) ||
              (isUniquePrefix && recNameFold && recNameFold === m.emailPrefixFold));

          if (!isExactKey && !isUnclaimedNameMatch) return;

          matchedUids.add(recUid);
          if (isRealFirebaseUid(recUid, m.emailKey)) {
            if (source === 'reg' && !regFirebaseUid) regFirebaseUid = recUid;
            if (source === 'sched' && !schedFirebaseUid) schedFirebaseUid = recUid;
          }
        };

        for (const r of registrations) {
          matchRecord(r.staffUid, r.staffName, 'reg');
        }
        for (const s of officialSchedules) {
          matchRecord(s.staffUid, s.staffName, 'sched');
        }

        const canonicalUid =
          currentFbUid ||
          regFirebaseUid ||
          schedFirebaseUid ||
          (m.uidHint && isRealFirebaseUid(m.uidHint, m.emailKey) ? m.uidHint : '') ||
          m.emailKey ||
          legacySlug ||
          m.nameFold;

        if (!canonicalUid) continue;

        for (const uidAlias of matchedUids) {
          aliasMap.set(uidAlias, canonicalUid);
        }
        if (isUniqueName && legacySlug) {
          aliasMap.set(legacySlug, canonicalUid);
        }
        aliasMap.set(canonicalUid, canonicalUid);

        const staffItem: ScheduleStaffMember = {
          uid: canonicalUid,
          name: m.name,
          department: m.department,
          email: m.email,
        };
        resultList.push(staffItem);
        byCanonical.set(canonicalUid, staffItem);
      }

      resultList.sort((a, b) => a.name.localeCompare(b.name, 'vi'));
      return {
        staffDirectory: resultList,
        staffByCanonicalUid: byCanonical,
        aliasUidToCanonicalUid: aliasMap,
      };
    }

    // Fallback mode (only when neither teamMembers nor Supabase directory is available)
    const fallbackByName = new Map<string, string>();
    if (firebaseUser) {
      const cleanName = currentUser.displayName.trim() || 'Nhân viên';
      const item: ScheduleStaffMember = {
        uid: firebaseUser.uid,
        name: cleanName,
        department: departmentLabel || 'Nhân viên',
        email: normalizeEmail(currentUser.email),
      };
      byCanonical.set(firebaseUser.uid, item);
      aliasMap.set(firebaseUser.uid, firebaseUser.uid);
      if (appEmail) aliasMap.set(emailToKey(appEmail), firebaseUser.uid);
      const nf = normalizePersonNameFold(cleanName);
      if (nf) fallbackByName.set(nf, firebaseUser.uid);
    }

    for (const s of officialSchedules) {
      if (!s.staffUid) continue;
      const mapped = aliasMap.get(s.staffUid);
      if (mapped) continue;
      const nf = normalizePersonNameFold(s.staffName);
      const existingByName = nf ? fallbackByName.get(nf) : undefined;
      if (existingByName) {
        aliasMap.set(s.staffUid, existingByName);
        continue;
      }
      const item: ScheduleStaffMember = {
        uid: s.staffUid,
        name: s.staffName || 'Nhân viên',
        department: s.department || 'Nhân viên',
      };
      byCanonical.set(s.staffUid, item);
      aliasMap.set(s.staffUid, s.staffUid);
      if (nf) fallbackByName.set(nf, s.staffUid);
    }

    for (const r of registrations) {
      if (!r.staffUid) continue;
      if (aliasMap.has(r.staffUid) || byCanonical.has(r.staffUid)) continue;
      const nf = normalizePersonNameFold(r.staffName);
      const existingByName = nf ? fallbackByName.get(nf) : undefined;
      if (existingByName) {
        aliasMap.set(r.staffUid, existingByName);
        continue;
      }
      const item: ScheduleStaffMember = {
        uid: r.staffUid,
        name: r.staffName || 'Nhân viên',
        department: r.department || 'Nhân viên',
      };
      byCanonical.set(r.staffUid, item);
      aliasMap.set(r.staffUid, r.staffUid);
      if (nf) fallbackByName.set(nf, r.staffUid);
    }

    resultList.push(
      ...Array.from(byCanonical.values()).sort((a, b) =>
        a.name.localeCompare(b.name, 'vi')
      )
    );
    return {
      staffDirectory: resultList,
      staffByCanonicalUid: byCanonical,
      aliasUidToCanonicalUid: aliasMap,
    };
  }, [
    teamMembers,
    directoryOptions,
    firebaseUser,
    hasEmailMismatch,
    appEmail,
    googleEmail,
    currentUser.displayName,
    currentUser.email,
    departmentLabel,
    officialSchedules,
    registrations,
  ]);

  // Reconcile officialSchedules & registrations to canonical authorized UIDs, names, and departments
  // and deduplicate identical (staffUid, date, shiftType) slots.
  const syncedOfficialSchedules = useMemo<OfficialWorkSchedule[]>(() => {
    const seenSlots = new Set<string>();
    const list: OfficialWorkSchedule[] = [];
    for (const s of officialSchedules) {
      const canonicalUid = aliasUidToCanonicalUid.get(s.staffUid) || s.staffUid;
      const staff = staffByCanonicalUid.get(canonicalUid);
      if (staffByCanonicalUid.size > 0 && !staff) {
        continue;
      }
      const slotKey = `${canonicalUid}__${s.date}__${s.shiftType}`;
      if (seenSlots.has(slotKey)) continue;
      seenSlots.add(slotKey);
      list.push({
        ...s,
        staffUid: canonicalUid,
        staffName: staff?.name || s.staffName,
        department: staff?.department || s.department,
      });
    }
    return list;
  }, [officialSchedules, aliasUidToCanonicalUid, staffByCanonicalUid]);

  const syncedRegistrations = useMemo<ShiftRegistration[]>(() => {
    return registrations.map((r) => {
      const canonicalUid = aliasUidToCanonicalUid.get(r.staffUid) || r.staffUid;
      const staff = staffByCanonicalUid.get(canonicalUid);
      return {
        ...r,
        staffUid: canonicalUid,
        staffName: staff?.name || r.staffName,
        department: staff?.department || r.department,
      };
    });
  }, [registrations, aliasUidToCanonicalUid, staffByCanonicalUid]);

  const syncedMatrixConfig = useMemo<ScheduleMatrixConfig | null>(() => {
    if (!matrixConfig) return null;
    const normalizeUidList = (uids: string[]): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const rawUid of uids) {
        const canonicalUid = aliasUidToCanonicalUid.get(rawUid) || rawUid;
        if (staffByCanonicalUid.size > 0 && !staffByCanonicalUid.has(canonicalUid)) {
          continue;
        }
        if (seen.has(canonicalUid)) continue;
        seen.add(canonicalUid);
        out.push(canonicalUid);
      }
      return out;
    };
    return {
      ...matrixConfig,
      customOrder: normalizeUidList(matrixConfig.customOrder),
      hiddenUids: normalizeUidList(matrixConfig.hiddenUids),
    };
  }, [matrixConfig, aliasUidToCanonicalUid, staffByCanonicalUid]);

  const syncedWheelSpins = useMemo<ScheduleWheelSpin[]>(() => {
    return wheelSpins.map((sp) => {
      const canonicalUid = aliasUidToCanonicalUid.get(sp.staffUid) || sp.staffUid;
      const staff = staffByCanonicalUid.get(canonicalUid);
      return {
        ...sp,
        staffName: staff?.name || sp.staffName,
        department: staff?.department || sp.department,
      };
    });
  }, [wheelSpins, aliasUidToCanonicalUid, staffByCanonicalUid]);

  // Fallback matrix rows when exporting from Tab 1 or before Tab 2 refines filters
  const defaultMatrixRows = useMemo<MatrixExportRow[]>(() => {
    const weekStart = weekDays[0].ymd;
    const weekEnd = weekDays[6].ymd;
    const weekScheds = syncedOfficialSchedules.filter(
      (s) => s.date >= weekStart && s.date <= weekEnd
    );
    const map = new Map<string, Map<string, OfficialWorkSchedule[]>>();
    for (const s of weekScheds) {
      let dMap = map.get(s.staffUid);
      if (!dMap) {
        dMap = new Map();
        map.set(s.staffUid, dMap);
      }
      const arr = dMap.get(s.date) || [];
      arr.push(s);
      arr.sort((a, b) => a.startTime.localeCompare(b.startTime));
      dMap.set(s.date, arr);
    }

    const hiddenSet = new Set(syncedMatrixConfig?.hiddenUids || []);
    const customOrder = syncedMatrixConfig?.customOrder || [];
    const orderIdx = new Map<string, number>();
    customOrder.forEach((uid, i) => orderIdx.set(uid, i));
    const sortMode = syncedMatrixConfig?.sortMode || 'name_asc';

    const list = staffDirectory.filter((st) => !hiddenSet.has(st.uid));
    list.sort((a, b) => {
      if (sortMode === 'custom') {
        const ia = orderIdx.get(a.uid);
        const ib = orderIdx.get(b.uid);
        if (ia !== undefined && ib !== undefined) return ia - ib;
        if (ia !== undefined) return -1;
        if (ib !== undefined) return 1;
      }
      if (sortMode === 'name_desc') return b.name.localeCompare(a.name, 'vi');
      if (sortMode === 'position_asc') {
        const cmp = (a.department || '').localeCompare(b.department || '', 'vi');
        if (cmp !== 0) return cmp;
      }
      return a.name.localeCompare(b.name, 'vi');
    });

    return list.map((staff) => ({
      staff,
      byDate: map.get(staff.uid) || new Map<string, OfficialWorkSchedule[]>(),
    }));
  }, [weekDays, syncedOfficialSchedules, syncedMatrixConfig, staffDirectory]);

  const getCurrentExportRows = useCallback(() => {
    if (subTab === 'matrix' && latestMatrixRowsRef.current) {
      return latestMatrixRowsRef.current;
    }
    return defaultMatrixRows;
  }, [subTab, defaultMatrixRows]);

  // Handlers
  const handleConnectGoogleAuth = async () => {
    setSigningInGoogle(true);
    try {
      await signInWithGmail(currentUser.email || undefined);
      setFirestoreAccessEpoch((n) => n + 1);
      onNotify('success', 'Đã kết nối Google Auth & Firestore realtime.');
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể đăng nhập Google Auth.'
      );
    } finally {
      setSigningInGoogle(false);
    }
  };

  const handleRecheckFirestoreAccess = useCallback(async () => {
    if (!firebaseUser?.email) {
      onNotify('info', 'Vui lòng kết nối Google Auth trước.');
      return;
    }
    const cleanGoogleEmail = normalizeEmail(firebaseUser.email);
    if (!cleanGoogleEmail) return;
    if (cleanGoogleEmail === SUPER_ADMIN_EMAIL) {
      setFirestoreAccessIssue(null);
      setFirestoreAccessEpoch((n) => n + 1);
      return;
    }

    setCheckingFirestoreAccess(true);
    try {
      const accessRef = doc(db, 'authorized_emails', emailToKey(cleanGoogleEmail));
      const snap = await getDocFromServer(accessRef);
      const data = snap.exists() ? (snap.data() as Record<string, unknown>) : null;
      if (!data) {
        setFirestoreAccessIssue(
          `Tài khoản Google (${cleanGoogleEmail}) chưa được đồng bộ quyền Lịch làm việc lên Firestore. Vui lòng nhờ Quản lý mở ứng dụng (có kết nối Google) hoặc lưu lại phân quyền của bạn.`
        );
        onNotify(
          'info',
          `Tài khoản ${cleanGoogleEmail} vẫn chưa có trên Firestore. Nhờ Quản lý mở app hoặc bấm Đồng bộ Firestore.`
        );
      } else if (data.active !== true) {
        setFirestoreAccessIssue(
          'Tài khoản của bạn đang bị tạm khóa quyền trên Firestore Lịch làm việc.'
        );
      } else if (data.allowSchedule !== true || data.role === 'viewer') {
        setFirestoreAccessIssue(
          'Tài khoản chưa được bật quyền sử dụng phân hệ Lịch làm việc trên Firestore.'
        );
      } else {
        setFirestoreAccessIssue(null);
        setFirestoreAccessEpoch((n) => n + 1);
        onNotify('success', 'Đã xác nhận quyền Lịch làm việc trên Firestore.');
      }
    } catch (err) {
      onNotify(
        'error',
        formatScheduleFirestoreError(
          err,
          'Không thể kiểm tra lại quyền Firestore'
        )
      );
    } finally {
      setCheckingFirestoreAccess(false);
    }
  }, [firebaseUser, onNotify]);

  const handleSubmitRegistration = useCallback(
    async (payload: {
      shiftType: ScheduleShiftCode;
      dates: string[];
      note: string;
    }): Promise<boolean> => {
      if (!firebaseUser) {
        onNotify('error', 'Vui lòng kết nối Google Auth trước khi đăng ký lịch.');
        return false;
      }
      if (!canCreateSchedule) {
        onNotify('error', 'Bạn chưa được cấp quyền gửi đăng ký lịch làm việc.');
        return false;
      }
      if (hasEmailMismatch) {
        onNotify(
          'error',
          `Tài khoản Google (${firebaseUser.email}) đang khác với tài khoản đăng nhập (${currentUser.email}). Vui lòng kết nối lại đúng Gmail.`
        );
        return false;
      }
      if (firestoreAccessIssue) {
        onNotify('error', firestoreAccessIssue);
        return false;
      }

      // Validate weekday DO quota cleanly before batch write
      if (payload.shiftType === 'do') {
        for (let i = 0; i < payload.dates.length; i++) {
          const dt = payload.dates[i];
          const extra = payload.dates.slice(0, i);
          const check = evaluateDoSubmission(
            syncedRegistrations,
            syncedOfficialSchedules,
            dt,
            extra
          );
          if (!check.allowed) {
            onNotify('error', check.message);
            return false;
          }
        }
      }

      try {
        const canonicalSelf = staffByCanonicalUid.get(firebaseUser.uid);
        await createShiftRegistrationsBatch({
          staffUid: firebaseUser.uid,
          staffName: canonicalSelf?.name || currentUser.displayName || 'Nhân viên',
          department: canonicalSelf?.department || departmentLabel || 'Nhân viên',
          shiftType: payload.shiftType,
          dates: payload.dates,
          note: payload.note,
        });

        const meta = getShiftMeta(payload.shiftType);
        onScheduleActivity?.(
          'create',
          payload.dates.join(','),
          `Đăng ký ${meta.label} (${payload.dates.map(formatViDate).join(', ')})`
        );
        onNotify(
          'success',
          `Đã gửi đăng ký ${meta.shortLabel} cho ${payload.dates.length} ngày.`
        );
        return true;
      } catch (err) {
        onNotify(
          'error',
          formatScheduleFirestoreError(err, 'Không thể gửi đăng ký lịch làm việc')
        );
        return false;
      }
    },
    [
      firebaseUser,
      canCreateSchedule,
      hasEmailMismatch,
      firestoreAccessIssue,
      syncedRegistrations,
      syncedOfficialSchedules,
      staffByCanonicalUid,
      currentUser.displayName,
      currentUser.email,
      departmentLabel,
      onScheduleActivity,
      onNotify,
    ]
  );

  const handleApproveOne = useCallback(
    async (reg: ShiftRegistration) => {
      if (!canManage || reg.status !== 'pending') return;
      if (
        !canApproveWeekendOverQuotaDo(
          scheduleLevel,
          reg,
          syncedRegistrations,
          syncedOfficialSchedules
        )
      ) {
        onNotify(
          'error',
          'Trường hợp nghỉ DO cuối tuần vượt định mức 1 người/tuần chỉ Quản trị (Admin) mới được phê duyệt.'
        );
        return;
      }
      const canonicalUid = aliasUidToCanonicalUid.get(reg.staffUid) || reg.staffUid;
      const canonicalStaff = staffByCanonicalUid.get(canonicalUid);
      const normalizedReg: ShiftRegistration = {
        ...reg,
        staffUid: canonicalUid,
        staffName: canonicalStaff?.name || reg.staffName,
        department: canonicalStaff?.department || reg.department,
      };
      const alreadyScheduled = syncedOfficialSchedules.some(
        (s) =>
          s.sourceRegId === reg.id ||
          (s.staffUid === canonicalUid &&
            s.date === reg.date &&
            s.shiftType === reg.shiftType)
      );
      try {
        if (alreadyScheduled) {
          await markShiftRegistrationsApprovedOnly([reg.id]);
          onNotify(
            'info',
            `Đã xác nhận duyệt đơn (ca ${getShiftMeta(reg.shiftType).shortLabel} của ${normalizedReg.staffName} ngày ${formatViDate(reg.date)} đã có trên lịch tuần).`
          );
        } else {
          await approveRegistrationsAndPublish([normalizedReg], actorUid ? [actorUid] : []);
          onScheduleActivity?.(
            'approve',
            reg.id,
            `Duyệt đăng ký ${getShiftMeta(reg.shiftType).shortLabel} của ${normalizedReg.staffName} (${formatViDate(
              reg.date
            )})`
          );
          onNotify('success', `Đã duyệt & phát hành ca của ${normalizedReg.staffName}.`);
        }
      } catch (err) {
        onNotify('error', formatScheduleFirestoreError(err, 'Không thể duyệt đăng ký ca'));
      }
    },
    [
      canManage,
      scheduleLevel,
      syncedRegistrations,
      syncedOfficialSchedules,
      aliasUidToCanonicalUid,
      staffByCanonicalUid,
      actorUid,
      onScheduleActivity,
      onNotify,
    ]
  );

  const handleApproveAll = useCallback(
    async (regs: ShiftRegistration[]) => {
      const pendingRegs = regs.filter((r) => r.status === 'pending');
      if (!canManage || pendingRegs.length === 0) return;
      const eligible = pendingRegs.filter((r) =>
        canApproveWeekendOverQuotaDo(
          scheduleLevel,
          r,
          syncedRegistrations,
          syncedOfficialSchedules
        )
      );
      if (eligible.length === 0) {
        onNotify(
          'info',
          'Không có đăng ký hợp lệ để duyệt (các ca DO cuối tuần vượt định mức cần Quản trị duyệt).'
        );
        return;
      }

      const seenSlots = new Set<string>();
      const toPublish: ShiftRegistration[] = [];
      const approvedOnlyIds: string[] = [];

      for (const r of eligible) {
        const canonicalUid = aliasUidToCanonicalUid.get(r.staffUid) || r.staffUid;
        const canonicalStaff = staffByCanonicalUid.get(canonicalUid);
        const slotKey = `${canonicalUid}__${r.date}__${r.shiftType}`;
        const exists =
          syncedOfficialSchedules.some(
            (s) =>
              s.sourceRegId === r.id ||
              (s.staffUid === canonicalUid &&
                s.date === r.date &&
                s.shiftType === r.shiftType)
          ) || seenSlots.has(slotKey);

        if (exists) {
          approvedOnlyIds.push(r.id);
        } else {
          seenSlots.add(slotKey);
          toPublish.push({
            ...r,
            staffUid: canonicalUid,
            staffName: canonicalStaff?.name || r.staffName,
            department: canonicalStaff?.department || r.department,
          });
        }
      }

      try {
        if (toPublish.length > 0) {
          await approveRegistrationsAndPublish(toPublish, actorUid ? [actorUid] : []);
        }
        if (approvedOnlyIds.length > 0) {
          await markShiftRegistrationsApprovedOnly(approvedOnlyIds);
        }
        const skipped = pendingRegs.length - eligible.length;
        onScheduleActivity?.(
          'approve',
          `bulk-${eligible.length}`,
          `Duyệt hàng loạt ${eligible.length} đăng ký ca làm`
        );
        onNotify(
          'success',
          skipped > 0
            ? `Đã duyệt ${eligible.length} đăng ký (giữ lại ${skipped} ca DO cuối tuần chờ Quản trị).`
            : `Đã duyệt tất cả ${eligible.length} đăng ký và cập nhật vào lịch tuần.`
        );
      } catch (err) {
        onNotify(
          'error',
          formatScheduleFirestoreError(err, 'Không thể duyệt hàng loạt đăng ký')
        );
      }
    },
    [
      canManage,
      scheduleLevel,
      syncedRegistrations,
      syncedOfficialSchedules,
      aliasUidToCanonicalUid,
      staffByCanonicalUid,
      actorUid,
      onScheduleActivity,
      onNotify,
    ]
  );

  const handleRejectOne = useCallback(
    async (reg: ShiftRegistration) => {
      if (!canManage) return;
      try {
        await rejectShiftRegistration(reg.id);
        onScheduleActivity?.(
          'update',
          reg.id,
          `Từ chối đăng ký của ${reg.staffName} (${formatViDate(reg.date)})`
        );
        onNotify('info', `Đã từ chối đăng ký ngày ${formatViDate(reg.date)} của ${reg.staffName}.`);
      } catch (err) {
        onNotify('error', formatScheduleFirestoreError(err, 'Không thể từ chối đăng ký'));
      }
    },
    [canManage, onScheduleActivity, onNotify]
  );

  const handleDeleteRegistration = useCallback(
    async (reg: ShiftRegistration) => {
      try {
        await deleteShiftRegistration(reg.id);
        onScheduleActivity?.(
          'delete',
          reg.id,
          `Xóa đăng ký ca của ${reg.staffName} (${formatViDate(reg.date)})`
        );
        onNotify('info', `Đã xóa đăng ký ngày ${formatViDate(reg.date)}.`);
      } catch (err) {
        onNotify('error', formatScheduleFirestoreError(err, 'Không thể xóa đăng ký ca'));
      }
    },
    [onScheduleActivity, onNotify]
  );

  const handleOpenCreateModal = useCallback(
    (staffUid = '', date = '') => {
      if (!canEdit) return;
      setEditingSchedule(null);
      const resolvedParam = staffUid ? aliasUidToCanonicalUid.get(staffUid) || staffUid : '';
      const resolvedActor = actorUid ? aliasUidToCanonicalUid.get(actorUid) || actorUid : '';
      const targetUid =
        (resolvedParam && staffByCanonicalUid.has(resolvedParam) ? resolvedParam : '') ||
        (resolvedActor && staffByCanonicalUid.has(resolvedActor) ? resolvedActor : '') ||
        staffDirectory[0]?.uid ||
        '';
      setPresetStaffUid(targetUid);
      setPresetDate(date || formatYmd(new Date()));
      setEditModalOpen(true);
    },
    [canEdit, actorUid, aliasUidToCanonicalUid, staffByCanonicalUid, staffDirectory]
  );

  const handleOpenEditModal = useCallback(
    (schedule: OfficialWorkSchedule) => {
      if (!canEdit) return;
      setEditingSchedule(schedule);
      setEditModalOpen(true);
    },
    [canEdit]
  );

  const handleSaveOfficialModal = useCallback(
    async (payload: {
      scheduleId?: string;
      staffUid: string;
      staffName: string;
      department: string;
      date: string;
      shiftType: ScheduleShiftCode;
      startTime: string;
      endTime: string;
      isTrucDam: boolean;
      note: string;
    }) => {
      if (!canEdit) return;
      const canonicalUid = aliasUidToCanonicalUid.get(payload.staffUid) || payload.staffUid;
      const canonicalStaff = staffByCanonicalUid.get(canonicalUid);
      const normalizedPayload = {
        ...payload,
        staffUid: canonicalUid,
        staffName: canonicalStaff?.name || payload.staffName,
        department: canonicalStaff?.department || payload.department,
      };
      try {
        if (normalizedPayload.scheduleId) {
          await updateOfficialWorkSchedule(normalizedPayload.scheduleId, {
            ...normalizedPayload,
            memberUids: actorUid ? [actorUid] : [],
          });
          onScheduleActivity?.(
            'update',
            normalizedPayload.scheduleId,
            `Cập nhật ca ${getShiftMeta(normalizedPayload.shiftType).shortLabel} cho ${normalizedPayload.staffName} (${formatViDate(
              normalizedPayload.date
            )})`
          );
          onNotify('success', `Đã cập nhật lịch cho ${normalizedPayload.staffName}.`);
        } else {
          await createOfficialWorkSchedule({
            ...normalizedPayload,
            memberUids: actorUid ? [actorUid] : [],
          });
          onScheduleActivity?.(
            'create',
            `${normalizedPayload.staffUid}_${normalizedPayload.date}`,
            `Phân công ca ${getShiftMeta(normalizedPayload.shiftType).shortLabel} cho ${normalizedPayload.staffName} (${formatViDate(
              normalizedPayload.date
            )})`
          );
          onNotify('success', `Đã phân công ca cho ${normalizedPayload.staffName}.`);
        }
      } catch (err) {
        throw new Error(
          formatScheduleFirestoreError(err, 'Không thể lưu phân công ca')
        );
      }
    },
    [canEdit, actorUid, aliasUidToCanonicalUid, staffByCanonicalUid, onScheduleActivity, onNotify]
  );

  const handleQuickCreateShift = useCallback(
    async (params: {
      staff: ScheduleStaffMember;
      date: string;
      shiftType: ScheduleShiftCode;
      isTrucDam: boolean;
    }) => {
      if (!canEdit) return;
      const canonicalUid = aliasUidToCanonicalUid.get(params.staff.uid) || params.staff.uid;
      const canonicalStaff = staffByCanonicalUid.get(canonicalUid) || params.staff;
      const meta = getShiftMeta(params.shiftType);
      const opKey = `${canonicalUid}__${params.date}__${params.shiftType}`;

      if (inFlightQuickShiftsRef.current.has(opKey)) return;
      const duplicateExists = syncedOfficialSchedules.some(
        (s) =>
          s.staffUid === canonicalUid &&
          s.date === params.date &&
          s.shiftType === params.shiftType
      );
      if (duplicateExists) {
        onNotify(
          'info',
          `${canonicalStaff.name} đã có ca "${meta.shortLabel}" trong ngày ${formatViDate(params.date)}.`
        );
        return;
      }

      inFlightQuickShiftsRef.current.add(opKey);
      try {
        await createOfficialWorkSchedule({
          staffUid: canonicalUid,
          staffName: canonicalStaff.name,
          department: canonicalStaff.department || 'Nhân viên',
          date: params.date,
          shiftType: params.shiftType,
          startTime: meta.startTime,
          endTime: meta.endTime,
          isTrucDam: meta.isOffDay ? false : params.isTrucDam,
          note: '',
          memberUids: actorUid ? [actorUid] : [],
        });
        onScheduleActivity?.(
          'create',
          `${canonicalUid}_${params.date}`,
          `Gán nhanh ca ${meta.shortLabel} cho ${canonicalStaff.name} (${formatViDate(params.date)})`
        );
        onNotify(
          'success',
          `Đã gán nhanh ${meta.shortLabel}${
            params.isTrucDam && !meta.isOffDay ? ' (TĐ)' : ''
          } cho ${canonicalStaff.name}.`
        );
      } catch (err) {
        onNotify('error', formatScheduleFirestoreError(err, 'Không thể gán nhanh ca làm'));
      } finally {
        inFlightQuickShiftsRef.current.delete(opKey);
      }
    },
    [
      canEdit,
      aliasUidToCanonicalUid,
      staffByCanonicalUid,
      syncedOfficialSchedules,
      actorUid,
      onScheduleActivity,
      onNotify,
    ]
  );

  const handleDeleteOfficialShift = useCallback(
    async (schedule: OfficialWorkSchedule) => {
      if (!canManage) return;
      try {
        await deleteOfficialWorkSchedule(schedule.id);
        onScheduleActivity?.(
          'delete',
          schedule.id,
          `Xóa ca ${getShiftMeta(schedule.shiftType).shortLabel} của ${schedule.staffName} (${formatViDate(
            schedule.date
          )})`
        );
        onNotify(
          'info',
          `Đã xóa ca ${getShiftMeta(schedule.shiftType).shortLabel} ngày ${formatViDate(
            schedule.date
          )}.`
        );
      } catch (err) {
        onNotify('error', formatScheduleFirestoreError(err, 'Không thể xóa ca làm'));
      }
    },
    [canManage, onScheduleActivity, onNotify]
  );

  const handleSaveMatrixConfig = useCallback(
    async (params: {
      sortMode: ScheduleMatrixSortMode;
      customOrder: string[];
      hiddenUids: string[];
    }) => {
      if (!canEdit) return;
      try {
        localStorage.setItem('tpcn_schedule_matrix_config_cache', JSON.stringify(params));
      } catch {
        // Ignore storage errors
      }
      try {
        await saveScheduleMatrixConfig({
          ...params,
          memberUids: actorUid ? [actorUid] : [],
          updatedByName: currentUser.displayName || 'Quản lý',
        });
        onScheduleActivity?.(
          'update',
          'weekly_matrix',
          `Đồng bộ cấu hình hiển thị/sắp xếp bảng lịch tuần`
        );
        onNotify('success', 'Đã lưu và đồng bộ cấu hình nhân sự lên hệ thống.');
      } catch (err) {
        onNotify(
          'error',
          formatScheduleFirestoreError(err, 'Không thể lưu cấu hình bảng lịch tuần')
        );
      }
    },
    [canEdit, actorUid, currentUser.displayName, onScheduleActivity, onNotify]
  );

  const handleExportExcel = useCallback(
    async (rows: MatrixExportRow[]) => {
      if (!allowExcelExport) return;
      try {
        const res = await exportWeeklyMatrixToExcel({
          rows,
          weekDays,
          orientation: excelOrientation,
        });
        onExportLogged?.(res.fileName, res.rowCount);
        onScheduleActivity?.('export', res.fileName, `Xuất Excel lịch tuần (${res.rowCount} dòng)`);
        onNotify('success', `Đã xuất file Excel "${res.fileName}".`);
      } catch (err) {
        onNotify(
          'error',
          err instanceof Error ? err.message : 'Không thể xuất file Excel lịch tuần.'
        );
      }
    },
    [allowExcelExport, weekDays, excelOrientation, onExportLogged, onScheduleActivity, onNotify]
  );

  const canonicalSelfUid = useMemo(() => {
    if (!firebaseUser?.uid) return '';
    return aliasUidToCanonicalUid.get(firebaseUser.uid) || firebaseUser.uid;
  }, [firebaseUser?.uid, aliasUidToCanonicalUid]);

  const pendingCount = useMemo(() => {
    if (canManage) {
      return syncedRegistrations.filter((r) => r.status === 'pending').length;
    }
    return syncedRegistrations.filter(
      (r) => r.status === 'pending' && r.staffUid === canonicalSelfUid
    ).length;
  }, [canManage, syncedRegistrations, canonicalSelfUid]);

  if (!firebaseUser) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 text-center max-w-xl mx-auto space-y-4">
        <div className="h-12 w-12 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center mx-auto">
          <CalendarCheck2 className="h-6 w-6" />
        </div>
        <div className="space-y-1.5">
          <h2 className="text-lg font-bold text-slate-900">
            Kết nối Google Auth để đồng bộ Lịch làm việc realtime
          </h2>
          <p className="text-sm text-slate-600 leading-relaxed">
            Phân hệ Lịch làm việc sử dụng Firebase Firestore &amp; Google Auth để đồng bộ đăng ký ca,
            định mức ngày nghỉ DO và bảng phân công tuần theo thời gian thực.
          </p>
        </div>
        <button
          type="button"
          disabled={signingInGoogle}
          onClick={() => void handleConnectGoogleAuth()}
          className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-50"
        >
          <LogIn className="h-4 w-4" />
          <span>{signingInGoogle ? 'Đang kết nối...' : 'Đăng nhập Google để mở Lịch làm việc'}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-5 font-[Roboto,sans-serif]">
      {/* Top Action Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">
              Đồng bộ trực tuyến Firestore · <strong className="text-slate-700">{currentUser.displayName}</strong>
            </span>
          </div>

          {/* Segmented Sub-Tab Switch */}
          <div className="inline-flex p-1 rounded-xl bg-slate-100 border border-slate-200 gap-1">
            <button
              type="button"
              onClick={() => {
                latestMatrixRowsRef.current = null;
                setSubTab('register');
              }}
              className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 transition-all ${
                subTab === 'register'
                  ? 'bg-white text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <CalendarPlus className="h-4 w-4" />
              <span>Đăng ký lịch làm việc</span>
              {pendingCount > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-800 text-[11px] font-bold tabular-nums">
                  {pendingCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setSubTab('matrix')}
              className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 transition-all ${
                subTab === 'matrix'
                  ? 'bg-white text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <CalendarCheck2 className="h-4 w-4" />
              <span>Tổng hợp &amp; Lịch tuần chính thức</span>
            </button>
          </div>
        </div>

        {/* Global Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {(isScheduleAdmin || wheelSettings?.enabled === true) && (
            <button
              type="button"
              onClick={() => setWheelModalOpen(true)}
              className={`min-h-[38px] px-3 py-1.5 rounded-lg border text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
                wheelSettings?.enabled
                  ? 'border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100'
                  : 'border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
              title={
                wheelSettings?.enabled
                  ? 'Mở Vòng quay xếp lịch làm việc'
                  : 'Vòng quay đang tắt ẩn (chỉ Quản trị nhìn thấy)'
              }
            >
              <ShiftWheelIcon className="h-4 w-4 shrink-0" />
              <span>Vòng quay xếp lịch</span>
              {isScheduleAdmin && !wheelSettings?.enabled && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 text-[10px] font-bold">
                  <EyeOff className="h-3 w-3" />
                  <span>Đang ẩn</span>
                </span>
              )}
            </button>
          )}

          {canExport && (
            <div ref={exportMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setExportMenuOpen((v) => !v)}
                className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                aria-expanded={exportMenuOpen}
                aria-haspopup="menu"
              >
                <Download className="h-4 w-4 text-blue-600" />
                <span>Xuất lịch</span>
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              </button>

              {exportMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 mt-1.5 w-60 bg-white border border-slate-200 rounded-xl shadow-lg py-1.5 z-30"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportMenuOpen(false);
                      setModalExportRows(getCurrentExportRows());
                      setExportModalOpen(true);
                    }}
                    className="w-full px-3.5 py-2 text-left text-xs sm:text-sm text-slate-700 hover:bg-slate-50 inline-flex items-center gap-2"
                  >
                    <ImageDown className="h-4 w-4 text-blue-600 shrink-0" />
                    <span>Xuất ảnh lịch làm việc</span>
                  </button>

                  {allowExcelExport && (
                    <>
                      <div className="my-1 border-t border-slate-100 px-3.5 py-1.5 space-y-1.5">
                        <span className="block text-[11px] font-semibold text-slate-500">
                          Hướng trang Excel
                        </span>
                        <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-slate-100 border border-slate-200">
                          <button
                            type="button"
                            onClick={() => setExcelOrientation('landscape')}
                            className={`py-1 rounded-md text-xs font-medium inline-flex items-center justify-center gap-1 ${
                              excelOrientation === 'landscape'
                                ? 'bg-white text-slate-900 shadow-2xs font-semibold'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            <Monitor className="h-3.5 w-3.5" />
                            <span>Ngang</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setExcelOrientation('portrait')}
                            className={`py-1 rounded-md text-xs font-medium inline-flex items-center justify-center gap-1 ${
                              excelOrientation === 'portrait'
                                ? 'bg-white text-slate-900 shadow-2xs font-semibold'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            <Smartphone className="h-3.5 w-3.5" />
                            <span>Dọc</span>
                          </button>
                        </div>
                      </div>

                      <button
                        type="button"
                        role="menuitem"
                        disabled={defaultMatrixRows.length === 0}
                        onClick={() => {
                          setExportMenuOpen(false);
                          void handleExportExcel(getCurrentExportRows());
                        }}
                        className="w-full px-3.5 py-2 text-left text-xs sm:text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-2"
                      >
                        <FileSpreadsheet className="h-4 w-4 text-emerald-600 shrink-0" />
                        <span>Xuất lịch tuần Excel</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {canEdit && (
            <button
              type="button"
              onClick={() => handleOpenCreateModal()}
              className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-blue-600 text-white text-xs sm:text-sm font-medium hover:bg-blue-700 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Plus className="h-4 w-4" />
              <span>Phân công ca</span>
            </button>
          )}
        </div>
      </div>

      {/* Email Mismatch or Firestore Sync Warning Banners */}
      {hasEmailMismatch && (
        <div
          role="alert"
          className="bg-amber-50 border border-amber-300 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 text-xs sm:text-sm text-amber-900">
            <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">
                Tài khoản Google đang kết nối ({firebaseUser.email}) khác với tài khoản đăng nhập ứng dụng ({currentUser.email}).
              </p>
              <p className="text-xs text-amber-800 mt-0.5">
                Hệ thống phân quyền Lịch làm việc kiểm tra theo Gmail kết nối Google Auth. Vui lòng kết nối lại đúng Gmail được cấp quyền.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={signingInGoogle}
            onClick={() => void handleConnectGoogleAuth()}
            className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-amber-600 text-white text-xs font-medium hover:bg-amber-700 disabled:opacity-50 inline-flex items-center gap-1.5 shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${signingInGoogle ? 'animate-spin' : ''}`} />
            <span>Kết nối lại bằng {currentUser.email}</span>
          </button>
        </div>
      )}

      {!hasEmailMismatch && firestoreAccessIssue && (
        <div
          role="alert"
          className="bg-amber-50 border border-amber-300 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs sm:text-sm text-amber-900"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Chưa đồng bộ đủ quyền Lịch làm việc trên Firestore</p>
              <p className="text-xs text-amber-800 mt-0.5">{firestoreAccessIssue}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onSyncFirestoreAccess && (
              <button
                type="button"
                disabled={syncingFirestoreAccess}
                onClick={() => void onSyncFirestoreAccess()}
                className="min-h-[36px] px-3 py-1.5 rounded-lg bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${syncingFirestoreAccess ? 'animate-spin' : ''}`}
                />
                <span>Đồng bộ phân quyền ngay</span>
              </button>
            )}
            <button
              type="button"
              disabled={checkingFirestoreAccess}
              onClick={() => void handleRecheckFirestoreAccess()}
              className="min-h-[36px] px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 text-xs font-semibold hover:bg-amber-100 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${checkingFirestoreAccess ? 'animate-spin' : ''}`}
              />
              <span>Kiểm tra lại quyền</span>
            </button>
          </div>
        </div>
      )}

      {/* Active Sub-Tab Body */}
      {subTab === 'register' ? (
        <RegistrationTab
          currentUid={canonicalSelfUid || firebaseUser.uid}
          currentName={
            staffByCanonicalUid.get(canonicalSelfUid || firebaseUser.uid)?.name ||
            currentUser.displayName ||
            'Nhân viên'
          }
          currentDepartment={
            staffByCanonicalUid.get(canonicalSelfUid || firebaseUser.uid)?.department ||
            departmentLabel ||
            'Nhân viên'
          }
          scheduleLevel={scheduleLevel}
          canCreate={canCreateSchedule}
          firestoreAccessIssue={
            hasEmailMismatch
              ? `Tài khoản Google (${firebaseUser.email}) khác với tài khoản ứng dụng (${currentUser.email}).`
              : firestoreAccessIssue
          }
          registrations={syncedRegistrations}
          officialSchedules={syncedOfficialSchedules}
          loading={regsLoading}
          onSubmitRegistration={handleSubmitRegistration}
          onApproveOne={handleApproveOne}
          onApproveAll={handleApproveAll}
          onRejectOne={handleRejectOne}
          onDeleteOne={handleDeleteRegistration}
          onNotify={onNotify}
        />
      ) : (
        <WeeklyMatrixTab
          weekDays={weekDays}
          staffDirectory={staffDirectory}
          schedules={syncedOfficialSchedules}
          matrixConfig={syncedMatrixConfig}
          scheduleLevel={scheduleLevel}
          loading={
            schedulesLoading ||
            (teamMembers.length === 0 && directoryLoading && directoryOptions.length === 0)
          }
          onShiftWeek={(deltaDays) => {
            setWeekAnchor((prev) => {
              const next = new Date(prev);
              next.setDate(next.getDate() + deltaDays);
              return getMondayOfWeek(next);
            });
          }}
          onGoCurrentWeek={() => setWeekAnchor(getMondayOfWeek(new Date()))}
          onOpenCreateModal={(uid, date) => handleOpenCreateModal(uid, date)}
          onOpenEditModal={handleOpenEditModal}
          onQuickCreateShift={handleQuickCreateShift}
          onQuickDeleteShift={handleDeleteOfficialShift}
          onSaveMatrixConfig={handleSaveMatrixConfig}
          onVisibleRowsChange={(rows) => {
            latestMatrixRowsRef.current = rows;
          }}
          onNotify={onNotify}
        />
      )}

      {/* Create / Edit Official Shift Modal */}
      <ScheduleEditModal
        open={editModalOpen}
        editingSchedule={editingSchedule}
        presetStaffUid={presetStaffUid}
        presetDate={presetDate}
        staffList={staffDirectory}
        existingSchedules={syncedOfficialSchedules}
        canDelete={canManage}
        onClose={() => {
          setEditModalOpen(false);
          setEditingSchedule(null);
        }}
        onSave={handleSaveOfficialModal}
        onDelete={handleDeleteOfficialShift}
        onNotify={onNotify}
      />

      {/* Export PNG Modal (Desktop / Mobile layouts + Share) */}
      <ScheduleExportModal
        open={exportModalOpen}
        onClose={() => {
          setExportModalOpen(false);
          setModalExportRows(null);
        }}
        rows={modalExportRows || defaultMatrixRows}
        weekDays={weekDays}
        onNotify={onNotify}
        onExportLogged={(fileName, count) => {
          onExportLogged?.(fileName, count);
          onScheduleActivity?.('export', fileName, `Xuất ảnh PNG lịch tuần (${count} nhân sự)`);
        }}
      />

      {/* Shift Spin Wheel Modal */}
      <ShiftWheelModal
        open={wheelModalOpen}
        onClose={() => setWheelModalOpen(false)}
        isAdmin={isScheduleAdmin}
        canManage={canManage}
        canSpin={canCreateSchedule}
        currentFirebaseUid={firebaseUser.uid}
        canonicalSelfUid={canonicalSelfUid || firebaseUser.uid}
        currentStaffName={
          staffByCanonicalUid.get(canonicalSelfUid || firebaseUser.uid)?.name ||
          currentUser.displayName ||
          'Nhân viên'
        }
        currentDepartment={
          staffByCanonicalUid.get(canonicalSelfUid || firebaseUser.uid)?.department ||
          departmentLabel ||
          'Nhân viên'
        }
        weekDays={weekDays}
        wheelSettings={wheelSettings}
        wheelPools={wheelPools}
        wheelSpins={syncedWheelSpins}
        firestoreAccessIssue={
          hasEmailMismatch
            ? `Tài khoản Google (${firebaseUser.email}) khác với tài khoản ứng dụng (${currentUser.email}).`
            : firestoreAccessIssue
        }
        firestoreAccessChecking={
          !hasEmailMismatch && Boolean(firebaseUser?.email) && !firestoreAccessChecked
        }
        onRecheckFirestoreAccess={handleRecheckFirestoreAccess}
        recheckingFirestoreAccess={checkingFirestoreAccess}
        onSyncFirestoreAccess={onSyncFirestoreAccess}
        syncingFirestoreAccess={syncingFirestoreAccess}
        onReconnectGoogle={hasEmailMismatch ? handleConnectGoogleAuth : undefined}
        onNotify={onNotify}
        onScheduleActivity={onScheduleActivity}
      />
    </div>
  );
}
