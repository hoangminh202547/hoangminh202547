import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User as FirebaseUser } from 'firebase/auth';
import { doc, getDocFromServer, onSnapshot } from 'firebase/firestore';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Edit3,
  Gift,
  Lock,
  LogIn,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Trophy,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../ConfirmDialog';
import { exportLuckyWheelResultsToExcel } from '../../lib/excel';
import { db, signInWithGmail } from '../../lib/firebase';
import {
  LUCKY_WHEEL_COLORS,
  createLuckyWheelTopic,
  deleteLuckyWheelResult,
  deleteLuckyWheelTopic,
  formatLuckyWheelFirestoreError,
  generateLuckyWheelPrizeId,
  resetLuckyWheelTopicStock,
  spinLuckyWheelTransaction,
  subscribeLuckyWheelResults,
  subscribeLuckyWheelTopics,
  updateLuckyWheelTopic,
  type SpinLuckyWheelOutcome,
} from '../../lib/luckyWheelFirestore';
import {
  SUPER_ADMIN_EMAIL,
  emailToKey,
  normalizeEmail,
} from '../../lib/permissions';
import type {
  AuthenticatedUser,
  LuckyWheelPrize,
  LuckyWheelResult,
  LuckyWheelTopic,
} from '../../types';

interface LuckyWheelTabProps {
  currentUser: AuthenticatedUser;
  firebaseUser: FirebaseUser | null;
  departmentLabel: string;
  canManageTopics: boolean;
  canDeleteResults: boolean;
  canExportExcel: boolean;
  onSyncFirestoreAccess?: () => Promise<void> | void;
  syncingFirestoreAccess?: boolean;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onActivity?: (
    action: 'create' | 'update' | 'delete' | 'export',
    targetId: string,
    summary: string
  ) => void;
}

interface PrizeDraft {
  id: string;
  name: string;
  total: number;
  remaining: number;
  color: string;
}

