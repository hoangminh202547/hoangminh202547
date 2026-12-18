import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Edit3,
  Gift,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  UserCheck,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { exportLuckyWheelResultsToExcel } from '../../lib/excel';
import {
  LUCKY_WHEEL_COLORS,
  createLuckyWheelTopicLocal,
  deleteLuckyWheelResultLocal,
  deleteLuckyWheelTopicLocal,
  loadLuckyWheelState,
  resetLuckyWheelTopicStockLocal,
  spinLuckyWheelLocal,
  updateLuckyWheelTopicLocal,
} from '../../lib/luckyWheelStorage';
import { formatViDateTime } from '../../lib/scheduleMeta';
import type {
  ActivityAction,
  AuthorizedEmail,
  LuckyWheelPrize,
  LuckyWheelResult,
  LuckyWheelTopic,
  ToastMessage,
  UserRole,
} from '../../types';

interface LuckyWheelTabProps {
  user: {
    uid: string;
    email: string;
    displayName: string;
  };
  userRole: UserRole;
  members: AuthorizedEmail[];
  canDeleteResults: boolean;
  canExport: boolean;
  onNotify: (type: ToastMessage['type'], message: string) => void;
  onLogActivity?: (action: ActivityAction, targetId: string, summary: string) => void;
}

interface DraftPrizeRow {
  id: string;
  name: string;
  quantity: number;
  remaining: number;
  color: string;
}

const SPIN_DURATION_MS = 4200;

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function buildWedgePath(
  cx: number,
  cy: number,
  r: number,
  startAngle: number,
  endAngle: number
): string {
  const start = polarToCartesian(cx, cy, r, endAngle);
  const end = polarToCartesian(cx, cy, r, startAngle);
  const largeArc = endAngle - startAngle <= 180 ? '0' : '1';
  return `M ${cx} ${cy} L ${start.x} ${start.y} A ${r} ${r} 0 ${largeArc} 0 ${end.x} ${end.y} Z`;
}

