import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  Lock,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Settings2,
  Sparkles,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import {
  WHEEL_MODE_PRESETS,
  WHEEL_SHIFT_ORDER,
  createDefaultWheelSlots,
  deleteScheduleWheelPool,
  formatScheduleFirestoreError,
  getWheelSlotMeta,
  resetWheelSpinAdmin,
  saveScheduleWheelPool,
  saveScheduleWheelSettings,
  spinScheduleWheelTransaction,
} from '../../lib/scheduleFirestore';
import {
  formatRegisteredTimestamp,
  formatViDate,
  formatYmd,
  getShiftMeta,
  type WeekDayInfo,
} from '../../lib/scheduleMeta';
import type {
  OfficialWorkSchedule,
  ScheduleWheelPool,
  ScheduleWheelSettings,
  ScheduleWheelShiftCode,
  ScheduleWheelSpin,
} from '../../types';

interface ShiftWheelModalProps {
  open: boolean;
  onClose: () => void;
  isAdmin: boolean;
  canManage: boolean;
  canSpin: boolean;
  currentFirebaseUid: string;
  canonicalSelfUid: string;
  currentStaffName: string;
  currentDepartment: string;
  weekDays: WeekDayInfo[];
  wheelSettings: ScheduleWheelSettings | null;
  wheelPools: ScheduleWheelPool[];
  wheelSpins: ScheduleWheelSpin[];
  officialSchedules: OfficialWorkSchedule[];
  firestoreAccessIssue: string | null;
  onRecheckFirestoreAccess?: () => Promise<void>;
  recheckingFirestoreAccess?: boolean;
  onSyncFirestoreAccess?: () => Promise<void> | void;
  syncingFirestoreAccess?: boolean;
  onReconnectGoogle?: () => Promise<void>;
  onNavigateToWeek?: (dateYmd: string) => void;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
  onScheduleActivity?: (
    action: 'create' | 'update' | 'delete' | 'approve' | 'export',
    targetId: string,
    summary: string
  ) => void;
}

interface WheelSlice {
  code: ScheduleWheelShiftCode;
  label: string;
  shortLabel: string;
  color: string;
  remaining: number;
  total: number;
  pct: number;
  startDeg: number;
  endDeg: number;
  midDeg: number;
}

const WHEEL_SLICE_COLORS: Record<ScheduleWheelShiftCode, string> = {
  ca_sang: '#0284C7',
  hanh_chinh: '#4F46E5',
  ca_chieu: '#D97706',
  do: '#475569',
  may_man: '#10B981',
};

const WHEEL_CENTER = 160;
const WHEEL_RADIUS = 138;
const SPIN_ANIMATION_MS = 3800;