function formatSpinDateTime(iso: string | null): string {
  if (!iso) return 'Đang đồng bộ...';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${min}:${ss} · ${dd}/${mm}/${yyyy}`;
}

function polarToCartesian(cx: number, cy: number, r: number, angleDegFromTop: number) {
  const rad = ((angleDegFromTop - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function buildSlicePath(
  cx: number,
  cy: number,
  r: number,
  startDeg: number,
  endDeg: number
): string {
  const start = polarToCartesian(cx, cy, r, startDeg);
  const end = polarToCartesian(cx, cy, r, endDeg);
  const largeArcFlag = endDeg - startDeg > 180 ? 1 : 0;
  return [
    `M ${cx} ${cy}`,
    `L ${start.x.toFixed(3)} ${start.y.toFixed(3)}`,
    `A ${r} ${r} 0 ${largeArcFlag} 1 ${end.x.toFixed(3)} ${end.y.toFixed(3)}`,
    'Z',
  ].join(' ');
}

function truncateSliceLabel(name: string, sliceCount: number): string {
  const maxLen = sliceCount <= 6 ? 20 : sliceCount <= 10 ? 16 : 12;
  const clean = name.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function createDefaultPrizeDrafts(): PrizeDraft[] {
  return [
    {
      id: generateLuckyWheelPrizeId(0),
      name: 'Quà đặc biệt',
      total: 1,
      remaining: 1,
      color: LUCKY_WHEEL_COLORS[0],
    },
    {
      id: generateLuckyWheelPrizeId(1),
      name: 'Quà may mắn',
      total: 5,
      remaining: 5,
      color: LUCKY_WHEEL_COLORS[1],
    },
    {
      id: generateLuckyWheelPrizeId(2),
      name: 'Voucher nước uống',
      total: 10,
      remaining: 10,
      color: LUCKY_WHEEL_COLORS[2],
    },
    {
      id: generateLuckyWheelPrizeId(3),
      name: 'Chúc may mắn lần sau',
      total: 15,
      remaining: 15,
      color: LUCKY_WHEEL_COLORS[3],
    },
  ];
}

export function LuckyWheelTab({
  currentUser,
  firebaseUser,
  departmentLabel,
  canManageTopics,
  canDeleteResults,
  canExportExcel,
  onSyncFirestoreAccess,
  syncingFirestoreAccess = false,
  onNotify,
  onActivity,
}: LuckyWheelTabProps) {
  const [signingInGoogle, setSigningInGoogle] = useState(false);
  const [checkingAccess, setCheckingAccess] = useState(false);
  const [firestoreAccessIssue, setFirestoreAccessIssue] = useState<string | null>(null);
  const [firestoreAccessEpoch, setFirestoreAccessEpoch] = useState(0);

  const [topics, setTopics] = useState<LuckyWheelTopic[]>([]);
  const [topicsLoading, setTopicsLoading] = useState(true);
  const [results, setResults] = useState<LuckyWheelResult[]>([]);
  const [resultsLoading, setResultsLoading] = useState(true);

  const [selectedTopicId, setSelectedTopicId] = useState<string>('');

  // Wheel animation & spin state
  const [wheelRotation, setWheelRotation] = useState(0);
  const [spinTransitionMs, setSpinTransitionMs] = useState(0);
  const [submittingSpin, setSubmittingSpin] = useState(false);
  const [isSpinning, setIsSpinning] = useState(false);
  const [revealedOutcome, setRevealedOutcome] =
    useState<SpinLuckyWheelOutcome | null>(null);
  const spinTimerRef = useRef<number | null>(null);

  // Topic editor modal state
  const [topicModalOpen, setTopicModalOpen] = useState(false);
  const [editingTopic, setEditingTopic] = useState<LuckyWheelTopic | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftIsActive, setDraftIsActive] = useState(true);
  const [draftAllowMulti, setDraftAllowMulti] = useState(false);
  const [draftPrizes, setDraftPrizes] = useState<PrizeDraft[]>(createDefaultPrizeDrafts);
  const [savingTopic, setSavingTopic] = useState(false);

  // Confirmation dialogs
  const [deleteTopicConfirm, setDeleteTopicConfirm] = useState<LuckyWheelTopic | null>(
    null
  );
  const [resetStockConfirm, setResetStockConfirm] = useState<LuckyWheelTopic | null>(
    null
  );
  const [deleteResultTarget, setDeleteResultTarget] = useState<LuckyWheelResult | null>(
    null
  );
  const [restoreStockOnDelete, setRestoreStockOnDelete] = useState(true);
  const [deletingResult, setDeletingResult] = useState(false);

  // Results filters & export
  const [resultTopicFilter, setResultTopicFilter] = useState<string>('selected');
  const [resultSearch, setResultSearch] = useState('');
  const [onlyMyResults, setOnlyMyResults] = useState(false);
  const [exportingExcel, setExportingExcel] = useState(false);

  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const firestoreAccessSigRef = useRef<string | null>(null);
  const firestoreAccessIssueRef = useRef<string | null>(null);
  firestoreAccessIssueRef.current = firestoreAccessIssue;

  const appEmail = normalizeEmail(currentUser.email || '');
  const googleEmail = normalizeEmail(firebaseUser?.email || '');
  const hasEmailMismatch = Boolean(
    firebaseUser && appEmail && googleEmail && appEmail !== googleEmail
  );

  // Cleanup spin animation timer on unmount
  useEffect(() => {
    return () => {
      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
    };
  }, []);

  // Monitor user's authorized_emails doc on Firestore
  useEffect(() => {
    firestoreAccessSigRef.current = null;
    if (!firebaseUser?.email) {
      setFirestoreAccessIssue(null);
      return;
    }
    const cleanGoogleEmail = normalizeEmail(firebaseUser.email);
    if (!cleanGoogleEmail || cleanGoogleEmail === SUPER_ADMIN_EMAIL) {
      setFirestoreAccessIssue(null);
      return;
    }

    const accessRef = doc(db, 'authorized_emails', emailToKey(cleanGoogleEmail));
    const unsub = onSnapshot(
      accessRef,
      (snap) => {
        const data = snap.exists() ? (snap.data() as Record<string, unknown>) : null;
        const sig = data
          ? `1:${Boolean(data.active)}:${String(data.role || '')}:${String(data.appRole || '')}`
          : '0';

        if (!data) {
          setFirestoreAccessIssue(
            `Tài khoản Google (${cleanGoogleEmail}) chưa được đồng bộ quyền trên Firestore. Vui lòng nhờ Quản lý mở ứng dụng (có kết nối Google) hoặc lưu lại phân quyền của bạn.`
          );
        } else if (data.active !== true) {
          setFirestoreAccessIssue(
            'Tài khoản của bạn đang bị tạm khóa quyền trên Firestore.'
          );
        } else if (data.role === 'viewer') {
          setFirestoreAccessIssue(
            'Tài khoản ở chế độ chỉ xem không thể tham gia quay thưởng.'
          );
        } else {
          setFirestoreAccessIssue(null);
        }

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
            formatLuckyWheelFirestoreError(
              err,
              'Không thể kiểm tra quyền Firestore cho Vòng quay may mắn'
            )
          );
        }
      }
    );

    return () => unsub();
  }, [firebaseUser]);

  // Realtime subscriptions for topics & spin results
  useEffect(() => {
    if (!firebaseUser) {
      setTopics([]);
      setResults([]);
      setTopicsLoading(false);
      setResultsLoading(false);
      return;
    }

    setTopicsLoading(true);
    setResultsLoading(true);

    const unsubTopics = subscribeLuckyWheelTopics(
      (rows) => {
        setTopics(rows);
        setTopicsLoading(false);
      },
      (err) => {
        setTopicsLoading(false);
        if (!firestoreAccessIssueRef.current) {
          onNotifyRef.current(
            'error',
            formatLuckyWheelFirestoreError(err, 'Không thể tải danh sách chủ đề vòng quay')
          );
        }
      }
    );

    const unsubResults = subscribeLuckyWheelResults(
      (rows) => {
        setResults(rows);
        setResultsLoading(false);
      },
      (err) => {
        setResultsLoading(false);
        if (!firestoreAccessIssueRef.current) {
          onNotifyRef.current(
            'error',
            formatLuckyWheelFirestoreError(err, 'Không thể tải kết quả quay')
          );
        }
      }
    );

    return () => {
      unsubTopics();
      unsubResults();
    };
  }, [firebaseUser, firestoreAccessEpoch]);

  // Keep selectedTopicId synced with available topics
  useEffect(() => {
    if (topics.length === 0) {
      if (selectedTopicId) setSelectedTopicId('');
      return;
    }
    const stillExists = topics.some((t) => t.id === selectedTopicId);
    if (!stillExists) {
      const firstActive = topics.find((t) => t.isActive) || topics[0];
      setSelectedTopicId(firstActive.id);
    }
  }, [topics, selectedTopicId]);

  const selectedTopic = useMemo(
    () => topics.find((t) => t.id === selectedTopicId) || null,
    [topics, selectedTopicId]
  );

  const selectedTopicRemaining = useMemo(() => {
    if (!selectedTopic) return 0;
    return selectedTopic.prizes.reduce((sum, p) => sum + p.remaining, 0);
  }, [selectedTopic]);

  const selectedTopicTotal = useMemo(() => {
    if (!selectedTopic) return 0;
    return selectedTopic.prizes.reduce((sum, p) => sum + p.total, 0);
  }, [selectedTopic]);

  const hasCurrentUserSpunSelectedTopic = useMemo(() => {
    if (!selectedTopic || !firebaseUser) return false;
    return results.some(
      (r) => r.topicId === selectedTopic.id && r.spinnerUid === firebaseUser.uid
    );
  }, [selectedTopic, firebaseUser, results]);

  const myLastResultInTopic = useMemo(() => {
    if (!selectedTopic || !firebaseUser) return null;
    return (
      results.find(
        (r) => r.topicId === selectedTopic.id && r.spinnerUid === firebaseUser.uid
      ) || null
    );
  }, [selectedTopic, firebaseUser, results]);

  const handleConnectGoogle = async () => {
    setSigningInGoogle(true);
    try {
      await signInWithGmail(currentUser.email);
      onNotify('success', 'Đã kết nối tài khoản Google.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('popup-closed-by-user')) {
        onNotify('error', `Không thể kết nối Google: ${msg}`);
      }
    } finally {
      setSigningInGoogle(false);
    }
  };

  const handleRecheckAccess = async () => {
    if (!firebaseUser?.email) return;
    setCheckingAccess(true);
    try {
      const cleanGoogleEmail = normalizeEmail(firebaseUser.email);
      if (cleanGoogleEmail !== SUPER_ADMIN_EMAIL) {
        await getDocFromServer(doc(db, 'authorized_emails', emailToKey(cleanGoogleEmail)));
      }
      setFirestoreAccessEpoch((n) => n + 1);
      onNotify('info', 'Đã kiểm tra lại quyền truy cập Firestore.');
    } catch (err) {
      onNotify(
        'error',
        formatLuckyWheelFirestoreError(err, 'Chưa thể xác thực quyền Firestore')
      );
    } finally {
      setCheckingAccess(false);
    }
  };

  const openCreateTopicModal = () => {
    setEditingTopic(null);
    setDraftTitle('');
    setDraftDescription('');
    setDraftIsActive(true);
    setDraftAllowMulti(false);
    setDraftPrizes(createDefaultPrizeDrafts());
    setTopicModalOpen(true);
  };

  const openEditTopicModal = (topic: LuckyWheelTopic) => {
    setEditingTopic(topic);
    setDraftTitle(topic.title);
    setDraftDescription(topic.description);
    setDraftIsActive(topic.isActive);
    setDraftAllowMulti(topic.allowMultipleSpinsPerUser);
    setDraftPrizes(
      topic.prizes.map((p) => ({
        id: p.id,
        name: p.name,
        total: p.total,
        remaining: p.remaining,
        color: p.color,
      }))
    );
    setTopicModalOpen(true);
  };

  const handleAddDraftPrize = () => {
    if (draftPrizes.length >= 20) {
      onNotify('info', 'Mỗi chủ đề hỗ trợ tối đa 20 phần thưởng.');
      return;
    }
    const nextIdx = draftPrizes.length;
    setDraftPrizes((prev) => [
      ...prev,
      {
        id: generateLuckyWheelPrizeId(nextIdx),
        name: `Phần thưởng ${nextIdx + 1}`,
        total: 5,
        remaining: 5,
        color: LUCKY_WHEEL_COLORS[nextIdx % LUCKY_WHEEL_COLORS.length],
      },
    ]);
  };

  const handleRemoveDraftPrize = (index: number) => {
    if (draftPrizes.length <= 2) {
      onNotify('info', 'Mỗi vòng quay cần ít nhất 2 phần thưởng.');
      return;
    }
    setDraftPrizes((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSaveTopic = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageTopics) return;
    const cleanTitle = draftTitle.trim();
    if (!cleanTitle) {
      onNotify('error', 'Vui lòng nhập tên chủ đề vòng quay.');
      return;
    }
    if (draftPrizes.length < 2 || draftPrizes.length > 20) {
      onNotify('error', 'Mỗi vòng quay cần từ 2 đến 20 phần thưởng.');
      return;
    }

    const normalizedPrizes: LuckyWheelPrize[] = [];
    for (let i = 0; i < draftPrizes.length; i += 1) {
      const p = draftPrizes[i];
      const name = p.name.trim();
      if (!name) {
        onNotify('error', `Phần thưởng #${i + 1} chưa có tên.`);
        return;
      }
      const total = Math.max(0, Math.min(10000, Math.round(Number(p.total) || 0)));
      const remaining = editingTopic
        ? Math.max(0, Math.min(total, Math.round(Number(p.remaining) || 0)))
        : total;
      normalizedPrizes.push({
        id: p.id,
        name,
        total,
        remaining,
        color: p.color,
      });
    }

    setSavingTopic(true);
    try {
      if (editingTopic) {
        await updateLuckyWheelTopic(editingTopic.id, {
          title: cleanTitle,
          description: draftDescription.trim(),
          isActive: draftIsActive,
          allowMultipleSpinsPerUser: draftAllowMulti,
          prizes: normalizedPrizes,
          actorName: currentUser.displayName,
        });
        onActivity?.(
          'update',
          editingTopic.id,
          `Cập nhật chủ đề vòng quay "${cleanTitle}" (${normalizedPrizes.length} phần thưởng)`
        );
        onNotify('success', `Đã cập nhật chủ đề "${cleanTitle}".`);
      } else {
        const newId = await createLuckyWheelTopic({
          title: cleanTitle,
          description: draftDescription.trim(),
          isActive: draftIsActive,
          allowMultipleSpinsPerUser: draftAllowMulti,
          prizes: normalizedPrizes,
          actorName: currentUser.displayName,
        });
        setSelectedTopicId(newId);
        onActivity?.(
          'create',
          newId,
          `Tạo chủ đề vòng quay "${cleanTitle}" (${normalizedPrizes.length} phần thưởng)`
        );
        onNotify('success', `Đã tạo chủ đề "${cleanTitle}".`);
      }
      setTopicModalOpen(false);
    } catch (err) {
      onNotify(
        'error',
        formatLuckyWheelFirestoreError(err, 'Không thể lưu chủ đề vòng quay')
      );
    } finally {
      setSavingTopic(false);
    }
  };

  const handleConfirmDeleteTopic = async () => {
    if (!deleteTopicConfirm) return;
    const target = deleteTopicConfirm;
    setDeleteTopicConfirm(null);
    try {
      await deleteLuckyWheelTopic(target.id);
      onActivity?.('delete', target.id, `Xóa chủ đề vòng quay "${target.title}"`);
      onNotify('success', `Đã xóa chủ đề "${target.title}".`);
    } catch (err) {
      onNotify(
        'error',
        formatLuckyWheelFirestoreError(err, 'Không thể xóa chủ đề vòng quay')
      );
    }
  };

  const handleConfirmResetStock = async () => {
    if (!resetStockConfirm) return;
    const target = resetStockConfirm;
    setResetStockConfirm(null);
    try {
      await resetLuckyWheelTopicStock(target.id, currentUser.displayName);
      onActivity?.(
        'update',
        target.id,
        `Làm mới toàn bộ số lượng phần thưởng cho "${target.title}"`
      );
      onNotify('success', `Đã làm mới số lượng phần thưởng cho "${target.title}".`);
    } catch (err) {
      onNotify(
        'error',
        formatLuckyWheelFirestoreError(err, 'Không thể làm mới số lượng phần thưởng')
      );
    }
  };

  const canSpinSelected = Boolean(
    firebaseUser &&
      !firestoreAccessIssue &&
      !hasEmailMismatch &&
      selectedTopic &&
      selectedTopic.isActive &&
      selectedTopicRemaining > 0 &&
      (selectedTopic.allowMultipleSpinsPerUser || !hasCurrentUserSpunSelectedTopic) &&
      !submittingSpin &&
      !isSpinning
  );

  const handleSpin = useCallback(async () => {
    if (!selectedTopic || !firebaseUser) return;
    if (submittingSpin || isSpinning) return;

    setRevealedOutcome(null);
    setSubmittingSpin(true);

    try {
      const outcome = await spinLuckyWheelTransaction({
        topicId: selectedTopic.id,
        staffName: currentUser.displayName,
        staffEmail: currentUser.email,
        department: departmentLabel || 'Nhân viên',
      });

      const prizeCount = Math.max(2, selectedTopic.prizes.length);
      const wonIndex = Math.max(
        0,
        selectedTopic.prizes.findIndex((p) => p.id === outcome.prizeId)
      );
      const sliceAngle = 360 / prizeCount;
      const jitter = (Math.random() - 0.5) * sliceAngle * 0.45;
      const sliceCenterDeg = (wonIndex + 0.5) * sliceAngle + jitter;
      const targetMod = ((360 - (sliceCenterDeg % 360)) % 360 + 360) % 360;

      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      const durationMs = prefersReducedMotion ? 150 : 4200;

      setWheelRotation((prev) => {
        const currentMod = ((prev % 360) + 360) % 360;
        const deltaMod = (targetMod - currentMod + 360) % 360;
        const extraTurns = prefersReducedMotion ? 0 : 6 * 360;
        return prev + extraTurns + deltaMod;
      });

      setSpinTransitionMs(durationMs);
      setSubmittingSpin(false);
      setIsSpinning(true);

      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
      spinTimerRef.current = window.setTimeout(() => {
        setIsSpinning(false);
        setRevealedOutcome(outcome);
        onActivity?.(
          'create',
          outcome.resultId,
          `Quay "${outcome.topicTitle}" trúng "${outcome.prizeName}"`
        );
        onNotify(
          'success',
          `Chúc mừng ${currentUser.displayName}! Bạn vừa quay trúng: ${outcome.prizeName}`
        );
      }, durationMs);
    } catch (err) {
      setSubmittingSpin(false);
      setIsSpinning(false);
      onNotify(
        'error',
        formatLuckyWheelFirestoreError(err, 'Không thể thực hiện lượt quay')
      );
    }
  }, [
    selectedTopic,
    firebaseUser,
    submittingSpin,
    isSpinning,
    currentUser.displayName,
    currentUser.email,
    departmentLabel,
    onActivity,
    onNotify,
  ]);

  const handleConfirmDeleteResult = async () => {
    if (!deleteResultTarget || !canDeleteResults) return;
    const target = deleteResultTarget;
    setDeletingResult(true);
    try {
      await deleteLuckyWheelResult(
        target,
        restoreStockOnDelete,
        currentUser.displayName
      );
      setDeleteResultTarget(null);
      onActivity?.(
        'delete',
        target.id,
        `Xóa kết quả quay của ${target.spinnerName} (${target.prizeName} · ${target.topicTitle})`
      );
      onNotify(
        'success',
        restoreStockOnDelete
          ? 'Đã xóa kết quả quay và hoàn lại 1 số lượng phần thưởng.'
          : 'Đã xóa kết quả quay.'
      );
    } catch (err) {
      onNotify(
        'error',
        formatLuckyWheelFirestoreError(err, 'Không thể xóa kết quả quay')
      );
    } finally {
      setDeletingResult(false);
    }
  };

  // Filtered spin results
  const visibleResults = useMemo(() => {
    const keyword = resultSearch.trim().toLowerCase();
    return results.filter((row) => {
      // Avoid spoiling the outcome in the live log while the wheel is still animating the current spin
      if (isSpinning && firebaseUser && row.spinnerUid === firebaseUser.uid) {
        const spunMs = row.spunAt ? new Date(row.spunAt).getTime() : 0;
        if (Date.now() - spunMs < 8000) return false;
      }
      if (resultTopicFilter === 'selected' && selectedTopicId) {
        if (row.topicId !== selectedTopicId) return false;
      } else if (resultTopicFilter !== 'all' && resultTopicFilter !== 'selected') {
        if (row.topicId !== resultTopicFilter) return false;
      }
      if (onlyMyResults && firebaseUser && row.spinnerUid !== firebaseUser.uid) {
        return false;
      }
      if (!keyword) return true;
      return (
        row.spinnerName.toLowerCase().includes(keyword) ||
        row.spinnerEmail.toLowerCase().includes(keyword) ||
        row.prizeName.toLowerCase().includes(keyword) ||
        row.topicTitle.toLowerCase().includes(keyword)
      );
    });
  }, [
    results,
    resultTopicFilter,
    selectedTopicId,
    onlyMyResults,
    firebaseUser,
    resultSearch,
    isSpinning,
  ]);

  const handleExportResults = async () => {
    if (!canExportExcel || visibleResults.length === 0) return;
    setExportingExcel(true);
    try {
      const label =
        resultTopicFilter === 'all'
          ? 'Tất cả chủ đề'
          : topics.find(
              (t) =>
                t.id ===
                (resultTopicFilter === 'selected' ? selectedTopicId : resultTopicFilter)
            )?.title || 'Vòng quay may mắn';
      const fileName = await exportLuckyWheelResultsToExcel(visibleResults, label);
      onActivity?.(
        'export',
        selectedTopicId || 'all',
        `Xuất Excel ${visibleResults.length} kết quả vòng quay (${fileName})`
      );
      onNotify('success', `Đã xuất file ${fileName}`);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xuất file Excel'
      );
    } finally {
      setExportingExcel(false);
    }
  };

  // Gate 1: Must have Google Firebase session
  if (!firebaseUser) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 max-w-xl">
        <div className="flex items-start gap-4">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-sky-50 text-sky-700">
            <Gift className="h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-bold text-slate-900">
              Kết nối Google để tham gia Vòng quay may mắn
            </h2>
            <p className="mt-1 text-sm text-slate-600 leading-relaxed">
              Lượt quay, số lượng phần thưởng còn lại và lịch sử trúng thưởng được đồng bộ
              thời gian thực trên Firestore. Vui lòng đăng nhập Google bằng tài khoản{' '}
              <span className="font-medium text-slate-800">{currentUser.email}</span> để
              tiếp tục.
            </p>
            <button
              type="button"
              onClick={() => void handleConnectGoogle()}
              disabled={signingInGoogle}
              className="mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-sky-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-60 transition-colors"
            >
              <LogIn className="h-4 w-4" />
              {signingInGoogle ? 'Đang kết nối Google...' : 'Đăng nhập Google ngay'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const spinBlockReason = (() => {
    if (hasEmailMismatch) {
      return `Tài khoản Google đang kết nối (${googleEmail}) khác với email đăng nhập (${appEmail}). Vui lòng kết nối đúng email Google để quay.`;
    }
    if (firestoreAccessIssue) {
      return firestoreAccessIssue;
    }
    if (!selectedTopic) {
      return 'Chưa có chủ đề vòng quay nào được chọn.';
    }
    if (!selectedTopic.isActive) {
      return 'Chủ đề vòng quay này đang tạm khóa.';
    }
    if (selectedTopicRemaining <= 0) {
      return 'Tất cả phần thưởng trong chủ đề này đã hết số lượng.';
    }
    if (!selectedTopic.allowMultipleSpinsPerUser && hasCurrentUserSpunSelectedTopic) {
      return 'Bạn đã tham gia quay chủ đề này rồi (mỗi nhân sự được quay 1 lượt).';
    }
    return null;
  })();

  const sliceAngle =
    selectedTopic && selectedTopic.prizes.length > 0
      ? 360 / selectedTopic.prizes.length
      : 90;

  return (
    <div className="space-y-5">
      {/* Email mismatch or Firestore permission banner */}
      {(hasEmailMismatch || firestoreAccessIssue) && (
        <div className="bg-amber-50/80 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
            <div className="text-sm text-amber-950">
              <p className="font-semibold">
                {hasEmailMismatch
                  ? 'Email Google chưa khớp với tài khoản ứng dụng'
                  : 'Tài khoản Google chưa đồng bộ quyền Firestore'}
              </p>
              <p className="mt-0.5 text-amber-800">
                {hasEmailMismatch
                  ? `Ứng dụng đang dùng ${appEmail}, nhưng phiên Google đang đăng nhập ${googleEmail}.`
                  : firestoreAccessIssue}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {hasEmailMismatch ? (
              <button
                type="button"
                onClick={() => void handleConnectGoogle()}
                disabled={signingInGoogle}
                className="min-h-[40px] px-3.5 py-2 text-xs font-semibold rounded-lg bg-amber-700 text-white hover:bg-amber-800 transition-colors"
              >
                {signingInGoogle ? 'Đang đổi tài khoản...' : 'Chọn lại tài khoản Google'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void handleRecheckAccess()}
                  disabled={checkingAccess}
                  className="inline-flex min-h-[40px] items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-white border border-amber-300 text-amber-900 hover:bg-amber-100/60 transition-colors"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${checkingAccess ? 'animate-spin' : ''}`} />
                  Kiểm tra lại
                </button>
                {onSyncFirestoreAccess && (
                  <button
                    type="button"
                    onClick={() => void onSyncFirestoreAccess()}
                    disabled={syncingFirestoreAccess}
                    className="min-h-[40px] px-3.5 py-2 text-xs font-semibold rounded-lg bg-sky-700 text-white hover:bg-sky-800 transition-colors"
                  >
                    {syncingFirestoreAccess ? 'Đang đồng bộ...' : 'Đồng bộ quyền ngay'}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Topic Selector & Management Header */}
      <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-100">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Chọn chủ đề vòng quay
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              {topics.length} chủ đề · Chọn một chủ đề để xem phần thưởng và tham gia quay
            </p>
          </div>

          {canManageTopics && (
            <div className="flex flex-wrap items-center gap-2">
              {selectedTopic && (
                <>
                  <button
                    type="button"
                    onClick={() => openEditTopicModal(selectedTopic)}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors"
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                    Sửa chủ đề
                  </button>
                  <button
                    type="button"
                    onClick={() => setResetStockConfirm(selectedTopic)}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset số lượng
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteTopicConfirm(selectedTopic)}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-red-200 bg-white px-3 py-2 text-xs font-semibold text-red-600 hover:bg-red-50 transition-colors"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Xóa chủ đề
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={openCreateTopicModal}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-sky-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-sky-800 transition-colors"
              >
                <Plus className="h-4 w-4" />
                Tạo chủ đề mới
              </button>
            </div>
          )}
        </div>

        {topicsLoading ? (
          <div className="pt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {[1, 2, 3].map((k) => (
              <div
                key={k}
                className="h-20 rounded-lg border border-slate-200 bg-slate-50 animate-pulse"
              />
            ))}
          </div>
        ) : topics.length === 0 ? (
          <div className="pt-6 pb-2 text-center">
            <p className="text-sm font-medium text-slate-700">
              Chưa có chủ đề vòng quay may mắn nào.
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {canManageTopics
                ? 'Nhấn "Tạo chủ đề mới" để cài đặt tên chủ đề, danh sách phần thưởng và số lượng.'
                : 'Vui lòng chờ Quản lý hoặc Giám sát khởi tạo chủ đề vòng quay.'}
            </p>
          </div>
        ) : (
          <div className="pt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {topics.map((topic) => {
              const rem = topic.prizes.reduce((sum, p) => sum + p.remaining, 0);
              const tot = topic.prizes.reduce((sum, p) => sum + p.total, 0);
              const isSelected = topic.id === selectedTopicId;
              return (
                <button
                  key={topic.id}
                  type="button"
                  onClick={() => {
                    if (isSpinning) return;
                    setSelectedTopicId(topic.id);
                    setRevealedOutcome(null);
                  }}
                  disabled={isSpinning}
                  className={`text-left rounded-lg border p-3.5 transition-colors ${
                    isSelected
                      ? 'border-sky-600 bg-sky-50/60 ring-1 ring-sky-600/20'
                      : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/50'
                  } ${isSpinning ? 'opacity-70 cursor-not-allowed' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-bold text-slate-900 line-clamp-1">
                      {topic.title}
                    </span>
                    <span
                      className={`text-[11px] font-semibold shrink-0 ${
                        !topic.isActive
                          ? 'text-slate-400'
                          : rem === 0
                            ? 'text-amber-700'
                            : 'text-emerald-700'
                      }`}
                    >
                      {!topic.isActive ? 'Tạm đóng' : rem === 0 ? 'Hết quà' : 'Đang mở'}
                    </span>
                  </div>
                  <div className="mt-1.5 flex items-center gap-2 text-xs text-slate-500 tabular-nums">
                    <span>{topic.prizes.length} phần thưởng</span>
                    <span>·</span>
                    <span>
                      Còn {rem}/{tot}
                    </span>
                    <span>·</span>
                    <span>{topic.totalSpins} lượt quay</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Main Stage: Wheel + Prize Inventory */}
      {selectedTopic && (
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left: Interactive SVG Wheel */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 sm:p-6 flex flex-col items-center">
            <div className="w-full flex flex-col sm:flex-row sm:items-start justify-between gap-2 pb-4 border-b border-slate-100">
              <div className="min-w-0">
                <h3 className="text-lg font-bold text-slate-900 leading-snug">
                  {selectedTopic.title}
                </h3>
                {selectedTopic.description && (
                  <p className="mt-1 text-sm text-slate-600">
                    {selectedTopic.description}
                  </p>
                )}
              </div>
              <div className="text-xs text-slate-500 shrink-0 tabular-nums sm:text-right">
                <p className="font-semibold text-slate-700">
                  {selectedTopic.allowMultipleSpinsPerUser
                    ? 'Quay nhiều lần'
                    : 'Mỗi nhân sự 1 lượt'}
                </p>
                <p className="mt-0.5">
                  Tổng lượt đã quay: {selectedTopic.totalSpins}
                </p>
              </div>
            </div>

            {/* Wheel Graphic */}
            <div className="relative my-6 w-full max-w-[360px] sm:max-w-[400px] aspect-square flex items-center justify-center select-none">
              {/* Top Pointer */}
              <div
                className="absolute -top-2.5 left-1/2 -translate-x-1/2 z-20 pointer-events-none"
                aria-hidden="true"
              >
                <svg width="32" height="34" viewBox="0 0 32 34">
                  <path
                    d="M16 32 L3 6 Q16 0 29 6 Z"
                    fill="#0F172A"
                    stroke="#FFFFFF"
                    strokeWidth="2.5"
                  />
                </svg>
              </div>

              {/* Rotating Wheel SVG */}
              <div
                className="w-full h-full rounded-full shadow-lg border-4 border-slate-900 overflow-hidden bg-slate-100"
                style={{
                  transform: `rotate(${wheelRotation}deg)`,
                  transition:
                    spinTransitionMs > 0
                      ? `transform ${spinTransitionMs}ms cubic-bezier(0.14, 0.96, 0.22, 1)`
                      : 'none',
                }}
              >
                <svg viewBox="0 0 400 400" className="w-full h-full block">
                  {selectedTopic.prizes.map((prize, idx) => {
                    const startDeg = idx * sliceAngle;
                    const endDeg = (idx + 1) * sliceAngle;
                    const midDeg = startDeg + sliceAngle / 2;
                    const depleted = prize.remaining <= 0;
                    const fontSize =
                      selectedTopic.prizes.length <= 6
                        ? 13
                        : selectedTopic.prizes.length <= 12
                          ? 11
                          : 9.5;

                    return (
                      <g key={prize.id} opacity={depleted ? 0.45 : 1}>
                        <path
                          d={buildSlicePath(200, 200, 198, startDeg, endDeg)}
                          fill={prize.color}
                          stroke="#FFFFFF"
                          strokeWidth="2"
                        />
                        <g transform={`rotate(${midDeg - 90} 200 200)`}>
                          <text
                            x={376}
                            y={200}
                            fill="#FFFFFF"
                            fontSize={fontSize}
                            fontWeight={700}
                            textAnchor="end"
                            dominantBaseline="central"
                            style={{
                              textShadow: '0 1px 2px rgba(15, 23, 42, 0.65)',
                            }}
                          >
                            {truncateSliceLabel(prize.name, selectedTopic.prizes.length)}
                          </text>
                        </g>
                      </g>
                    );
                  })}
                  <circle
                    cx="200"
                    cy="200"
                    r="38"
                    fill="#FFFFFF"
                    stroke="#0F172A"
                    strokeWidth="4"
                  />
                </svg>
              </div>

              {/* Center Spin Trigger */}
              <button
                type="button"
                onClick={() => void handleSpin()}
                disabled={!canSpinSelected}
                aria-label="Quay vòng quay may mắn"
                className={`absolute z-10 h-[72px] w-[72px] rounded-full font-bold text-xs tracking-wide uppercase shadow-md transition-transform flex flex-col items-center justify-center leading-tight ${
                  canSpinSelected
                    ? 'bg-slate-900 text-white hover:bg-sky-700 active:scale-95 cursor-pointer'
                    : 'bg-slate-200 text-slate-500 cursor-not-allowed'
                }`}
              >
                <Sparkles className="h-4 w-4 mb-0.5" />
                <span>
                  {submittingSpin ? 'Chờ...' : isSpinning ? 'Quay' : 'QUAY'}
                </span>
              </button>
            </div>

            {/* Action Button + Status Message */}
            <div className="w-full max-w-md flex flex-col items-center gap-3">
              <button
                type="button"
                onClick={() => void handleSpin()}
                disabled={!canSpinSelected}
                className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 rounded-lg bg-sky-700 px-5 py-3 text-sm font-bold text-white hover:bg-sky-800 disabled:bg-slate-200 disabled:text-slate-500 transition-colors"
              >
                <Gift className="h-4 w-4" />
                {submittingSpin
                  ? 'Đang khởi tạo lượt quay...'
                  : isSpinning
                    ? 'Vòng quay đang xoay...'
                    : 'Tham gia quay ngay'}
              </button>

              {spinBlockReason && !isSpinning && (
                <p className="text-xs text-center text-slate-600 leading-relaxed">
                  {spinBlockReason}
                </p>
              )}

              {/* Celebratory Result Reveal (or user's prior single-spin prize) */}
              {!isSpinning && revealedOutcome && revealedOutcome.topicId === selectedTopic.id && (
                <div className="w-full rounded-lg border border-emerald-200 bg-emerald-50/70 p-3.5 flex items-start gap-3">
                  <Trophy className="h-5 w-5 text-emerald-700 shrink-0 mt-0.5" />
                  <div className="min-w-0 text-sm">
                    <p className="font-bold text-emerald-950">
                      Chúc mừng {currentUser.displayName}!
                    </p>
                    <p className="text-emerald-900 mt-0.5">
                      Bạn vừa trúng phần thưởng:{' '}
                      <span className="font-bold">{revealedOutcome.prizeName}</span>
                    </p>
                  </div>
                </div>
              )}

              {!isSpinning &&
                !revealedOutcome &&
                !selectedTopic.allowMultipleSpinsPerUser &&
                myLastResultInTopic && (
                  <div className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3 flex items-center gap-2.5 text-xs text-slate-700">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                    <span>
                      Bạn đã quay chủ đề này và trúng{' '}
                      <strong className="text-slate-900">
                        {myLastResultInTopic.prizeName}
                      </strong>{' '}
                      ({formatSpinDateTime(myLastResultInTopic.spunAt)}).
                    </span>
                  </div>
                )}
            </div>
          </div>

          {/* Right: Live Prize Inventory */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Cơ cấu & số lượng phần thưởng
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  Còn lại {selectedTopicRemaining}/{selectedTopicTotal} phần quà
                </p>
              </div>
              <span className="text-xs font-semibold text-slate-600 tabular-nums">
                {selectedTopic.prizes.length} hạng mục
              </span>
            </div>

            <div className="mt-3 divide-y divide-slate-100">
              {selectedTopic.prizes.map((prize) => {
                const ratio =
                  prize.total > 0
                    ? Math.round((prize.remaining / prize.total) * 100)
                    : 0;
                const depleted = prize.remaining <= 0;
                return (
                  <div key={prize.id} className="py-3 first:pt-1 last:pb-1">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="h-3.5 w-3.5 rounded-sm shrink-0 border border-slate-900/10"
                          style={{ backgroundColor: prize.color }}
                        />
                        <span
                          className={`text-sm font-semibold truncate ${
                            depleted ? 'text-slate-400 line-through' : 'text-slate-900'
                          }`}
                        >
                          {prize.name}
                        </span>
                      </div>
                      <span
                        className={`text-xs font-bold shrink-0 tabular-nums ${
                          depleted ? 'text-slate-400' : 'text-slate-800'
                        }`}
                      >
                        {depleted ? 'Đã hết' : `Còn ${prize.remaining}/${prize.total}`}
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full bg-slate-100 rounded-sm overflow-hidden">
                      <div
                        className="h-full transition-all duration-300"
                        style={{
                          width: `${ratio}%`,
                          backgroundColor: depleted ? '#CBD5E1' : prize.color,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* Results History Table */}
      <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-4 border-b border-slate-100">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              Lịch sử kết quả quay
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-1.5 flex-wrap">
              <span className="tabular-nums">{visibleResults.length} kết quả</span>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <Lock className="h-3 w-3 text-slate-400" />
                {canDeleteResults
                  ? 'Quyền Giám sát/Quản lý: được phép xóa kết quả quay'
                  : 'Chỉ tài khoản phân quyền Giám sát mới được xóa kết quả quay'}
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 sm:flex-initial min-w-[190px]">
              <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={resultSearch}
                onChange={(e) => setResultSearch(e.target.value)}
                placeholder="Tìm nhân sự, phần thưởng..."
                className="w-full min-h-[38px] rounded-lg border border-slate-200 bg-white pl-9 pr-3 text-xs text-slate-800 placeholder:text-slate-400 focus:border-sky-600 focus:outline-none"
              />
            </div>

            <select
              value={resultTopicFilter}
              onChange={(e) => setResultTopicFilter(e.target.value)}
              aria-label="Lọc kết quả theo chủ đề"
              className="min-h-[38px] rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 focus:border-sky-600 focus:outline-none"
            >
              {selectedTopic && (
                <option value="selected">Chủ đề đang chọn ({selectedTopic.title})</option>
              )}
              <option value="all">Tất cả chủ đề</option>
              {topics.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>

            <label className="inline-flex min-h-[38px] items-center gap-2 rounded-lg border border-slate-200 px-3 text-xs font-medium text-slate-700 cursor-pointer hover:bg-slate-50">
              <input
                type="checkbox"
                checked={onlyMyResults}
                onChange={(e) => setOnlyMyResults(e.target.checked)}
                className="rounded border-slate-300 text-sky-700 focus:ring-sky-600"
              />
              <span>Chỉ lượt của tôi</span>
            </label>

            {canExportExcel && (
              <button
                type="button"
                onClick={() => void handleExportResults()}
                disabled={exportingExcel || visibleResults.length === 0}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors"
              >
                <Download className="h-3.5 w-3.5" />
                {exportingExcel ? 'Đang xuất...' : 'Xuất Excel'}
              </button>
            )}
          </div>
        </div>

        {resultsLoading ? (
          <div className="py-8 text-center text-xs text-slate-500">
            Đang tải lịch sử kết quả quay...
          </div>
        ) : visibleResults.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-500">
            Chưa có kết quả quay nào phù hợp với bộ lọc.
          </div>
        ) : (
          <div className="overflow-x-auto -mx-4 sm:mx-0">
            <table className="w-full min-w-[680px] text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 px-3 w-12 text-center">#</th>
                  <th className="py-2.5 px-3">Thời gian</th>
                  <th className="py-2.5 px-3">Nhân sự</th>
                  <th className="py-2.5 px-3">Chủ đề</th>
                  <th className="py-2.5 px-3">Phần thưởng trúng</th>
                  {canDeleteResults && (
                    <th className="py-2.5 px-3 w-20 text-right">Thao tác</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {visibleResults.map((row, index) => (
                  <tr key={row.id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="py-2.5 px-3 text-center text-xs text-slate-400 tabular-nums">
                      {index + 1}
                    </td>
                    <td className="py-2.5 px-3 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                      {formatSpinDateTime(row.spunAt)}
                    </td>
                    <td className="py-2.5 px-3">
                      <p className="font-semibold text-slate-900 leading-tight">
                        {row.spinnerName}
                      </p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {row.spinnerDepartment || 'Nhân viên'} · {row.spinnerEmail}
                      </p>
                    </td>
                    <td className="py-2.5 px-3 text-xs font-medium text-slate-700">
                      {row.topicTitle}
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="inline-flex items-center gap-2">
                        <span
                          className="h-2.5 w-2.5 rounded-sm shrink-0"
                          style={{ backgroundColor: row.prizeColor }}
                        />
                        <span className="font-semibold text-slate-900">
                          {row.prizeName}
                        </span>
                      </div>
                    </td>
                    {canDeleteResults && (
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setRestoreStockOnDelete(true);
                            setDeleteResultTarget(row);
                          }}
                          title="Xóa kết quả quay (Chỉ Giám sát / Quản lý)"
                          className="inline-flex min-h-[34px] min-w-[34px] items-center justify-center rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                          aria-label={`Xóa kết quả quay của ${row.spinnerName}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Topic & Prize Config Modal */}
      {topicModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/50 backdrop-blur-xs p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="lucky-wheel-topic-modal-title"
        >
          <form
            onSubmit={(e) => void handleSaveTopic(e)}
            className="w-full sm:max-w-2xl max-h-[92vh] flex flex-col bg-white border border-slate-200 rounded-t-2xl sm:rounded-xl shadow-xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
              <div>
                <h3
                  id="lucky-wheel-topic-modal-title"
                  className="text-base font-bold text-slate-900"
                >
                  {editingTopic ? 'Chỉnh sửa chủ đề vòng quay' : 'Tạo chủ đề vòng quay mới'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Cài đặt tên chủ đề, 2–20 phần thưởng và số lượng từng phần thưởng
                </p>
              </div>
              <button
                type="button"
                onClick={() => setTopicModalOpen(false)}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
                aria-label="Đóng cửa sổ"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tên chủ đề <span className="text-red-600">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={120}
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    placeholder="VD: Vòng quay tháng 12, Thưởng doanh số tuần..."
                    className="w-full min-h-[42px] rounded-lg border border-slate-300 px-3 text-sm text-slate-900 focus:border-sky-600 focus:outline-none"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Mô tả ngắn (không bắt buộc)
                  </label>
                  <input
                    type="text"
                    maxLength={300}
                    value={draftDescription}
                    onChange={(e) => setDraftDescription(e.target.value)}
                    placeholder="Ghi chú thể lệ hoặc đối tượng áp dụng..."
                    className="w-full min-h-[40px] rounded-lg border border-slate-300 px-3 text-sm text-slate-900 focus:border-sky-600 focus:outline-none"
                  />
                </div>

                <label className="flex items-center gap-2.5 rounded-lg border border-slate-200 px-3.5 py-2.5 cursor-pointer hover:bg-slate-50">
                  <input
                    type="checkbox"
                    checked={draftIsActive}
                    onChange={(e) => setDraftIsActive(e.target.checked)}
                    className="rounded border-slate-300 text-sky-700 focus:ring-sky-600"
                  />
                  <div>
                    <p className="text-xs font-semibold text-slate-900">Đang mở quay</p>
                    <p className="text-[11px] text-slate-500">
                      Cho phép nhân sự tham gia quay ngay
                    </p>
                  </div>
                </label>

                <label className="flex items-center gap-2.5 rounded-lg border border-slate-200 px-3.5 py-2.5 cursor-pointer hover:bg-slate-50">
                  <input
                    type="checkbox"
                    checked={draftAllowMulti}
                    onChange={(e) => setDraftAllowMulti(e.target.checked)}
                    className="rounded border-slate-300 text-sky-700 focus:ring-sky-600"
                  />
                  <div>
                    <p className="text-xs font-semibold text-slate-900">
                      Cho phép quay nhiều lần
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Tắt nếu mỗi tài khoản chỉ quay 1 lượt
                    </p>
                  </div>
                </label>
              </div>

              {/* Prizes List */}
              <div className="pt-2 border-t border-slate-100">
                <div className="flex items-center justify-between gap-2 mb-2.5">
                  <div>
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                      Danh sách phần thưởng ({draftPrizes.length}/20)
                    </h4>
                    <p className="text-[11px] text-slate-500">
                      Tối thiểu 2 phần thưởng. Tỉ lệ quay dựa trên số lượng còn lại.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleAddDraftPrize}
                    disabled={draftPrizes.length >= 20}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-3 text-xs font-semibold text-sky-800 hover:bg-sky-100 disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Thêm thưởng
                  </button>
                </div>

                <div className="space-y-2">
                  {draftPrizes.map((prize, idx) => (
                    <div
                      key={prize.id}
                      className="grid grid-cols-12 gap-2 items-center rounded-lg border border-slate-200 bg-slate-50/50 p-2.5"
                    >
                      <div className="col-span-1 flex justify-center">
                        <input
                          type="color"
                          value={prize.color}
                          onChange={(e) =>
                            setDraftPrizes((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, color: e.target.value } : item
                              )
                            )
                          }
                          aria-label={`Màu phần thưởng ${idx + 1}`}
                          className="h-8 w-8 rounded border border-slate-300 bg-white p-0.5 cursor-pointer"
                        />
                      </div>

                      <div className={editingTopic ? 'col-span-5' : 'col-span-7'}>
                        <input
                          type="text"
                          required
                          maxLength={80}
                          value={prize.name}
                          onChange={(e) =>
                            setDraftPrizes((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, name: e.target.value } : item
                              )
                            )
                          }
                          placeholder={`Tên phần thưởng #${idx + 1}`}
                          className="w-full min-h-[36px] rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-sky-600 focus:outline-none"
                        />
                      </div>

                      <div className={editingTopic ? 'col-span-2' : 'col-span-3'}>
                        <label className="block text-[10px] font-medium text-slate-500 leading-none mb-1">
                          Tổng SL
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={10000}
                          value={prize.total}
                          onChange={(e) => {
                            const nextTotal = Math.max(
                              0,
                              Math.min(10000, Math.round(Number(e.target.value) || 0))
                            );
                            setDraftPrizes((prev) =>
                              prev.map((item, i) => {
                                if (i !== idx) return item;
                                if (!editingTopic) {
                                  return { ...item, total: nextTotal, remaining: nextTotal };
                                }
                                const diff = nextTotal - item.total;
                                const nextRem = Math.max(
                                  0,
                                  Math.min(nextTotal, item.remaining + diff)
                                );
                                return { ...item, total: nextTotal, remaining: nextRem };
                              })
                            );
                          }}
                          className="w-full min-h-[32px] rounded-md border border-slate-300 bg-white px-2 text-xs tabular-nums text-slate-900 focus:border-sky-600 focus:outline-none"
                        />
                      </div>

                      {editingTopic && (
                        <div className="col-span-3">
                          <label className="block text-[10px] font-medium text-slate-500 leading-none mb-1">
                            Còn lại
                          </label>
                          <input
                            type="number"
                            min={0}
                            max={prize.total}
                            value={prize.remaining}
                            onChange={(e) => {
                              const val = Math.max(
                                0,
                                Math.min(prize.total, Math.round(Number(e.target.value) || 0))
                              );
                              setDraftPrizes((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, remaining: val } : item
                                )
                              );
                            }}
                            className="w-full min-h-[32px] rounded-md border border-slate-300 bg-white px-2 text-xs tabular-nums text-slate-900 focus:border-sky-600 focus:outline-none"
                          />
                        </div>
                      )}

                      <div className="col-span-1 flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleRemoveDraftPrize(idx)}
                          disabled={draftPrizes.length <= 2}
                          className="h-8 w-8 flex items-center justify-center rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 disabled:opacity-30"
                          aria-label={`Xóa phần thưởng ${idx + 1}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setTopicModalOpen(false)}
                className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Hủy bỏ
              </button>
              <button
                type="submit"
                disabled={savingTopic}
                className="min-h-[40px] rounded-lg bg-sky-700 px-4 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-60"
              >
                {savingTopic
                  ? 'Đang lưu...'
                  : editingTopic
                    ? 'Lưu thay đổi'
                    : 'Tạo chủ đề'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete Topic Dialog */}
      <ConfirmDialog
        open={Boolean(deleteTopicConfirm)}
        title="Xóa chủ đề vòng quay?"
        description={
          deleteTopicConfirm
            ? `Chủ đề "${deleteTopicConfirm.title}" sẽ bị xóa khỏi danh sách vòng quay. Các kết quả quay đã lưu vẫn được giữ trong lịch sử.`
            : ''
        }
        confirmLabel="Xóa chủ đề"
        variant="danger"
        onConfirm={() => void handleConfirmDeleteTopic()}
        onCancel={() => setDeleteTopicConfirm(null)}
      />

      {/* Reset Topic Stock Dialog */}
      <ConfirmDialog
        open={Boolean(resetStockConfirm)}
        title="Làm mới số lượng phần thưởng?"
        description={
          resetStockConfirm
            ? `Khôi phục toàn bộ số lượng còn lại về mức tối đa ban đầu và đặt lại bộ đếm lượt quay cho "${resetStockConfirm.title}".`
            : ''
        }
        confirmLabel="Làm mới ngay"
        variant="primary"
        onConfirm={() => void handleConfirmResetStock()}
        onCancel={() => setResetStockConfirm(null)}
      />

      {/* Supervisor Delete Spin Result Dialog */}
      {deleteResultTarget && canDeleteResults && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/50 backdrop-blur-xs p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-result-title"
        >
          <div className="w-full sm:max-w-md bg-white border border-slate-200 rounded-t-2xl sm:rounded-xl p-6 shadow-xl">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-red-50 text-red-600">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h3
                  id="delete-result-title"
                  className="text-base font-bold text-slate-900"
                >
                  Xóa kết quả quay thưởng?
                </h3>
                <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
                  Xóa kết quả của{' '}
                  <strong className="text-slate-900">
                    {deleteResultTarget.spinnerName}
                  </strong>{' '}
                  trúng{' '}
                  <strong className="text-slate-900">
                    {deleteResultTarget.prizeName}
                  </strong>{' '}
                  ({deleteResultTarget.topicTitle}).
                </p>

                <label className="mt-3.5 flex items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={restoreStockOnDelete}
                    onChange={(e) => setRestoreStockOnDelete(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-sky-700 focus:ring-sky-600"
                  />
                  <span className="text-xs text-slate-700 leading-relaxed">
                    Hoàn lại +1 số lượng cho phần thưởng này trong chủ đề (nếu phần
                    thưởng vẫn còn tồn tại).
                  </span>
                </label>
              </div>
            </div>

            <div className="mt-6 flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setDeleteResultTarget(null)}
                disabled={deletingResult}
                className="min-h-[42px] px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDeleteResult()}
                disabled={deletingResult}
                className="min-h-[42px] px-4 py-2 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-60"
              >
                {deletingResult ? 'Đang xóa...' : 'Xác nhận xóa'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