function truncateSliceLabel(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(4, maxLen - 1))}…`;
}

function playWinChime() {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = [523.25, 659.25, 783.99, 1046.5];
    const now = ctx.currentTime;
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now + idx * 0.08);
      gain.gain.setValueAtTime(0.001, now + idx * 0.08);
      gain.gain.exponentialRampToValueAtTime(0.11, now + idx * 0.08 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.08 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.08);
      osc.stop(now + idx * 0.08 + 0.3);
    });
    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 1000);
  } catch {
    // Ignore audio context blocked errors
  }
}

function playSpinStartTick() {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.09);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.11);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.12);
    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 300);
  } catch {
    // Ignore audio context blocked errors
  }
}

function createDraftRow(index: number): DraftPrizeRow {
  return {
    id: `draft_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`,
    name: '',
    quantity: 1,
    remaining: 1,
    color: LUCKY_WHEEL_COLORS[index % LUCKY_WHEEL_COLORS.length],
  };
}

export function LuckyWheelTab({
  user,
  members,
  canDeleteResults,
  canExport,
  onNotify,
  onLogActivity,
}: LuckyWheelTabProps) {
  const initial = useMemo(() => loadLuckyWheelState(), []);
  const [topics, setTopics] = useState<LuckyWheelTopic[]>(initial.topics);
  const [results, setResults] = useState<LuckyWheelResult[]>(initial.results);

  const [selectedTopicId, setSelectedTopicId] = useState<string>(
    () => initial.topics.find((t) => t.active)?.id || initial.topics[0]?.id || ''
  );

  // Spinner info (anyone can enter/edit spinner name like a casual game)
  const [spinnerName, setSpinnerName] = useState<string>(
    () => user.displayName || user.email.split('@')[0] || 'Thành viên'
  );
  const [spinnerDepartment, setSpinnerDepartment] = useState<string>('Cửa hàng');

  // Wheel animation state
  const [wheelRotation, setWheelRotation] = useState<number>(0);
  const [isSpinning, setIsSpinning] = useState<boolean>(false);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const [latestWonResult, setLatestWonResult] = useState<LuckyWheelResult | null>(null);
  const spinTimerRef = useRef<number | null>(null);

  // History filters
  const [historySearch, setHistorySearch] = useState<string>('');
  const [historyTopicFilter, setHistoryTopicFilter] = useState<string>('all');
  const [exporting, setExporting] = useState<boolean>(false);

  // Topic Create / Edit Modal
  const [topicModalOpen, setTopicModalOpen] = useState<boolean>(false);
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState<string>('');
  const [draftDescription, setDraftDescription] = useState<string>('');
  const [draftActive, setDraftActive] = useState<boolean>(true);
  const [draftAllowMultiple, setDraftAllowMultiple] = useState<boolean>(true);
  const [draftPrizes, setDraftPrizes] = useState<DraftPrizeRow[]>([]);

  // Delete topic / Delete result confirmations
  const [topicToDelete, setTopicToDelete] = useState<LuckyWheelTopic | null>(null);
  const [resultToDelete, setResultToDelete] = useState<LuckyWheelResult | null>(null);
  const [restoreStockOnDelete, setRestoreStockOnDelete] = useState<boolean>(true);

  useEffect(() => {
    return () => {
      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
    };
  }, []);

  // Keep valid selectedTopicId if topics change
  useEffect(() => {
    if (topics.length === 0) {
      if (selectedTopicId !== '') setSelectedTopicId('');
      return;
    }
    if (!topics.some((t) => t.id === selectedTopicId)) {
      setSelectedTopicId(topics[0].id);
    }
  }, [topics, selectedTopicId]);

  const activeTopic = useMemo(
    () => topics.find((t) => t.id === selectedTopicId) || null,
    [topics, selectedTopicId]
  );

  const staffNameSuggestions = useMemo(() => {
    const set = new Set<string>();
    if (user.displayName.trim()) set.add(user.displayName.trim());
    for (const m of members) {
      if (m.active && m.displayName.trim()) {
        set.add(m.displayName.trim());
      }
    }
    for (const r of results) {
      if (r.spinnerName.trim()) {
        set.add(r.spinnerName.trim());
      }
    }
    return Array.from(set);
  }, [members, results, user.displayName]);

  const topicStats = useMemo(() => {
    if (!activeTopic) {
      return { totalQty: 0, totalRemaining: 0, totalSpins: 0 };
    }
    const totalQty = activeTopic.prizes.reduce((sum, p) => sum + p.quantity, 0);
    const totalRemaining = activeTopic.prizes.reduce((sum, p) => sum + p.remaining, 0);
    const totalSpins = results.filter((r) => r.topicId === activeTopic.id).length;
    return { totalQty, totalRemaining, totalSpins };
  }, [activeTopic, results]);

  const filteredResults = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return results.filter((item) => {
      if (historyTopicFilter !== 'all' && item.topicId !== historyTopicFilter) {
        return false;
      }
      if (!q) return true;
      return (
        item.spinnerName.toLowerCase().includes(q) ||
        item.prizeName.toLowerCase().includes(q) ||
        item.topicTitle.toLowerCase().includes(q) ||
        item.spinnerDepartment.toLowerCase().includes(q)
      );
    });
  }, [results, historySearch, historyTopicFilter]);

  const openCreateTopicModal = () => {
    setEditingTopicId(null);
    setDraftTitle('');
    setDraftDescription('');
    setDraftActive(true);
    setDraftAllowMultiple(true);
    setDraftPrizes([createDraftRow(0), createDraftRow(1), createDraftRow(2), createDraftRow(3)]);
    setTopicModalOpen(true);
  };

  const openEditTopicModal = (topic: LuckyWheelTopic) => {
    setEditingTopicId(topic.id);
    setDraftTitle(topic.title);
    setDraftDescription(topic.description);
    setDraftActive(topic.active);
    setDraftAllowMultiple(topic.allowMultipleSpinsPerUser);
    setDraftPrizes(
      topic.prizes.map((p) => ({
        id: p.id,
        name: p.name,
        quantity: p.quantity,
        remaining: p.remaining,
        color: p.color,
      }))
    );
    setTopicModalOpen(true);
  };

  const handleAddDraftPrize = () => {
    if (draftPrizes.length >= 20) {
      onNotify('info', 'Mỗi vòng quay hỗ trợ tối đa 20 phần thưởng.');
      return;
    }
    setDraftPrizes((prev) => [...prev, createDraftRow(prev.length)]);
  };

  const handleRemoveDraftPrize = (id: string) => {
    if (draftPrizes.length <= 2) {
      onNotify('info', 'Mỗi vòng quay cần ít nhất 2 phần thưởng.');
      return;
    }
    setDraftPrizes((prev) => prev.filter((row) => row.id !== id));
  };

  const handleSaveTopic = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = draftTitle.trim();
    if (!cleanTitle) {
      onNotify('error', 'Vui lòng nhập tên chủ đề vòng quay.');
      return;
    }

    const validPrizes: LuckyWheelPrize[] = draftPrizes
      .map((row, idx) => {
        const qty = Math.max(1, Math.floor(Number(row.quantity) || 1));
        const rem = editingTopicId
          ? Math.max(0, Math.min(qty, Math.floor(Number(row.remaining) ?? qty)))
          : qty;
        return {
          id: row.id,
          name: row.name.trim(),
          quantity: qty,
          remaining: rem,
          color: row.color || LUCKY_WHEEL_COLORS[idx % LUCKY_WHEEL_COLORS.length],
        };
      })
      .filter((row) => row.name.length > 0);

    if (validPrizes.length < 2) {
      onNotify('error', 'Vui lòng nhập ít nhất 2 phần thưởng có tên và số lượng hợp lệ.');
      return;
    }

    const actorName = user.displayName || user.email || 'Nhân viên';

    if (editingTopicId) {
      const { state, updated } = updateLuckyWheelTopicLocal({
        topicId: editingTopicId,
        title: cleanTitle,
        description: draftDescription,
        active: draftActive,
        allowMultipleSpinsPerUser: draftAllowMultiple,
        prizes: validPrizes,
        actorName,
      });
      setTopics(state.topics);
      setResults(state.results);
      setSelectedTopicId(updated.id);
      setTopicModalOpen(false);
      onNotify('success', `Đã cập nhật chủ đề "${updated.title}".`);
      onLogActivity?.('update', updated.id, `Cập nhật vòng quay may mắn: ${updated.title}`);
    } else {
      const { state, created } = createLuckyWheelTopicLocal({
        title: cleanTitle,
        description: draftDescription,
        active: draftActive,
        allowMultipleSpinsPerUser: draftAllowMultiple,
        prizes: validPrizes,
        actorName,
      });
      setTopics(state.topics);
      setResults(state.results);
      setSelectedTopicId(created.id);
      setLatestWonResult(null);
      setTopicModalOpen(false);
      onNotify('success', `Đã tạo chủ đề "${created.title}".`);
      onLogActivity?.('create', created.id, `Tạo chủ đề vòng quay may mắn: ${created.title}`);
    }
  };

  const handleResetTopicStock = (topic: LuckyWheelTopic) => {
    if (isSpinning) return;
    const actorName = user.displayName || user.email || 'Nhân viên';
    const nextState = resetLuckyWheelTopicStockLocal(topic.id, actorName);
    setTopics(nextState.topics);
    setResults(nextState.results);
    onNotify('success', `Đã khôi phục toàn bộ số lượng quà cho "${topic.title}".`);
    onLogActivity?.('update', topic.id, `Khôi phục số lượng phần thưởng vòng quay: ${topic.title}`);
  };

  const confirmDeleteTopic = () => {
    if (!topicToDelete) return;
    const nextState = deleteLuckyWheelTopicLocal(topicToDelete.id);
    setTopics(nextState.topics);
    setResults(nextState.results);
    if (latestWonResult?.topicId === topicToDelete.id) {
      setLatestWonResult(null);
    }
    onNotify('success', `Đã xóa chủ đề "${topicToDelete.title}".`);
    onLogActivity?.('delete', topicToDelete.id, `Xóa chủ đề vòng quay: ${topicToDelete.title}`);
    setTopicToDelete(null);
  };

  const handleSpin = () => {
    if (isSpinning || !activeTopic) return;

    const cleanSpinner = spinnerName.trim();
    if (!cleanSpinner) {
      onNotify('error', 'Vui lòng nhập tên người quay trước khi bắt đầu.');
      return;
    }

    try {
      const outcome = spinLuckyWheelLocal({
        topicId: activeTopic.id,
        spinnerName: cleanSpinner,
        spinnerEmail: user.email || '',
        spinnerDepartment: spinnerDepartment.trim() || 'Cửa hàng',
      });

      const sliceCount = Math.max(1, outcome.topic.prizes.length);
      const sliceAngle = 360 / sliceCount;
      const targetCenter = outcome.prizeIndex * sliceAngle + sliceAngle / 2;
      const jitterRange = Math.max(2, sliceAngle * 0.24);
      const jitter = (Math.random() - 0.5) * jitterRange;
      const targetStopMod = (360 - targetCenter + jitter + 360) % 360;

      const currentMod = ((wheelRotation % 360) + 360) % 360;
      const deltaMod = (targetStopMod - currentMod + 360) % 360;
      const extraSpins = 360 * (6 + Math.floor(Math.random() * 2));
      const nextRotation = wheelRotation + extraSpins + deltaMod;

      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      setLatestWonResult(null);
      setIsSpinning(true);
      setWheelRotation(nextRotation);
      if (soundEnabled) {
        playSpinStartTick();
      }

      const finishDelay = prefersReducedMotion ? 120 : SPIN_DURATION_MS;
      spinTimerRef.current = window.setTimeout(() => {
        setTopics(outcome.state.topics);
        setResults(outcome.state.results);
        setLatestWonResult(outcome.result);
        setIsSpinning(false);
        if (soundEnabled) {
          playWinChime();
        }
        onNotify(
          'success',
          `${outcome.result.spinnerName} đã trúng: ${outcome.result.prizeName}`
        );
        onLogActivity?.(
          'create',
          outcome.result.id,
          `${outcome.result.spinnerName} quay trúng "${outcome.result.prizeName}" (${outcome.result.topicTitle})`
        );
      }, finishDelay);
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể thực hiện vòng quay.'
      );
    }
  };

  const confirmDeleteResult = () => {
    if (!resultToDelete || !canDeleteResults) return;
    const { state, deleted } = deleteLuckyWheelResultLocal(
      resultToDelete.id,
      restoreStockOnDelete
    );
    setTopics(state.topics);
    setResults(state.results);
    if (latestWonResult?.id === resultToDelete.id) {
      setLatestWonResult(null);
    }
    if (deleted) {
      onNotify(
        'success',
        restoreStockOnDelete
          ? `Đã xóa kết quả của ${deleted.spinnerName} và hoàn lại +1 phần thưởng.`
          : `Đã xóa kết quả quay của ${deleted.spinnerName}.`
      );
      onLogActivity?.(
        'delete',
        deleted.id,
        `Giám sát xóa kết quả vòng quay của ${deleted.spinnerName} (${deleted.prizeName})`
      );
    }
    setResultToDelete(null);
  };

  const handleExportExcel = async () => {
    if (filteredResults.length === 0) {
      onNotify('info', 'Chưa có kết quả quay nào để xuất Excel.');
      return;
    }
    setExporting(true);
    try {
      const selectedFilterTopic =
        historyTopicFilter === 'all'
          ? 'tat-ca'
          : topics.find((t) => t.id === historyTopicFilter)?.title || 'vong-quay';
      const fileName = await exportLuckyWheelResultsToExcel(
        filteredResults,
        selectedFilterTopic
      );
      onNotify('success', `Đã xuất file ${fileName}`);
      onLogActivity?.(
        'export',
        historyTopicFilter,
        `Xuất Excel ${filteredResults.length} kết quả vòng quay may mắn`
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Không thể xuất file Excel.'
      );
    } finally {
      setExporting(false);
    }
  };

  // Build SVG geometry for activeTopic
  const wheelPrizes = activeTopic?.prizes || [];
  const sliceCount = Math.max(1, wheelPrizes.length);
  const sliceAngle = 360 / sliceCount;

  return (
    <div className="space-y-5">
      {/* Top Toolbar & Topic Selector */}
      <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Gift className="w-5 h-5 text-blue-600 shrink-0" />
              <span>Chủ đề vòng quay may mắn</span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Chế độ trò chơi trực tiếp · Không cần đồng bộ phân quyền Firestore · Lưu kết quả theo tên người quay
            </p>
          </div>
          <div className="flex items-center flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setSoundEnabled((prev) => !prev)}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg transition-colors whitespace-nowrap"
              title={soundEnabled ? 'Tắt âm thanh trò chơi' : 'Bật âm thanh trò chơi'}
            >
              {soundEnabled ? (
                <Volume2 className="w-4 h-4 text-blue-600" />
              ) : (
                <VolumeX className="w-4 h-4 text-slate-400" />
              )}
              <span>{soundEnabled ? 'Âm thanh: Bật' : 'Âm thanh: Tắt'}</span>
            </button>
            <button
              type="button"
              onClick={openCreateTopicModal}
              disabled={isSpinning}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              <span>Tạo chủ đề mới</span>
            </button>
          </div>
        </div>

        {topics.length === 0 ? (
          <div className="border border-dashed border-slate-300 rounded-xl p-8 text-center space-y-3">
            <Gift className="w-10 h-10 text-slate-300 mx-auto" />
            <div>
              <p className="text-sm font-semibold text-slate-800">
                Chưa có chủ đề vòng quay nào
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Tạo một chủ đề với tên phần thưởng và số lượng để mọi người bắt đầu quay ngay.
              </p>
            </div>
            <button
              type="button"
              onClick={openCreateTopicModal}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
            >
              <Plus className="w-4 h-4" />
              <span>Tạo chủ đề đầu tiên</span>
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {topics.map((topic) => {
              const isSelected = topic.id === selectedTopicId;
              const rem = topic.prizes.reduce((s, p) => s + p.remaining, 0);
              const tot = topic.prizes.reduce((s, p) => s + p.quantity, 0);
              return (
                <div
                  key={topic.id}
                  onClick={() => {
                    if (!isSpinning) {
                      setSelectedTopicId(topic.id);
                      setLatestWonResult(null);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && !isSpinning) {
                      e.preventDefault();
                      setSelectedTopicId(topic.id);
                      setLatestWonResult(null);
                    }
                  }}
                  className={`text-left rounded-xl border p-3.5 transition-colors cursor-pointer ${
                    isSelected
                      ? 'border-blue-600 bg-blue-50/40 ring-1 ring-blue-600/20'
                      : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70'
                  } ${isSpinning ? 'pointer-events-none opacity-80' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-slate-900 truncate">
                        {topic.title}
                      </p>
                      {topic.description && (
                        <p className="text-xs text-slate-500 line-clamp-1 mt-0.5">
                          {topic.description}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openEditTopicModal(topic);
                        }}
                        className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-md transition-colors"
                        title="Cài đặt chủ đề & phần thưởng"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setTopicToDelete(topic);
                        }}
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md transition-colors"
                        title="Xóa chủ đề"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="mt-2.5 flex items-center justify-between text-xs text-slate-600 tabular-nums">
                    <span>
                      <span className="font-semibold text-slate-900">{topic.prizes.length}</span>{' '}
                      ô quà · Còn{' '}
                      <span
                        className={
                          rem > 0 ? 'font-bold text-emerald-700' : 'font-bold text-red-600'
                        }
                      >
                        {rem}/{tot}
                      </span>
                    </span>
                    <span
                      className={`font-semibold ${
                        !topic.active
                          ? 'text-slate-400'
                          : rem === 0
                            ? 'text-amber-700'
                            : 'text-emerald-700'
                      }`}
                    >
                      {!topic.active ? 'Tạm đóng' : rem === 0 ? 'Đã hết quà' : 'Đang mở'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Main Game Arena: Wheel + Prize Stock */}
      {activeTopic && (
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left / Center Stage: Interactive Spin Wheel */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 sm:p-6 flex flex-col items-center space-y-5">
            <div className="w-full flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-100 pb-3.5">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-slate-900 truncate">
                  {activeTopic.title}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  {activeTopic.allowMultipleSpinsPerUser
                    ? 'Quay tự do nhiều lượt'
                    : 'Mỗi tên quay tối đa 1 lượt'}{' '}
                  · Đã quay {topicStats.totalSpins} lượt · Còn lại {topicStats.totalRemaining}/
                  {topicStats.totalQty} phần thưởng
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => openEditTopicModal(activeTopic)}
                  disabled={isSpinning}
                  className="min-h-[36px] inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg disabled:opacity-50 whitespace-nowrap"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  <span>Cài đặt quà</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleResetTopicStock(activeTopic)}
                  disabled={isSpinning}
                  className="min-h-[36px] inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg disabled:opacity-50 whitespace-nowrap"
                  title="Đặt lại số lượng phần thưởng về ban đầu"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Nạp lại quà</span>
                </button>
              </div>
            </div>

            {/* Spinner Name Form */}
            <div className="w-full grid grid-cols-1 sm:grid-cols-12 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
              <div className="sm:col-span-7 space-y-1">
                <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                  <UserCheck className="w-3.5 h-3.5 text-blue-600" />
                  <span>Tên người quay (lưu vào kết quả)</span>
                </label>
                <input
                  type="text"
                  list="lucky-wheel-spinner-suggestions"
                  value={spinnerName}
                  onChange={(e) => setSpinnerName(e.target.value)}
                  disabled={isSpinning}
                  placeholder="Nhập tên nhân viên hoặc người tham gia..."
                  className="w-full min-h-[40px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
                />
                <datalist id="lucky-wheel-spinner-suggestions">
                  {staffNameSuggestions.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </div>
              <div className="sm:col-span-5 space-y-1">
                <label className="block text-xs font-semibold text-slate-700">
                  Bộ phận / Ghi chú
                </label>
                <input
                  type="text"
                  value={spinnerDepartment}
                  onChange={(e) => setSpinnerDepartment(e.target.value)}
                  disabled={isSpinning}
                  placeholder="VD: Thu ngân, Kho..."
                  className="w-full min-h-[40px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
                />
              </div>
            </div>

            {/* SVG Wheel Canvas */}
            <div className="relative flex items-center justify-center py-2">
              {/* Top Pointer */}
              <div
                className="absolute -top-1 left-1/2 -translate-x-1/2 z-20 pointer-events-none"
                aria-hidden="true"
              >
                <svg width="34" height="38" viewBox="0 0 34 38">
                  <path
                    d="M17 36 L4 8 Q17 2 30 8 Z"
                    fill="#EF4444"
                    stroke="#FFFFFF"
                    strokeWidth="2.5"
                  />
                  <circle cx="17" cy="11" r="4" fill="#FFFFFF" />
                </svg>
              </div>

              {/* Rotating Wheel */}
              <div className="relative w-[300px] h-[300px] sm:w-[370px] sm:h-[370px]">
                <svg
                  viewBox="0 0 400 400"
                  className="w-full h-full drop-shadow-md"
                  style={{
                    transform: `rotate(${wheelRotation}deg)`,
                    transition: isSpinning
                      ? `transform ${SPIN_DURATION_MS}ms cubic-bezier(0.14, 0.96, 0.22, 1)`
                      : 'none',
                  }}
                >
                  {/* Outer Frame */}
                  <circle cx="200" cy="200" r="196" fill="#0F172A" />
                  <circle
                    cx="200"
                    cy="200"
                    r="182"
                    fill="#1E293B"
                    stroke="#F59E0B"
                    strokeWidth="2.5"
                  />

                  {wheelPrizes.map((prize, idx) => {
                    const startAngle = idx * sliceAngle;
                    const endAngle = (idx + 1) * sliceAngle;
                    const midAngle = startAngle + sliceAngle / 2;
                    const isEmpty = prize.remaining <= 0;
                    const path = buildWedgePath(200, 200, 178, startAngle, endAngle);

                    // Place text radially outward along midAngle
                    const labelText = truncateSliceLabel(
                      prize.name,
                      sliceCount >= 12 ? 12 : sliceCount >= 8 ? 16 : 20
                    );
                    const subText = `${prize.remaining}/${prize.quantity}`;

                    return (
                      <g key={prize.id}>
                        <path
                          d={path}
                          fill={prize.color}
                          fillOpacity={isEmpty ? 0.38 : 0.96}
                          stroke="#FFFFFF"
                          strokeWidth="2"
                        />
                        <g transform={`rotate(${midAngle} 200 200)`}>
                          <text
                            x="200"
                            y="66"
                            textAnchor="middle"
                            fill="#FFFFFF"
                            fontSize={sliceCount > 10 ? '10.5' : '12'}
                            fontWeight="700"
                            style={{
                              textShadow: '0 1px 2px rgba(15,23,42,0.55)',
                            }}
                          >
                            {labelText}
                          </text>
                          <text
                            x="200"
                            y="83"
                            textAnchor="middle"
                            fill="#FFFFFF"
                            fillOpacity="0.9"
                            fontSize="10"
                            fontWeight="600"
                            style={{
                              textShadow: '0 1px 2px rgba(15,23,42,0.55)',
                            }}
                          >
                            {isEmpty ? 'Hết' : `Còn ${subText}`}
                          </text>
                        </g>
                      </g>
                    );
                  })}

                  {/* Rim Pins */}
                  {wheelPrizes.map((prize, idx) => {
                    const pinPos = polarToCartesian(200, 200, 189, idx * sliceAngle);
                    return (
                      <circle
                        key={`pin_${prize.id}`}
                        cx={pinPos.x}
                        cy={pinPos.y}
                        r="3.2"
                        fill="#FDE68A"
                      />
                    );
                  })}

                  {/* Center Hub Backing */}
                  <circle cx="200" cy="200" r="38" fill="#FFFFFF" stroke="#0F172A" strokeWidth="4" />
                </svg>

                {/* Center Spin Button */}
                <button
                  type="button"
                  onClick={handleSpin}
                  disabled={
                    isSpinning || !activeTopic.active || topicStats.totalRemaining <= 0
                  }
                  className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[70px] h-[70px] rounded-full bg-slate-900 hover:bg-blue-700 active:scale-95 disabled:bg-slate-400 text-white font-bold text-xs tracking-wide shadow-lg border-4 border-white flex flex-col items-center justify-center transition-all cursor-pointer disabled:cursor-not-allowed"
                >
                  <span>{isSpinning ? 'QUAY...' : 'QUAY'}</span>
                </button>
              </div>
            </div>

            {/* Primary Spin CTA */}
            <div className="w-full flex flex-col sm:flex-row items-center justify-center gap-3">
              <button
                type="button"
                onClick={handleSpin}
                disabled={
                  isSpinning || !activeTopic.active || topicStats.totalRemaining <= 0
                }
                className="w-full sm:w-auto min-h-[44px] px-6 py-2.5 inline-flex items-center justify-center gap-2 text-sm font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:text-slate-600 rounded-xl shadow-sm transition-colors whitespace-nowrap"
              >
                <Sparkles className="w-4 h-4" />
                <span>
                  {isSpinning
                    ? 'Đang quay vòng...'
                    : !activeTopic.active
                      ? 'Chủ đề đang tạm đóng'
                      : topicStats.totalRemaining <= 0
                        ? 'Đã hết phần thưởng'
                        : 'Quay thưởng ngay'}
                </span>
              </button>
            </div>

            {/* Latest Result Banner */}
            {latestWonResult && (
              <div className="w-full bg-emerald-50 border border-emerald-200 rounded-xl p-4 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className="w-10 h-10 rounded-lg shrink-0 flex items-center justify-center text-white font-bold shadow-xs"
                    style={{ backgroundColor: latestWonResult.prizeColor }}
                  >
                    <Gift className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-emerald-800 flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Kết quả vừa lưu</span>
                    </p>
                    <p className="text-sm font-bold text-slate-900 truncate">
                      {latestWonResult.spinnerName} trúng{' '}
                      <span className="text-emerald-700">{latestWonResult.prizeName}</span>
                    </p>
                  </div>
                </div>
                <span className="text-xs text-slate-500 tabular-nums shrink-0">
                  {formatViDateTime(latestWonResult.spunAt)}
                </span>
              </div>
            )}
          </div>

          {/* Right Panel: Prize Structure & Remaining Stock */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Cơ cấu & số lượng phần thưởng
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Tỉ lệ trúng tỷ lệ thuận với số lượng còn lại
                </p>
              </div>
              <span className="text-xs font-bold text-slate-700 tabular-nums">
                Còn {topicStats.totalRemaining}/{topicStats.totalQty}
              </span>
            </div>

            <div className="space-y-2.5">
              {activeTopic.prizes.map((prize) => {
                const pct =
                  prize.quantity > 0
                    ? Math.round((prize.remaining / prize.quantity) * 100)
                    : 0;
                const depleted = prize.remaining <= 0;
                return (
                  <div
                    key={prize.id}
                    className={`border rounded-lg p-3 space-y-2 ${
                      depleted
                        ? 'border-slate-200 bg-slate-50/80 opacity-65'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-3 h-3 rounded-sm shrink-0"
                          style={{ backgroundColor: prize.color }}
                        />
                        <span className="text-sm font-semibold text-slate-900 truncate">
                          {prize.name}
                        </span>
                      </div>
                      <span
                        className={`text-xs font-bold tabular-nums shrink-0 ${
                          depleted ? 'text-red-600' : 'text-slate-800'
                        }`}
                      >
                        {depleted
                          ? `Hết (0/${prize.quantity})`
                          : `Còn ${prize.remaining}/${prize.quantity}`}
                      </span>
                    </div>
                    <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all duration-300"
                        style={{
                          width: `${pct}%`,
                          backgroundColor: depleted ? '#94A3B8' : prize.color,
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
      <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              Bảng kết quả đã quay ({filteredResults.length})
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-amber-600 shrink-0" />
              <span>
                {canDeleteResults
                  ? 'Bạn có quyền Giám sát: có thể xóa kết quả quay khi cần.'
                  : 'Chỉ tài khoản phân quyền Giám sát mới được xóa kết quả quay.'}
              </span>
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
                placeholder="Tìm tên người quay, phần thưởng..."
                className="w-full sm:w-56 min-h-[38px] pl-9 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
              />
            </div>

            <select
              value={historyTopicFilter}
              onChange={(e) => setHistoryTopicFilter(e.target.value)}
              className="min-h-[38px] px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
            >
              <option value="all">Tất cả chủ đề</option>
              {topics.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>

            {canExport && (
              <button
                type="button"
                onClick={handleExportExcel}
                disabled={exporting || filteredResults.length === 0}
                className="min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg disabled:opacity-50 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{exporting ? 'Đang xuất...' : 'Xuất Excel'}</span>
              </button>
            )}
          </div>
        </div>

        {filteredResults.length === 0 ? (
          <div className="border border-dashed border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
            Chưa có lượt quay nào được ghi nhận.
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-bold text-slate-700">
                  <th className="py-2.5 px-3 w-12 text-center">#</th>
                  <th className="py-2.5 px-3">Người quay</th>
                  <th className="py-2.5 px-3">Bộ phận</th>
                  <th className="py-2.5 px-3">Phần thưởng trúng</th>
                  <th className="py-2.5 px-3">Chủ đề</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Thời gian quay</th>
                  {canDeleteResults && (
                    <th className="py-2.5 px-3 w-20 text-center">Xóa</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredResults.map((row, idx) => (
                  <tr key={row.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-3 text-center text-xs text-slate-500 tabular-nums">
                      {idx + 1}
                    </td>
                    <td className="py-2.5 px-3 font-semibold text-slate-900">
                      {row.spinnerName}
                    </td>
                    <td className="py-2.5 px-3 text-xs text-slate-600">
                      {row.spinnerDepartment || 'Cửa hàng'}
                    </td>
                    <td className="py-2.5 px-3">
                      <span className="inline-flex items-center gap-2 font-semibold text-slate-900">
                        <span
                          className="w-2.5 h-2.5 rounded-sm shrink-0"
                          style={{ backgroundColor: row.prizeColor }}
                        />
                        <span>{row.prizeName}</span>
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-xs text-slate-600">
                      {row.topicTitle}
                    </td>
                    <td className="py-2.5 px-3 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                      {formatViDateTime(row.spunAt)}
                    </td>
                    {canDeleteResults && (
                      <td className="py-2.5 px-3 text-center">
                        <button
                          type="button"
                          onClick={() => {
                            setRestoreStockOnDelete(true);
                            setResultToDelete(row);
                          }}
                          className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md transition-colors"
                          title="Xóa kết quả quay (chỉ Giám sát)"
                        >
                          <Trash2 className="w-4 h-4" />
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

      {/* Topic Create/Edit Modal */}
      {topicModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">
                {editingTopicId ? 'Chỉnh sửa chủ đề vòng quay' : 'Tạo chủ đề vòng quay mới'}
              </h3>
              <button
                type="button"
                onClick={() => setTopicModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveTopic} className="flex-1 overflow-y-auto p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2 space-y-1">
                  <label className="block text-xs font-semibold text-slate-700">
                    Tên chủ đề vòng quay *
                  </label>
                  <input
                    type="text"
                    required
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    placeholder="VD: Vòng quay doanh số cuối tuần, Quà sinh nhật tháng 12..."
                    className="w-full min-h-[40px] px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
                  />
                </div>

                <div className="sm:col-span-2 space-y-1">
                  <label className="block text-xs font-semibold text-slate-700">
                    Mô tả ngắn
                  </label>
                  <input
                    type="text"
                    value={draftDescription}
                    onChange={(e) => setDraftDescription(e.target.value)}
                    placeholder="Thể lệ hoặc ghi chú cho người chơi..."
                    className="w-full min-h-[40px] px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
                  />
                </div>

                <label className="flex items-center gap-2.5 p-2.5 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50">
                  <input
                    type="checkbox"
                    checked={draftActive}
                    onChange={(e) => setDraftActive(e.target.checked)}
                    className="w-4 h-4 accent-blue-600"
                  />
                  <span className="text-xs font-medium text-slate-800">
                    Đang mở cho mọi người quay
                  </span>
                </label>

                <label className="flex items-center gap-2.5 p-2.5 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50">
                  <input
                    type="checkbox"
                    checked={draftAllowMultiple}
                    onChange={(e) => setDraftAllowMultiple(e.target.checked)}
                    className="w-4 h-4 accent-blue-600"
                  />
                  <span className="text-xs font-medium text-slate-800">
                    Cho phép 1 người quay nhiều lượt
                  </span>
                </label>
              </div>

              <div className="space-y-2.5 pt-2 border-t border-slate-200">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                      Danh sách phần thưởng & số lượng ({draftPrizes.length}/20)
                    </p>
                    <p className="text-xs text-slate-500">
                      Cài đặt tên quà và số lượng tương ứng trên vòng quay
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleAddDraftPrize}
                    className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Thêm phần thưởng</span>
                  </button>
                </div>

                <div className="space-y-2">
                  {draftPrizes.map((row, idx) => (
                    <div
                      key={row.id}
                      className="grid grid-cols-12 gap-2 items-center bg-slate-50 border border-slate-200 rounded-lg p-2"
                    >
                      <div className="col-span-1 flex justify-center">
                        <input
                          type="color"
                          value={row.color}
                          onChange={(e) =>
                            setDraftPrizes((prev) =>
                              prev.map((item) =>
                                item.id === row.id ? { ...item, color: e.target.value } : item
                              )
                            )
                          }
                          className="w-7 h-7 rounded border border-slate-300 cursor-pointer bg-white p-0.5"
                          title="Màu ô trên vòng quay"
                        />
                      </div>
                      <div className={editingTopicId ? 'col-span-6' : 'col-span-8'}>
                        <input
                          type="text"
                          value={row.name}
                          onChange={(e) =>
                            setDraftPrizes((prev) =>
                              prev.map((item) =>
                                item.id === row.id ? { ...item, name: e.target.value } : item
                              )
                            )
                          }
                          placeholder={`Tên phần thưởng ${idx + 1}`}
                          className="w-full min-h-[36px] px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md"
                        />
                      </div>
                      <div className={editingTopicId ? 'col-span-2' : 'col-span-2'}>
                        <input
                          type="number"
                          min={1}
                          value={row.quantity}
                          onChange={(e) => {
                            const val = Math.max(1, Number(e.target.value) || 1);
                            setDraftPrizes((prev) =>
                              prev.map((item) =>
                                item.id === row.id
                                  ? {
                                      ...item,
                                      quantity: val,
                                      remaining: editingTopicId
                                        ? Math.min(val, item.remaining)
                                        : val,
                                    }
                                  : item
                              )
                            );
                          }}
                          title="Tổng số lượng"
                          className="w-full min-h-[36px] px-2 py-1.5 text-xs text-center bg-white border border-slate-300 rounded-md tabular-nums"
                        />
                      </div>
                      {editingTopicId && (
                        <div className="col-span-2">
                          <input
                            type="number"
                            min={0}
                            max={row.quantity}
                            value={row.remaining}
                            onChange={(e) => {
                              const val = Math.max(
                                0,
                                Math.min(row.quantity, Number(e.target.value) || 0)
                              );
                              setDraftPrizes((prev) =>
                                prev.map((item) =>
                                  item.id === row.id ? { ...item, remaining: val } : item
                                )
                              );
                            }}
                            title="Số lượng còn lại"
                            className="w-full min-h-[36px] px-2 py-1.5 text-xs text-center bg-white border border-slate-300 rounded-md tabular-nums"
                          />
                        </div>
                      )}
                      <div className="col-span-1 flex justify-center">
                        <button
                          type="button"
                          onClick={() => handleRemoveDraftPrize(row.id)}
                          className="p-1.5 text-slate-400 hover:text-red-600 rounded-md"
                          title="Xóa phần thưởng này"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] text-slate-500">
                  {editingTopicId
                    ? 'Cột số 1: Tổng số lượng · Cột số 2: Số lượng còn lại hiện tại.'
                    : 'Nhập tên phần thưởng và số lượng cho mỗi ô trên vòng quay.'}
                </p>
              </div>

              <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setTopicModalOpen(false)}
                  className="min-h-[40px] px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="min-h-[40px] px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
                >
                  {editingTopicId ? 'Lưu cập nhật' : 'Tạo chủ đề'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Topic Confirm Modal */}
      {topicToDelete && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-md p-5 space-y-4">
            <h3 className="text-base font-bold text-slate-900">
              Xóa chủ đề vòng quay?
            </h3>
            <p className="text-sm text-slate-600">
              Bạn có chắc muốn xóa chủ đề{' '}
              <span className="font-semibold text-slate-900">"{topicToDelete.title}"</span>?
              Lịch sử kết quả đã quay trước đó vẫn được giữ lại trong bảng kết quả.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setTopicToDelete(null)}
                className="min-h-[38px] px-3.5 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
              >
                Đóng
              </button>
              <button
                type="button"
                onClick={confirmDeleteTopic}
                className="min-h-[38px] px-3.5 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg"
              >
                Xóa chủ đề
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Result Confirm Modal (Supervisor / Store Manager Only) */}
      {resultToDelete && canDeleteResults && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-md p-5 space-y-4">
            <h3 className="text-base font-bold text-slate-900">
              Xóa kết quả quay?
            </h3>
            <p className="text-sm text-slate-600">
              Xóa lượt quay của{' '}
              <span className="font-semibold text-slate-900">
                {resultToDelete.spinnerName}
              </span>{' '}
              (trúng{' '}
              <span className="font-semibold text-slate-900">
                {resultToDelete.prizeName}
              </span>
              )?
            </p>
            <label className="flex items-center gap-2.5 p-3 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer">
              <input
                type="checkbox"
                checked={restoreStockOnDelete}
                onChange={(e) => setRestoreStockOnDelete(e.target.checked)}
                className="w-4 h-4 accent-blue-600"
              />
              <span className="text-xs font-medium text-slate-800">
                Hoàn lại +1 số lượng cho phần thưởng này
              </span>
            </label>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setResultToDelete(null)}
                className="min-h-[38px] px-3.5 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={confirmDeleteResult}
                className="min-h-[38px] px-3.5 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg"
              >
                Xác nhận xóa
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