function polarToCartesian(cx: number, cy: number, r: number, angleDegFromTop: number) {
  const rad = ((angleDegFromTop - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeSectorPath(
  cx: number,
  cy: number,
  r: number,
  startDeg: number,
  endDeg: number
): string {
  const start = polarToCartesian(cx, cy, r, endDeg);
  const end = polarToCartesian(cx, cy, r, startDeg);
  const largeArc = endDeg - startDeg <= 180 ? '0' : '1';
  return [
    'M',
    cx,
    cy,
    'L',
    start.x.toFixed(2),
    start.y.toFixed(2),
    'A',
    r,
    r,
    0,
    largeArc,
    0,
    end.x.toFixed(2),
    end.y.toFixed(2),
    'Z',
  ].join(' ');
}

function buildWheelSlices(
  slots: ScheduleWheelPool['slots'],
  useTotalAsFallback = false
): WheelSlice[] {
  const activeCodes = WHEEL_SHIFT_ORDER.filter((code) => {
    const s = slots[code];
    if (!s.enabled) return false;
    return useTotalAsFallback ? s.total > 0 : s.remaining > 0;
  });

  const denom = activeCodes.reduce(
    (sum, code) => sum + (useTotalAsFallback ? slots[code].total : slots[code].remaining),
    0
  );
  if (denom <= 0) return [];

  let cursorDeg = 0;
  return activeCodes.map((code) => {
    const s = slots[code];
    const count = useTotalAsFallback ? s.total : s.remaining;
    const span = (count / denom) * 360;
    const startDeg = cursorDeg;
    const endDeg = cursorDeg + span;
    cursorDeg = endDeg;
    const meta = getWheelSlotMeta(code);
    return {
      code,
      label: meta.label,
      shortLabel: meta.shortLabel,
      color: WHEEL_SLICE_COLORS[code],
      remaining: s.remaining,
      total: s.total,
      pct: (count / denom) * 100,
      startDeg,
      endDeg,
      midDeg: (startDeg + endDeg) / 2,
    };
  });
}

export function ShiftWheelIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9.5" stroke="currentColor" strokeWidth="1.75" />
      <path d="M12 2.5V12L18.7 5.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M12 12L21.5 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M12 12L5.3 18.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M12 12L5.3 5.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
    </svg>
  );
}

export function ShiftWheelModal({
  open,
  onClose,
  isAdmin,
  canManage,
  canSpin,
  currentFirebaseUid,
  canonicalSelfUid,
  currentStaffName,
  currentDepartment,
  weekDays,
  wheelSettings,
  wheelPools,
  wheelSpins,
  officialSchedules,
  firestoreAccessIssue,
  onRecheckFirestoreAccess,
  recheckingFirestoreAccess = false,
  onSyncFirestoreAccess,
  syncingFirestoreAccess = false,
  onReconnectGoogle,
  onNavigateToWeek,
  onNotify,
  onScheduleActivity,
}: ShiftWheelModalProps) {
  const todayYmd = useMemo(() => formatYmd(new Date()), []);
  const [activeTab, setActiveTab] = useState<'spin' | 'config'>('spin');
  const [selectedDate, setSelectedDate] = useState<string>(todayYmd);

  // Spin animation state
  const [spinning, setSpinning] = useState(false);
  const [wheelRotation, setWheelRotation] = useState(0);
  const [frozenSlices, setFrozenSlices] = useState<WheelSlice[] | null>(null);
  const [revealedResult, setRevealedResult] = useState<{
    date: string;
    shiftType: ScheduleWheelShiftCode;
  } | null>(null);
  const spinTimeoutRef = useRef<number | null>(null);
  const wasOpenRef = useRef(false);
  const userPickedDateRef = useRef(false);

  // Admin toggle & pool config form state
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [configDate, setConfigDate] = useState<string>(todayYmd);
  const [configPresetId, setConfigPresetId] = useState<string>(WHEEL_MODE_PRESETS[0].id);
  const [configModeLabel, setConfigModeLabel] = useState<string>(
    WHEEL_MODE_PRESETS[0].label
  );
  const [configIsActive, setConfigIsActive] = useState<boolean>(true);
  const [configSlots, setConfigSlots] = useState<
    Record<ScheduleWheelShiftCode, { enabled: boolean; total: number }>
  >(() => ({
    ca_sang: { enabled: true, total: 4 },
    hanh_chinh: { enabled: true, total: 2 },
    ca_chieu: { enabled: true, total: 4 },
    do: { enabled: true, total: 2 },
    may_man: { enabled: false, total: 0 },
  }));
  const [resetRemainingOnSave, setResetRemainingOnSave] = useState(false);
  const [savingPool, setSavingPool] = useState(false);
  const [confirmDeleteDate, setConfirmDeleteDate] = useState<string | null>(null);
  const [deletingPool, setDeletingPool] = useState(false);
  const [confirmResetSpinId, setConfirmResetSpinId] = useState<string | null>(null);
  const [resettingSpinId, setResettingSpinId] = useState<string | null>(null);

  const poolByDate = useMemo(() => {
    const map = new Map<string, ScheduleWheelPool>();
    for (const p of wheelPools) {
      map.set(p.date, p);
    }
    return map;
  }, [wheelPools]);

  const preferredDate = useMemo(() => {
    const hasRemaining = (p: ScheduleWheelPool) =>
      WHEEL_SHIFT_ORDER.some((c) => p.slots[c].enabled && p.slots[c].remaining > 0);
    const hasSpun = (p: ScheduleWheelPool) =>
      p.spunUids.includes(currentFirebaseUid) ||
      wheelSpins.some(
        (sp) =>
          sp.date === p.date &&
          (sp.staffUid === currentFirebaseUid ||
            (canonicalSelfUid && sp.staffUid === canonicalSelfUid))
      );

    const activeSettingPool = wheelSettings?.activeDate
      ? poolByDate.get(wheelSettings.activeDate)
      : undefined;

    if (activeSettingPool && (isAdmin || (activeSettingPool.isActiveForSpin && hasRemaining(activeSettingPool)))) {
      return activeSettingPool.date;
    }

    const openUnspunPool = wheelPools.find(
      (p) => p.isActiveForSpin && hasRemaining(p) && !hasSpun(p)
    );
    if (openUnspunPool) return openUnspunPool.date;

    const openRemainingPool = wheelPools.find(
      (p) => p.isActiveForSpin && hasRemaining(p)
    );
    if (openRemainingPool) return openRemainingPool.date;

    return (
      activeSettingPool?.date ||
      wheelPools.find((p) => p.isActiveForSpin)?.date ||
      wheelPools[0]?.date ||
      wheelSettings?.activeDate ||
      todayYmd
    );
  }, [
    wheelSettings?.activeDate,
    poolByDate,
    wheelPools,
    wheelSpins,
    currentFirebaseUid,
    canonicalSelfUid,
    isAdmin,
    todayYmd,
  ]);

  // Initialize modal state strictly on open transition so realtime pool updates never wipe spin results
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      userPickedDateRef.current = false;
      return;
    }

    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      userPickedDateRef.current = false;
      setActiveTab('spin');
      setRevealedResult(null);
      setConfirmDeleteDate(null);
      setConfirmResetSpinId(null);
      setSelectedDate(preferredDate);
      setConfigDate(preferredDate);
      return;
    }

    if (
      !userPickedDateRef.current &&
      !spinning &&
      !revealedResult &&
      !poolByDate.has(selectedDate) &&
      poolByDate.has(preferredDate)
    ) {
      setSelectedDate(preferredDate);
      setConfigDate(preferredDate);
    }
  }, [open, preferredDate, poolByDate, selectedDate, spinning, revealedResult]);

  // Sync Admin config form whenever configDate or its pool updates
  useEffect(() => {
    const existing = poolByDate.get(configDate);
    if (existing) {
      const matchedPreset = WHEEL_MODE_PRESETS.find(
        (p) => p.label === existing.modeLabel
      );
      setConfigPresetId(
        existing.slots.may_man.enabled
          ? 'custom'
          : matchedPreset?.id || 'custom'
      );
      setConfigModeLabel(existing.modeLabel || 'Tùy chỉnh số lượng');
      setConfigIsActive(existing.isActiveForSpin);
      setConfigSlots({
        ca_sang: {
          enabled: existing.slots.ca_sang.enabled,
          total: existing.slots.ca_sang.total,
        },
        hanh_chinh: {
          enabled: existing.slots.hanh_chinh.enabled,
          total: existing.slots.hanh_chinh.total,
        },
        ca_chieu: {
          enabled: existing.slots.ca_chieu.enabled,
          total: existing.slots.ca_chieu.total,
        },
        do: {
          enabled: existing.slots.do.enabled,
          total: existing.slots.do.total,
        },
        may_man: {
          enabled: existing.slots.may_man.enabled,
          total: existing.slots.may_man.total,
        },
      });
    } else {
      const defaults = createDefaultWheelSlots();
      setConfigPresetId(WHEEL_MODE_PRESETS[0].id);
      setConfigModeLabel(WHEEL_MODE_PRESETS[0].label);
      setConfigIsActive(true);
      setConfigSlots({
        ca_sang: { enabled: defaults.ca_sang.enabled, total: defaults.ca_sang.total },
        hanh_chinh: {
          enabled: defaults.hanh_chinh.enabled,
          total: defaults.hanh_chinh.total,
        },
        ca_chieu: { enabled: defaults.ca_chieu.enabled, total: defaults.ca_chieu.total },
        do: { enabled: defaults.do.enabled, total: defaults.do.total },
        may_man: { enabled: defaults.may_man.enabled, total: defaults.may_man.total },
      });
    }
    setResetRemainingOnSave(false);
    setConfirmDeleteDate(null);
  }, [configDate, poolByDate]);

  useEffect(() => {
    return () => {
      if (spinTimeoutRef.current !== null) {
        window.clearTimeout(spinTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !spinning) {
        onClose();
      }
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [open, spinning, onClose]);

  const wheelEnabled = wheelSettings?.enabled === true;
  const selectedPool = poolByDate.get(selectedDate) || null;
  const configExistingPool = poolByDate.get(configDate) || null;

  const dateSpins = useMemo(() => {
    return wheelSpins.filter((s) => s.date === selectedDate);
  }, [wheelSpins, selectedDate]);

  const mySpinForDate = useMemo(() => {
    return (
      dateSpins.find(
        (s) =>
          s.staffUid === currentFirebaseUid ||
          (canonicalSelfUid && s.staffUid === canonicalSelfUid)
      ) || null
    );
  }, [dateSpins, currentFirebaseUid, canonicalSelfUid]);

  const myExistingOfficialOnDate = useMemo(() => {
    return (
      officialSchedules.find(
        (s) =>
          s.date === selectedDate &&
          (s.staffUid === currentFirebaseUid ||
            (canonicalSelfUid && s.staffUid === canonicalSelfUid))
      ) || null
    );
  }, [officialSchedules, selectedDate, currentFirebaseUid, canonicalSelfUid]);

  const liveSlices = useMemo(() => {
    if (!selectedPool) return [];
    return buildWheelSlices(selectedPool.slots, false);
  }, [selectedPool]);

  const displaySlices = frozenSlices ?? liveSlices;

  const totalRemainingForDate = useMemo(() => {
    if (!selectedPool) return 0;
    return WHEEL_SHIFT_ORDER.reduce((sum, code) => {
      const s = selectedPool.slots[code];
      return sum + (s.enabled ? s.remaining : 0);
    }, 0);
  }, [selectedPool]);

  const totalConfiguredForDate = useMemo(() => {
    if (!selectedPool) return 0;
    return WHEEL_SHIFT_ORDER.reduce((sum, code) => {
      const s = selectedPool.slots[code];
      return sum + (s.enabled ? s.total : 0);
    }, 0);
  }, [selectedPool]);

  const configTotalCount = useMemo(() => {
    return WHEEL_SHIFT_ORDER.reduce((sum, code) => {
      const s = configSlots[code];
      return sum + (s.enabled ? Math.max(0, s.total) : 0);
    }, 0);
  }, [configSlots]);

  const isCustomMode =
    configPresetId === 'custom' ||
    configSlots.may_man.enabled ||
    configModeLabel.trim().toLowerCase().includes('tùy chỉnh');

  const canPerformSpin = Boolean(
    canSpin &&
      wheelEnabled &&
      selectedPool &&
      selectedPool.isActiveForSpin &&
      !mySpinForDate &&
      !myExistingOfficialOnDate &&
      !selectedPool.spunUids.includes(currentFirebaseUid) &&
      totalRemainingForDate > 0 &&
      !firestoreAccessIssue &&
      !spinning
  );

  const handleToggleWheelEnabled = async () => {
    if (!isAdmin || togglingEnabled) return;
    setTogglingEnabled(true);
    const nextEnabled = !wheelEnabled;
    try {
      await saveScheduleWheelSettings({
        enabled: nextEnabled,
        activeDate: wheelSettings?.activeDate || selectedDate || todayYmd,
        modeLabel: wheelSettings?.modeLabel || 'Ngày thường (T2–T6)',
        memberUids: [currentFirebaseUid],
        updatedByName: currentStaffName,
      });
      onScheduleActivity?.(
        'update',
        'wheel_settings',
        nextEnabled
          ? 'Bật hiển thị Vòng quay xếp lịch cho nhân sự'
          : 'Tắt ẩn Vòng quay xếp lịch với nhân sự'
      );
      onNotify(
        'success',
        nextEnabled
          ? 'Đã bật Vòng quay xếp lịch cho toàn bộ nhân sự.'
          : 'Đã tắt ẩn Vòng quay xếp lịch với nhân sự (chỉ Quản trị nhìn thấy).'
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể cập nhật trạng thái vòng quay.'
      );
    } finally {
      setTogglingEnabled(false);
    }
  };

  const handleSetDefaultActiveDate = async (dateToSet: string) => {
    if (!isAdmin || togglingEnabled) return;
    setTogglingEnabled(true);
    try {
      const pool = poolByDate.get(dateToSet);
      await saveScheduleWheelSettings({
        enabled: wheelEnabled,
        activeDate: dateToSet,
        modeLabel: pool?.modeLabel || wheelSettings?.modeLabel || 'Tùy chỉnh số lượng',
        memberUids: [currentFirebaseUid],
        updatedByName: currentStaffName,
      });
      onNotify('success', `Đã đặt ngày ${formatViDate(dateToSet)} làm ngày quay mặc định.`);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể đặt ngày quay mặc định.'
      );
    } finally {
      setTogglingEnabled(false);
    }
  };

  const handleSavePoolConfig = async () => {
    if (!isAdmin || savingPool) return;
    if (configTotalCount <= 0) {
      onNotify('error', 'Vui lòng bật ít nhất 1 ô ca làm với số lượng tối thiểu 1.');
      return;
    }
    setSavingPool(true);
    try {
      await saveScheduleWheelPool({
        date: configDate,
        modeLabel: configModeLabel,
        isActiveForSpin: configIsActive,
        slots: configSlots,
        resetRemaining: resetRemainingOnSave,
        memberUids: [currentFirebaseUid],
        updatedByName: currentStaffName,
      });

      // Keep wheel_settings activeDate synchronized if empty
      if (!wheelSettings?.activeDate) {
        await saveScheduleWheelSettings({
          enabled: wheelEnabled,
          activeDate: configDate,
          modeLabel: configModeLabel,
          memberUids: [currentFirebaseUid],
          updatedByName: currentStaffName,
        });
      }

      onScheduleActivity?.(
        'update',
        configDate,
        `Cập nhật cấu hình ô quay ngày ${formatViDate(configDate)} (${configModeLabel})`
      );
      onNotify('success', `Đã lưu cấu hình vòng quay ngày ${formatViDate(configDate)}.`);
      setSelectedDate(configDate);
      setActiveTab('spin');
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể lưu cấu hình ngày quay.'
      );
    } finally {
      setSavingPool(false);
    }
  };

  const handleDeletePool = async (dateYmd: string) => {
    if (!isAdmin || deletingPool) return;
    setDeletingPool(true);
    try {
      await deleteScheduleWheelPool(dateYmd);
      onScheduleActivity?.(
        'delete',
        dateYmd,
        `Xóa cấu hình vòng quay ngày ${formatViDate(dateYmd)}`
      );
      onNotify('info', `Đã xóa cấu hình vòng quay ngày ${formatViDate(dateYmd)}.`);
      setConfirmDeleteDate(null);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xóa cấu hình ngày quay.'
      );
    } finally {
      setDeletingPool(false);
    }
  };

  const handleResetSpin = async (spin: ScheduleWheelSpin) => {
    if (!isAdmin || resettingSpinId) return;
    setResettingSpinId(spin.id);
    try {
      await resetWheelSpinAdmin(spin, true);
      onScheduleActivity?.(
        'delete',
        spin.id,
        `Đặt lại lượt quay ngày ${formatViDate(spin.date)} của ${spin.staffName}`
      );
      onNotify(
        'info',
        `Đã đặt lại lượt quay của ${spin.staffName} và hoàn lại 1 suất ${getWheelSlotMeta(spin.shiftType).shortLabel}.`
      );
      setConfirmResetSpinId(null);
      if (
        revealedResult &&
        revealedResult.date === spin.date &&
        spin.staffUid === currentFirebaseUid
      ) {
        setRevealedResult(null);
      }
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể đặt lại lượt quay.'
      );
    } finally {
      setResettingSpinId(null);
    }
  };

  const handleSpinNow = async () => {
    if (!canPerformSpin || !selectedPool) return;

    const preSpinSlices = buildWheelSlices(selectedPool.slots, false);
    if (preSpinSlices.length === 0) {
      onNotify('error', 'Không còn phần thưởng nào cho ngày này.');
      return;
    }

    setSpinning(true);
    setRevealedResult(null);
    setFrozenSlices(preSpinSlices);

    try {
      const result = await spinScheduleWheelTransaction({
        date: selectedDate,
        staffName: currentStaffName,
        department: currentDepartment,
      });

      const targetSlice =
        preSpinSlices.find((s) => s.code === result.wonShift) || preSpinSlices[0];
      const sliceWidth = targetSlice.endDeg - targetSlice.startDeg;
      const safeJitter =
        preSpinSlices.length > 1 ? (Math.random() - 0.5) * sliceWidth * 0.55 : 0;
      const landingAngle = targetSlice.midDeg + safeJitter;
      const targetMod = (360 - ((landingAngle % 360) + 360) % 360) % 360;
      const currentMod = ((wheelRotation % 360) + 360) % 360;
      const delta = (targetMod - currentMod + 360) % 360;

      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      const nextRotation = wheelRotation + 360 * 6 + delta;
      setWheelRotation(nextRotation);

      const finishReveal = () => {
        setSpinning(false);
        setFrozenSlices(null);
        setRevealedResult({ date: selectedDate, shiftType: result.wonShift });
        const meta = getWheelSlotMeta(result.wonShift);
        onScheduleActivity?.(
          'create',
          result.scheduleId,
          `Quay vòng quay ngày ${formatViDate(selectedDate)} trúng ${meta.label}`
        );
        onNotify(
          'success',
          result.wonShift === 'may_man'
            ? `Chúc mừng! Bạn quay trúng phần thưởng "${meta.label}" ngày ${formatViDate(selectedDate)}!`
            : `Quay trúng "${meta.label}" ngày ${formatViDate(selectedDate)} — đã ghi nhận vào Lịch tuần chính thức.`
        );
      };

      if (prefersReducedMotion) {
        finishReveal();
      } else {
        spinTimeoutRef.current = window.setTimeout(finishReveal, SPIN_ANIMATION_MS);
      }
    } catch (err) {
      setSpinning(false);
      setFrozenSlices(null);
      onNotify(
        'error',
        formatScheduleFirestoreError(err, 'Không thể thực hiện quay xếp lịch')
      );
    }
  };

  if (!open) return null;

  const displayedResult =
    revealedResult && revealedResult.date === selectedDate
      ? revealedResult.shiftType
      : !spinning && mySpinForDate
        ? mySpinForDate.shiftType
        : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget && !spinning) {
          onClose();
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="shift-wheel-modal-title"
    >
      <div className="bg-white border border-slate-200 rounded-2xl shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Modal Header */}
        <div className="px-4 sm:px-6 py-4 border-b border-slate-200 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 shrink-0">
          <div className="flex items-start gap-3">
            <div className="h-10 w-10 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0">
              <ShiftWheelIcon className="h-5 w-5" />
            </div>
            <div>
              <h2
                id="shift-wheel-modal-title"
                className="text-base sm:text-lg font-bold text-slate-900 leading-snug"
              >
                Vòng quay xếp lịch làm việc
              </h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Chọn ngày quay theo chế độ đã cài sẵn — kết quả được ghi thẳng vào Lịch tuần chính thức.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {isAdmin && (
              <button
                type="button"
                disabled={togglingEnabled || spinning}
                onClick={() => void handleToggleWheelEnabled()}
                className={`min-h-[36px] px-3 py-1.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors disabled:opacity-50 ${
                  wheelEnabled
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100'
                    : 'bg-slate-100 border-slate-300 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {wheelEnabled ? (
                  <>
                    <Eye className="h-3.5 w-3.5 text-emerald-600" />
                    <span>Đang bật (Hiển thị NV)</span>
                  </>
                ) : (
                  <>
                    <EyeOff className="h-3.5 w-3.5 text-slate-500" />
                    <span>Đang tắt (Ẩn với NV)</span>
                  </>
                )}
              </button>
            )}

            <button
              type="button"
              disabled={spinning}
              onClick={onClose}
              className="h-9 w-9 rounded-lg border border-slate-200 bg-white text-slate-500 hover:text-slate-800 hover:bg-slate-100 disabled:opacity-40 flex items-center justify-center shrink-0"
              aria-label="Đóng cửa sổ vòng quay"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Admin Mode Switch Bar */}
        {isAdmin && (
          <div className="px-4 sm:px-6 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="inline-flex p-1 rounded-xl bg-slate-100 border border-slate-200 gap-1">
              <button
                type="button"
                disabled={spinning}
                onClick={() => setActiveTab('spin')}
                className={`min-h-[34px] px-3 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all ${
                  activeTab === 'spin'
                    ? 'bg-white text-blue-700 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <RotateCw className="h-3.5 w-3.5" />
                <span>Quay &amp; Xác suất</span>
              </button>
              <button
                type="button"
                disabled={spinning}
                onClick={() => {
                  setConfigDate(selectedDate);
                  setActiveTab('config');
                }}
                className={`min-h-[34px] px-3 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all ${
                  activeTab === 'config'
                    ? 'bg-white text-blue-700 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Settings2 className="h-3.5 w-3.5" />
                <span>Cài đặt ô quay &amp; Số lượng</span>
              </button>
            </div>

            {!wheelEnabled && (
              <span className="text-xs text-amber-700 font-medium inline-flex items-center gap-1.5">
                <EyeOff className="h-3.5 w-3.5 shrink-0" />
                <span>Vòng quay đang tắt ẩn — nhân sự chưa nhìn thấy nút này.</span>
              </span>
            )}
          </div>
        )}

        {/* Modal Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
          {activeTab === 'spin' ? (
            <>
              {/* Date Selection Bar */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                    <Calendar className="h-4 w-4 text-blue-600 shrink-0" />
                    <span>Chọn ngày quay tương ứng chế độ cài sẵn</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="wheel-spin-date-input"
                      className="text-xs text-slate-500 whitespace-nowrap"
                    >
                      Chọn ngày khác:
                    </label>
                    <input
                      id="wheel-spin-date-input"
                      type="date"
                      disabled={spinning}
                      value={selectedDate}
                      onChange={(e) => {
                        if (e.target.value) {
                          userPickedDateRef.current = true;
                          setSelectedDate(e.target.value);
                          setRevealedResult(null);
                        }
                      }}
                      className="min-h-[34px] px-2.5 py-1 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-800"
                    />
                  </div>
                </div>

                {wheelPools.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {wheelPools.map((pool) => {
                      const active = pool.date === selectedDate;
                      const rem = WHEEL_SHIFT_ORDER.reduce(
                        (sum, c) => sum + (pool.slots[c].enabled ? pool.slots[c].remaining : 0),
                        0
                      );
                      const isSpunByMe =
                        pool.spunUids.includes(currentFirebaseUid) ||
                        wheelSpins.some(
                          (sp) =>
                            sp.date === pool.date &&
                            (sp.staffUid === currentFirebaseUid ||
                              (canonicalSelfUid && sp.staffUid === canonicalSelfUid))
                        );

                      return (
                        <button
                          key={pool.date}
                          type="button"
                          disabled={spinning}
                          onClick={() => {
                            userPickedDateRef.current = true;
                            setSelectedDate(pool.date);
                            setRevealedResult(null);
                          }}
                          className={`min-h-[36px] px-3 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-2 whitespace-nowrap shrink-0 transition-all ${
                            active
                              ? 'bg-blue-600 border-blue-600 text-white shadow-xs'
                              : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          <span className="font-semibold tabular-nums">
                            {formatViDate(pool.date)}
                          </span>
                          <span
                            className={`text-[11px] px-1.5 py-0.5 rounded tabular-nums ${
                              active
                                ? 'bg-blue-500/80 text-white'
                                : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {pool.modeLabel} · Còn {rem}
                          </span>
                          {!pool.isActiveForSpin && (
                            <Lock className="h-3 w-3 opacity-80 shrink-0" />
                          )}
                          {isSpunByMe && (
                            <CheckCircle2
                              className={`h-3.5 w-3.5 shrink-0 ${
                                active ? 'text-emerald-200' : 'text-emerald-600'
                              }`}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-slate-600">
                    Chưa có ngày quay nào được cấu hình sẵn.{' '}
                    {isAdmin
                      ? 'Hãy chuyển sang tab "Cài đặt ô quay & Số lượng" để tạo ngày quay.'
                      : 'Vui lòng chờ Quản trị viên mở ngày quay.'}
                  </p>
                )}
              </div>

              {/* Status Alerts */}
              {!wheelEnabled && isAdmin && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
                  <div className="flex items-center gap-2">
                    <EyeOff className="h-4 w-4 text-amber-600 shrink-0" />
                    <span>
                      Vòng quay hiện đang <strong>tắt ẩn</strong> với nhân sự. Bạn cần bật công tắc ở góc trên để nhân sự có thể vào quay.
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={togglingEnabled}
                    onClick={() => void handleToggleWheelEnabled()}
                    className="min-h-[32px] px-3 py-1 rounded-lg bg-amber-600 text-white font-semibold hover:bg-amber-700 whitespace-nowrap shrink-0"
                  >
                    Kích hoạt ngay
                  </button>
                </div>
              )}

              {!selectedPool ? (
                <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-3">
                  <div className="h-12 w-12 rounded-xl bg-slate-100 text-slate-500 flex items-center justify-center mx-auto">
                    <Calendar className="h-6 w-6" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm font-bold text-slate-900">
                      Ngày {formatViDate(selectedDate)} chưa có cấu hình vòng quay
                    </p>
                    <p className="text-xs text-slate-600 max-w-md mx-auto">
                      {isAdmin
                        ? 'Bạn có thể cài chế độ ô quay và số lượng từng ca cho ngày này ngay bây giờ.'
                        : 'Quản trị viên chưa mở danh sách ô quay cho ngày bạn chọn. Vui lòng chọn ngày khác ở thanh phía trên.'}
                    </p>
                  </div>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => {
                        setConfigDate(selectedDate);
                        setActiveTab('config');
                      }}
                      className="min-h-[38px] px-4 py-2 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <Settings2 className="h-4 w-4" />
                      <span>Cài đặt ô quay ngày {formatViDate(selectedDate)}</span>
                    </button>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                  {/* Left: Proportional Spin Wheel */}
                  <div className="lg:col-span-6 bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col items-center space-y-4">
                    <div className="w-full flex items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-slate-700">
                        Chế độ:{' '}
                        <span className="text-blue-700">{selectedPool.modeLabel}</span>
                      </span>
                      <span className="text-slate-600 tabular-nums">
                        Còn lại: <strong>{totalRemainingForDate}</strong> /{' '}
                        {totalConfiguredForDate} lượt
                      </span>
                    </div>

                    {/* Wheel Container */}
                    <div className="relative w-[280px] h-[280px] sm:w-[320px] sm:h-[320px] flex items-center justify-center select-none">
                      {/* Top Pointer */}
                      <div
                        className="absolute -top-1.5 left-1/2 -translate-x-1/2 z-20 pointer-events-none"
                        aria-hidden="true"
                      >
                        <svg width="28" height="24" viewBox="0 0 28 24">
                          <polygon
                            points="14,23 2,2 26,2"
                            fill="#EF4444"
                            stroke="#FFFFFF"
                            strokeWidth="2.5"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </div>

                      {/* Rotating Wheel SVG */}
                      <div
                        className="w-full h-full"
                        style={{
                          transform: `rotate(${wheelRotation}deg)`,
                          transition: spinning
                            ? `transform ${SPIN_ANIMATION_MS}ms cubic-bezier(0.12, 0.85, 0.18, 1)`
                            : 'none',
                        }}
                      >
                        <svg
                          viewBox="0 0 320 320"
                          className="w-full h-full drop-shadow-sm"
                          role="img"
                          aria-label="Vòng quay xếp lịch làm việc"
                        >
                          <circle
                            cx={WHEEL_CENTER}
                            cy={WHEEL_CENTER}
                            r={WHEEL_RADIUS + 8}
                            fill="#F8FAFC"
                            stroke="#CBD5E1"
                            strokeWidth="3"
                          />

                          {displaySlices.length === 0 ? (
                            <g>
                              <circle
                                cx={WHEEL_CENTER}
                                cy={WHEEL_CENTER}
                                r={WHEEL_RADIUS}
                                fill="#E2E8F0"
                              />
                              <text
                                x={WHEEL_CENTER}
                                y={WHEEL_CENTER}
                                textAnchor="middle"
                                dominantBaseline="middle"
                                fill="#475569"
                                fontSize="14"
                                fontWeight="600"
                              >
                                Đã hết lượt quay
                              </text>
                            </g>
                          ) : displaySlices.length === 1 ? (
                            <g>
                              <circle
                                cx={WHEEL_CENTER}
                                cy={WHEEL_CENTER}
                                r={WHEEL_RADIUS}
                                fill={displaySlices[0].color}
                                stroke="#FFFFFF"
                                strokeWidth="2.5"
                              />
                              <text
                                x={WHEEL_CENTER}
                                y={WHEEL_CENTER - 64}
                                textAnchor="middle"
                                dominantBaseline="middle"
                                fill="#FFFFFF"
                                fontSize="16"
                                fontWeight="700"
                              >
                                {displaySlices[0].shortLabel} (100%)
                              </text>
                            </g>
                          ) : (
                            displaySlices.map((slice) => {
                              const d = describeSectorPath(
                                WHEEL_CENTER,
                                WHEEL_CENTER,
                                WHEEL_RADIUS,
                                slice.startDeg,
                                slice.endDeg
                              );
                              const span = slice.endDeg - slice.startDeg;
                              const labelRadius = span < 35 ? 100 : 88;
                              const labelPos = polarToCartesian(
                                WHEEL_CENTER,
                                WHEEL_CENTER,
                                labelRadius,
                                slice.midDeg
                              );
                              return (
                                <g key={slice.code}>
                                  <path
                                    d={d}
                                    fill={slice.color}
                                    stroke="#FFFFFF"
                                    strokeWidth="2.5"
                                    strokeLinejoin="round"
                                  />
                                  {span >= 18 && (
                                    <text
                                      x={labelPos.x}
                                      y={labelPos.y}
                                      textAnchor="middle"
                                      dominantBaseline="middle"
                                      fill="#FFFFFF"
                                      fontSize={span < 35 ? '11' : '13'}
                                      fontWeight="700"
                                      transform={`rotate(${slice.midDeg}, ${labelPos.x}, ${labelPos.y})`}
                                    >
                                      {slice.shortLabel}
                                    </text>
                                  )}
                                </g>
                              );
                            })
                          )}

                          {/* Outer Pegs */}
                          {Array.from({ length: 12 }).map((_, idx) => {
                            const p = polarToCartesian(
                              WHEEL_CENTER,
                              WHEEL_CENTER,
                              WHEEL_RADIUS + 4,
                              idx * 30
                            );
                            return (
                              <circle
                                key={idx}
                                cx={p.x}
                                cy={p.y}
                                r="2.5"
                                fill="#94A3B8"
                              />
                            );
                          })}

                          {/* Center Hub */}
                          <circle
                            cx={WHEEL_CENTER}
                            cy={WHEEL_CENTER}
                            r="24"
                            fill="#FFFFFF"
                            stroke="#CBD5E1"
                            strokeWidth="3"
                          />
                          <circle cx={WHEEL_CENTER} cy={WHEEL_CENTER} r="9" fill="#2563EB" />
                        </svg>
                      </div>
                    </div>

                    {/* Spin Result Card or Action CTA */}
                    {displayedResult ? (
                      <div className="w-full bg-emerald-50 border border-emerald-200 rounded-xl p-3.5 space-y-2.5 text-center">
                        <div className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-800">
                          {displayedResult === 'may_man' ? (
                            <Sparkles className="h-4 w-4 text-emerald-600 shrink-0" />
                          ) : (
                            <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                          )}
                          <span>
                            {displayedResult === 'may_man'
                              ? `Chúc mừng kết quả quay ngày ${formatViDate(selectedDate)}`
                              : `Đã ghi nhận kết quả quay ngày ${formatViDate(selectedDate)}`}
                          </span>
                        </div>
                        <div className="text-base font-bold text-slate-900">
                          {displayedResult === 'may_man'
                            ? 'Phần thưởng May mắn'
                            : getShiftMeta(displayedResult).label}
                          {displayedResult !== 'may_man' &&
                            !getShiftMeta(displayedResult).isOffDay && (
                              <span className="ml-2 text-xs font-semibold text-slate-600 tabular-nums">
                                ({getShiftMeta(displayedResult).startTime}–
                                {getShiftMeta(displayedResult).endTime})
                              </span>
                            )}
                        </div>
                        <p className="text-xs text-emerald-800">
                          {displayedResult === 'may_man'
                            ? 'Bạn đã quay trúng ô May mắn! Kết quả đã được lưu vào lịch sử quay thưởng.'
                            : 'Ca làm việc đã được cập nhật tự động vào bảng Tổng hợp & Lịch tuần chính thức.'}
                        </p>
                        {displayedResult !== 'may_man' && onNavigateToWeek && (
                          <button
                            type="button"
                            onClick={() => {
                              onNavigateToWeek(selectedDate);
                              onClose();
                            }}
                            className="min-h-[34px] px-3.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 whitespace-nowrap"
                          >
                            Xem trên Lịch tuần chính thức
                          </button>
                        )}
                      </div>
                    ) : myExistingOfficialOnDate && !spinning ? (
                      <div className="w-full bg-amber-50 border border-amber-200 rounded-xl p-3.5 text-xs text-amber-900 space-y-1 text-center">
                        <p className="font-bold">
                          Bạn đã có lịch ngày {formatViDate(selectedDate)}:{' '}
                          {getShiftMeta(myExistingOfficialOnDate.shiftType).label}
                        </p>
                        <p className="text-amber-800">
                          Không cần quay thêm cho ngày đã được xếp lịch chính thức.
                        </p>
                      </div>
                    ) : (
                      <div className="w-full flex flex-col items-center gap-2">
                        <button
                          type="button"
                          disabled={!canPerformSpin}
                          onClick={() => void handleSpinNow()}
                          className="w-full sm:w-auto min-h-[44px] px-7 py-2.5 rounded-xl bg-blue-600 text-white text-sm font-bold hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2 whitespace-nowrap shadow-xs transition-colors"
                        >
                          <RotateCw
                            className={`h-4 w-4 ${spinning ? 'animate-spin' : ''}`}
                          />
                          <span>
                            {spinning
                              ? 'Đang quay xác suất...'
                              : firestoreAccessIssue
                                ? 'Chưa đồng bộ quyền quay'
                                : !wheelEnabled
                                  ? 'Vòng quay đang tắt'
                                  : !selectedPool.isActiveForSpin
                                    ? 'Ngày quay đang khóa'
                                    : totalRemainingForDate <= 0
                                      ? 'Đã hết lượt phần thưởng'
                                      : !canSpin
                                        ? 'Tài khoản chỉ xem'
                                        : `Quay xếp lịch (${formatViDate(selectedDate)})`}
                          </span>
                        </button>

                        {firestoreAccessIssue && (
                          <div className="w-full flex flex-col items-center gap-2 text-center">
                            <p className="text-xs text-rose-700 flex items-center justify-center gap-1">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                              <span>{firestoreAccessIssue}</span>
                            </p>
                            <div className="flex flex-wrap items-center justify-center gap-2">
                              {onReconnectGoogle && (
                                <button
                                  type="button"
                                  onClick={() => void onReconnectGoogle()}
                                  className="min-h-[32px] px-3 py-1 rounded-lg bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700 inline-flex items-center gap-1.5 whitespace-nowrap"
                                >
                                  <RefreshCw className="h-3 w-3" />
                                  <span>Kết nối lại đúng Google</span>
                                </button>
                              )}
                              {!onReconnectGoogle && onSyncFirestoreAccess && (
                                <button
                                  type="button"
                                  disabled={syncingFirestoreAccess}
                                  onClick={() => void onSyncFirestoreAccess()}
                                  className="min-h-[32px] px-3 py-1 rounded-lg bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
                                >
                                  <RefreshCw
                                    className={`h-3 w-3 ${syncingFirestoreAccess ? 'animate-spin' : ''}`}
                                  />
                                  <span>Đồng bộ phân quyền ngay</span>
                                </button>
                              )}
                              {!onReconnectGoogle && onRecheckFirestoreAccess && (
                                <button
                                  type="button"
                                  disabled={recheckingFirestoreAccess}
                                  onClick={() => void onRecheckFirestoreAccess()}
                                  className="min-h-[32px] px-3 py-1 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
                                >
                                  <RefreshCw
                                    className={`h-3 w-3 ${recheckingFirestoreAccess ? 'animate-spin' : ''}`}
                                  />
                                  <span>Kiểm tra lại đồng bộ</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Right: Odds Breakdown & Spin History */}
                  <div className="lg:col-span-6 space-y-4">
                    <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900">
                          Cơ cấu ô quay &amp; Xác suất ngày {formatViDate(selectedDate)}
                        </h3>
                        <span
                          className={`px-2 py-0.5 rounded-md text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap ${
                            selectedPool.isActiveForSpin
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : 'bg-slate-100 text-slate-600 border border-slate-200'
                          }`}
                        >
                          {selectedPool.isActiveForSpin ? (
                            <>
                              <Unlock className="h-3 w-3" />
                              <span>Đang mở</span>
                            </>
                          ) : (
                            <>
                              <Lock className="h-3 w-3" />
                              <span>Đang khóa</span>
                            </>
                          )}
                        </span>
                      </div>

                      <div className="space-y-2.5">
                        {WHEEL_SHIFT_ORDER.filter(
                          (code) =>
                            code !== 'may_man' || selectedPool.slots.may_man.enabled
                        ).map((code) => {
                          const meta = getWheelSlotMeta(code);
                          const slot = selectedPool.slots[code];
                          const pct =
                            slot.enabled && totalRemainingForDate > 0
                              ? (slot.remaining / totalRemainingForDate) * 100
                              : 0;

                          return (
                            <div
                              key={code}
                              className={`p-3 rounded-xl border transition-opacity ${
                                slot.enabled
                                  ? 'bg-slate-50/70 border-slate-200'
                                  : 'bg-slate-50/40 border-slate-200/70 opacity-60'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span
                                    className="h-3 w-3 rounded-full shrink-0"
                                    style={{ backgroundColor: WHEEL_SLICE_COLORS[code] }}
                                    aria-hidden="true"
                                  />
                                  <span className="font-bold text-slate-900 truncate">
                                    {meta.label}
                                  </span>
                                  {meta.code === 'may_man' ? (
                                    <span className="text-[11px] text-emerald-700 font-medium whitespace-nowrap">
                                      {meta.subLabel}
                                    </span>
                                  ) : (
                                    meta.code !== 'do' && (
                                      <span className="text-[11px] text-slate-500 tabular-nums whitespace-nowrap">
                                        {meta.subLabel}
                                      </span>
                                    )
                                  )}
                                </div>

                                <div className="flex items-center gap-2.5 shrink-0 tabular-nums">
                                  {slot.enabled ? (
                                    <>
                                      <span className="text-slate-600">
                                        Còn{' '}
                                        <strong className="text-slate-900">
                                          {slot.remaining}
                                        </strong>
                                        /{slot.total}
                                      </span>
                                      <span className="px-2 py-0.5 rounded bg-white border border-slate-200 font-bold text-slate-800 min-w-[52px] text-right">
                                        {pct.toFixed(1)}%
                                      </span>
                                    </>
                                  ) : (
                                    <span className="text-[11px] font-medium text-slate-500">
                                      Tắt ô này
                                    </span>
                                  )}
                                </div>
                              </div>

                              {slot.enabled && (
                                <div className="mt-2 h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
                                  <div
                                    className="h-full rounded-full transition-all duration-300"
                                    style={{
                                      width: `${Math.min(100, pct)}%`,
                                      backgroundColor: WHEEL_SLICE_COLORS[code],
                                    }}
                                  />
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Spin Log for Selected Date */}
                    <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900">
                          {canManage
                            ? `Kết quả quay ngày ${formatViDate(selectedDate)} (${dateSpins.length})`
                            : `Lượt quay của bạn ngày ${formatViDate(selectedDate)}`}
                        </h3>
                      </div>

                      {dateSpins.length === 0 ? (
                        <p className="text-xs text-slate-500 py-3 text-center">
                          Chưa có lượt quay nào được ghi nhận cho ngày này.
                        </p>
                      ) : (
                        <div className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
                          {dateSpins.map((sp) => {
                            const meta = getWheelSlotMeta(sp.shiftType);
                            const isConfirming = confirmResetSpinId === sp.id;
                            return (
                              <div
                                key={sp.id}
                                className="py-2.5 flex items-center justify-between gap-3 text-xs"
                              >
                                <div className="min-w-0">
                                  <p className="font-semibold text-slate-900 truncate">
                                    {sp.staffName}
                                  </p>
                                  <p className="text-[11px] text-slate-500 inline-flex items-center gap-1 mt-0.5">
                                    <Clock className="h-3 w-3" />
                                    <span>{formatRegisteredTimestamp(sp.createdAt)}</span>
                                  </p>
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  <span
                                    className={`px-2 py-0.5 rounded-md border text-[11px] font-bold whitespace-nowrap ${meta.cardBgClass} ${meta.cardBorderClass} ${meta.cardTextClass}`}
                                  >
                                    {meta.shortLabel}
                                  </span>

                                  {isAdmin &&
                                    (isConfirming ? (
                                      <div className="flex items-center gap-1">
                                        <button
                                          type="button"
                                          disabled={resettingSpinId === sp.id}
                                          onClick={() => void handleResetSpin(sp)}
                                          className="px-2 py-1 rounded bg-rose-600 text-white text-[11px] font-semibold hover:bg-rose-700 whitespace-nowrap"
                                        >
                                          Xác nhận hủy
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirmResetSpinId(null)}
                                          className="px-2 py-1 rounded border border-slate-300 text-slate-600 text-[11px] hover:bg-slate-50"
                                        >
                                          Hủy
                                        </button>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmResetSpinId(sp.id)}
                                        className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50"
                                        title="Đặt lại lượt quay & xóa ca vòng quay"
                                      >
                                        <RotateCcw className="h-3.5 w-3.5" />
                                      </button>
                                    ))}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </>
          ) : (
            /* Admin Configuration Tab */
            <div className="space-y-5">
              {/* Step 1: Pick Target Date & Active Settings */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">
                      1. Chọn ngày áp dụng cấu hình vòng quay
                    </h3>
                    <p className="text-xs text-slate-600">
                      Mỗi ngày có thể cài một chế độ ô quay và số lượng phần thưởng riêng.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="date"
                      value={configDate}
                      onChange={(e) => e.target.value && setConfigDate(e.target.value)}
                      className="min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-800"
                    />
                    <button
                      type="button"
                      disabled={togglingEnabled}
                      onClick={() => void handleSetDefaultActiveDate(configDate)}
                      className="min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                    >
                      {wheelSettings?.activeDate === configDate
                        ? 'Đang là ngày mặc định'
                        : 'Đặt làm ngày mặc định'}
                    </button>
                  </div>
                </div>

                {/* Quick current week day pills */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-500 mr-1">
                    Tuần đang xem:
                  </span>
                  {weekDays.map((wd) => {
                    const hasPool = poolByDate.has(wd.ymd);
                    const active = configDate === wd.ymd;
                    return (
                      <button
                        key={wd.ymd}
                        type="button"
                        onClick={() => setConfigDate(wd.ymd)}
                        className={`min-h-[30px] px-2.5 py-1 rounded-lg border text-xs font-medium inline-flex items-center gap-1 whitespace-nowrap tabular-nums ${
                          active
                            ? 'bg-blue-600 border-blue-600 text-white font-semibold'
                            : hasPool
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                              : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        <span>
                          {wd.weekday} {wd.ddMm}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Step 2: Mode Preset & Open Status */}
              <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">
                      2. Chế độ ô quay &amp; Trạng thái mở lượt
                    </h3>
                    <p className="text-xs text-slate-600">
                      Chọn nhanh chế độ mẫu hoặc tự chỉnh tên chế độ cho ngày{' '}
                      <strong>{formatViDate(configDate)}</strong>.
                    </p>
                  </div>

                  <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-800 cursor-pointer select-none whitespace-nowrap">
                    <input
                      type="checkbox"
                      checked={configIsActive}
                      onChange={(e) => setConfigIsActive(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span>Cho phép nhân sự quay ngày này</span>
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  {WHEEL_MODE_PRESETS.map((preset) => {
                    const selected =
                      configPresetId === preset.id ||
                      configModeLabel === preset.label;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          setConfigPresetId(preset.id);
                          setConfigModeLabel(preset.label);
                          setConfigSlots({
                            ca_sang: { ...preset.slots.ca_sang },
                            hanh_chinh: { ...preset.slots.hanh_chinh },
                            ca_chieu: { ...preset.slots.ca_chieu },
                            do: { ...preset.slots.do },
                            may_man: { ...preset.slots.may_man },
                          });
                        }}
                        className={`p-3 rounded-xl border text-left transition-all space-y-1 ${
                          selected
                            ? 'bg-blue-50 border-blue-400 ring-1 ring-blue-400'
                            : 'bg-white border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <p className="text-xs font-bold text-slate-900">{preset.label}</p>
                        <p className="text-[11px] text-slate-600 leading-relaxed">
                          {preset.description}
                        </p>
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <label
                    htmlFor="wheel-mode-label-input"
                    className="text-xs font-semibold text-slate-700 whitespace-nowrap"
                  >
                    Tên chế độ hiển thị:
                  </label>
                  <input
                    id="wheel-mode-label-input"
                    type="text"
                    maxLength={80}
                    value={configModeLabel}
                    onChange={(e) => setConfigModeLabel(e.target.value)}
                    placeholder="VD: Ngày thường (T2–T6)"
                    className="flex-1 min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-900"
                  />
                </div>
              </div>

              {/* Step 3: Slot Quantities & Live Probability Preview */}
              <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">
                      3. Cài đặt số lượng &amp; xác suất từng phần thưởng
                    </h3>
                    <p className="text-xs text-slate-600">
                      Xác suất trúng từng ô = Số lượng ô đó / Tổng số phần thưởng đang bật.
                    </p>
                  </div>
                  <span className="px-2.5 py-1 rounded-lg bg-slate-100 text-xs font-bold text-slate-800 tabular-nums">
                    Tổng phần thưởng: {configTotalCount} lượt
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {WHEEL_SHIFT_ORDER.filter(
                    (code) => code !== 'may_man' || isCustomMode
                  ).map((code) => {
                    const meta = getWheelSlotMeta(code);
                    const slot = configSlots[code];
                    const existingSlot = configExistingPool?.slots[code];
                    const usedCount = existingSlot
                      ? Math.max(0, existingSlot.total - existingSlot.remaining)
                      : 0;
                    const pct =
                      slot.enabled && configTotalCount > 0
                        ? (slot.total / configTotalCount) * 100
                        : 0;
                    const isLuckyCard = code === 'may_man';

                    return (
                      <div
                        key={code}
                        className={`p-3.5 rounded-xl border space-y-3 ${
                          isLuckyCard ? 'sm:col-span-2 ' : ''
                        }${
                          slot.enabled
                            ? isLuckyCard
                              ? 'bg-emerald-50/50 border-emerald-300'
                              : 'bg-white border-slate-200'
                            : 'bg-slate-50 border-slate-200 opacity-75'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className="h-3.5 w-3.5 rounded-full shrink-0"
                              style={{ backgroundColor: WHEEL_SLICE_COLORS[code] }}
                            />
                            <div>
                              <div className="flex items-center gap-1.5">
                                <p className="text-xs font-bold text-slate-900">
                                  {meta.label}
                                </p>
                                {isLuckyCard && (
                                  <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                                    Chế độ tùy chỉnh
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] text-slate-500 tabular-nums">
                                {isLuckyCard
                                  ? 'Ô phần thưởng đặc biệt (lưu lịch sử quay, không ghi ca vào lịch tuần)'
                                  : meta.subLabel}
                              </p>
                            </div>
                          </div>

                          <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={slot.enabled}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setConfigSlots((prev) => ({
                                  ...prev,
                                  [code]: {
                                    enabled: checked,
                                    total:
                                      checked && prev[code].total === 0
                                        ? 1
                                        : checked
                                          ? prev[code].total
                                          : 0,
                                  },
                                }));
                              }}
                              className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                            />
                            <span>Bật</span>
                          </label>
                        </div>

                        <div className="flex items-center justify-between gap-3">
                          <label className="flex items-center gap-2 text-xs text-slate-700">
                            <span>Số lượng:</span>
                            <input
                              type="number"
                              min={0}
                              max={100}
                              disabled={!slot.enabled}
                              value={slot.total}
                              onChange={(e) => {
                                const val = Math.max(
                                  0,
                                  Math.min(100, Math.floor(Number(e.target.value) || 0))
                                );
                                setConfigSlots((prev) => ({
                                  ...prev,
                                  [code]: { ...prev[code], total: val },
                                }));
                              }}
                              className="w-20 min-h-[34px] px-2.5 py-1 rounded-lg border border-slate-300 text-xs font-bold text-slate-900 tabular-nums disabled:bg-slate-100"
                            />
                          </label>

                          <div className="text-right text-xs tabular-nums">
                            <span className="font-bold text-blue-700">
                              {pct.toFixed(1)}%
                            </span>
                            {usedCount > 0 && !resetRemainingOnSave && (
                              <p className="text-[11px] text-slate-500">
                                Đã quay: {usedCount}
                              </p>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {!isCustomMode && (
                  <p className="text-[11px] text-slate-500">
                    Mẹo: Chọn chế độ <strong>Tùy chỉnh số lượng</strong> ở mục 2 để mở thêm ô phần thưởng <strong>May mắn</strong>.
                  </p>
                )}

                {configExistingPool && configExistingPool.spunUids.length > 0 && (
                  <label className="flex items-center gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={resetRemainingOnSave}
                      onChange={(e) => setResetRemainingOnSave(e.target.checked)}
                      className="rounded border-amber-400 text-amber-600 focus:ring-amber-500"
                    />
                    <span>
                      Đặt lại danh sách đã quay ({configExistingPool.spunUids.length} người) và khôi phục số lượng còn lại về đúng số lượng mới
                    </span>
                  </label>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
                  <div>
                    {configExistingPool &&
                      (confirmDeleteDate === configDate ? (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={deletingPool}
                            onClick={() => void handleDeletePool(configDate)}
                            className="min-h-[36px] px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-semibold hover:bg-rose-700 whitespace-nowrap"
                          >
                            {deletingPool ? 'Đang xóa...' : 'Xác nhận xóa ngày quay'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteDate(null)}
                            className="min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            Hủy
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteDate(configDate)}
                          className="min-h-[36px] px-3 py-1.5 rounded-lg border border-rose-200 text-rose-700 bg-rose-50/70 hover:bg-rose-100 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Xóa ngày {formatViDate(configDate)}</span>
                        </button>
                      ))}
                  </div>

                  <button
                    type="button"
                    disabled={savingPool}
                    onClick={() => void handleSavePoolConfig()}
                    className="min-h-[40px] px-5 py-2 rounded-xl bg-blue-600 text-white text-xs sm:text-sm font-bold hover:bg-blue-700 disabled:opacity-50 inline-flex items-center gap-2 whitespace-nowrap"
                  >
                    <span>
                      {savingPool
                        ? 'Đang lưu...'
                        : `Lưu cấu hình ngày ${formatViDate(configDate)}`}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
