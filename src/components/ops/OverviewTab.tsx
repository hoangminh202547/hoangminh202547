import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  CalendarDays,
  CheckCheck,
  Clock,
  MessageSquareText,
  PackageX,
  RefreshCw,
  RotateCcw,
  Tag,
} from 'lucide-react';
import { extractShortStaffName } from '../../lib/permissions';
import { subscribePromoProposals } from '../../lib/promoProposalFirestore';
import { formatDiscountRateLabel } from '../../lib/promoUtils';
import {
  formatViDate,
  formatYmd,
  getWeekBoundsYmd,
} from '../../lib/scheduleMeta';
import { useScrollAnchor } from '../../lib/useScrollAnchor';
import {
  fetchOverviewSummary,
  useScopedRealtime,
  type OverviewSummary,
} from '../../lib/supabaseOps';
import type {
  AppTab,
  AuthenticatedUser,
  AuthorizedEmail,
  ModuleAccessFlags,
  PromoProposalItem,
  UserRole,
} from '../../types';

interface OverviewTabProps {
  client: SupabaseClient | null;
  user: AuthenticatedUser;
  role: UserRole;
  authorizedMembers?: AuthorizedEmail[];
  modules: ModuleAccessFlags;
  onNavigate: (tab: AppTab) => void;
}

function formatViDateLong(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return formatViDate(ymd);
  const weekday = new Intl.DateTimeFormat('vi-VN', { weekday: 'long' }).format(
    new Date(y, m - 1, d)
  );
  return `${weekday}, ${formatViDate(ymd)}`;
}

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Chào buổi sáng';
  if (hour < 18) return 'Chào buổi chiều';
  return 'Chào buổi tối';
}

function normalizeShortCompare(val: string): string {
  return val.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function OverviewTab({
  client,
  user,
  role,
  authorizedMembers = [],
  modules,
  onNavigate,
}: OverviewTabProps) {
  const [summary, setSummary] = useState<OverviewSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [promoProposals, setPromoProposals] = useState<PromoProposalItem[]>([]);
  const [promoLoading, setPromoLoading] = useState(true);
  const hasLoadedOnceRef = useRef(false);

  useScrollAnchor([summary, promoProposals]);

  const loadSummary = useCallback(async (forceRefresh = false) => {
    if (!client) {
      setLoading(false);
      return;
    }
    if (!hasLoadedOnceRef.current) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    try {
      const res = await fetchOverviewSummary(client, user.email, forceRefresh);
      setSummary(res);
    } finally {
      hasLoadedOnceRef.current = true;
      setLoading(false);
      setRefreshing(false);
    }
  }, [client, user.email]);

  useEffect(() => {
    void loadSummary(false);
  }, [loadSummary]);

  useEffect(() => {
    if (!modules.promoProposals) {
      setPromoProposals([]);
      setPromoLoading(false);
      return;
    }
    setPromoLoading(true);
    const unsub = subscribePromoProposals(
      (items) => {
        setPromoProposals(items);
        setPromoLoading(false);
      },
      () => {
        setPromoLoading(false);
      }
    );
    return () => unsub();
  }, [modules.promoProposals]);

  useScopedRealtime(
    client,
    Boolean(client),
    ['work_schedules', 'attendance_logs', 'customer_feedbacks', 'expiry_tracking', 'return_records', 'promotions'],
    () => {
      void loadSummary(false);
    }
  );

  const todayFallback = formatYmd(new Date());
  const tomorrowFallbackDate = (() => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return formatYmd(d);
  })();
  const tomorrowWithdrawPromos = summary?.tomorrowWithdrawPromos ?? [];
  const tomorrowWithdrawReturns = summary?.tomorrowWithdrawReturns ?? [];

  const promoAlertStats = useMemo(() => {
    const todayYmd = summary?.todayDate || todayFallback;
    const [y, m, d] = todayYmd.split('-').map(Number);
    const currentDate =
      y && m && d ? new Date(y, m - 1, d) : new Date();
    const weekday = currentDate.getDay(); // 0 = Chủ Nhật, 4 = Thứ 5
    const isPromoReportDay = weekday === 0 || weekday === 4;
    const weekdayLabel =
      weekday === 0 ? 'Chủ Nhật' : weekday === 4 ? 'Thứ Năm' : '';
    const weekBounds = getWeekBoundsYmd(todayYmd);

    const myEmail = user.email.trim().toLowerCase();
    const myShort = normalizeShortCompare(
      extractShortStaffName(user.displayName, user.email)
    );

    const myAll = promoProposals.filter((p) => {
      if (p.staffUid === user.uid || p.createdBy === user.uid) return true;
      if (myEmail && p.staffEmail.trim().toLowerCase() === myEmail) return true;
      if (
        myShort &&
        normalizeShortCompare(
          extractShortStaffName(p.staffShortName, p.staffEmail)
        ) === myShort
      ) {
        return true;
      }
      return false;
    });

    const myToday = myAll.filter((p) => p.proposalDate === todayYmd);
    const myWeek = myAll.filter(
      (p) => p.proposalDate >= weekBounds.mon && p.proposalDate <= weekBounds.sun
    );
    const myWeekPending = myWeek.filter((p) => p.status === 'pending');
    const myWeekApproved = myWeek.filter((p) => p.status === 'approved');
    const myWeekRejected = myWeek.filter((p) => p.status === 'rejected');
    const myLatestRejected =
      myWeekRejected[0] || myAll.find((p) => p.status === 'rejected') || null;

    const pendingAll = promoProposals.filter((p) => p.status === 'pending');
    const approvedAll = promoProposals.filter((p) => p.status === 'approved');
    const approvedWeek = approvedAll.filter(
      (p) => p.proposalDate >= weekBounds.mon && p.proposalDate <= weekBounds.sun
    );
    const weekAll = promoProposals.filter(
      (p) => p.proposalDate >= weekBounds.mon && p.proposalDate <= weekBounds.sun
    );

    const activeStaff = authorizedMembers.filter(
      (m) => m.active !== false
    );
    const submittedEmails = new Set(
      weekAll.map((r) => r.staffEmail.trim().toLowerCase()).filter(Boolean)
    );
    const submittedShorts = new Set(
      weekAll
        .map((r) =>
          normalizeShortCompare(
            extractShortStaffName(r.staffShortName, r.staffEmail)
          )
        )
        .filter(Boolean)
    );
    let submittedStaffCount = 0;
    for (const m of activeStaff) {
      const mEmail = m.email.trim().toLowerCase();
      const mShort = normalizeShortCompare(
        extractShortStaffName(m.displayName, m.email)
      );
      if (
        (mEmail && submittedEmails.has(mEmail)) ||
        (mShort && submittedShorts.has(mShort))
      ) {
        submittedStaffCount += 1;
      }
    }

    return {
      todayYmd,
      weekBounds,
      isPromoReportDay,
      weekdayLabel,
      myToday,
      myWeek,
      myWeekPending,
      myWeekApproved,
      myWeekRejected,
      myLatestRejected,
      pendingAll,
      approvedAll,
      approvedWeek,
      submittedStaffCount,
      totalStaffCount: activeStaff.length,
    };
  }, [
    summary?.todayDate,
    todayFallback,
    promoProposals,
    user.uid,
    user.email,
    user.displayName,
    authorizedMembers,
  ]);

  const isApprover =
    role === 'shift_lead' ||
    role === 'supervisor' ||
    role === 'store_manager';
  const isStaffUser = role === 'staff';
  const showStaffThursdaySundayAlert =
    modules.promoProposals && isStaffUser && promoAlertStats.isPromoReportDay;
  const showApproverPromoReminder = modules.promoProposals && isApprover;

  return (
    <div className="space-y-6">
      {/* Greeting Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-blue-600">
            {formatViDateLong(summary?.todayDate || todayFallback)}
          </p>
          <h2 className="mt-1 text-xl font-bold text-slate-900">
            {getGreeting()}, {user.displayName}
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Tóm tắt công việc trong ngày và các mục cần xử lý ưu tiên.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadSummary(true)}
          disabled={loading || refreshing || !client}
          className="min-h-[42px] px-4 py-2 inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`h-4 w-4 ${loading || refreshing ? 'animate-spin' : ''}`} />
          <span>Làm mới</span>
        </button>
      </div>

      {!client && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-sm text-amber-900">
          Chưa kích hoạt phiên Supabase Auth — bảng tổng hợp trực tuyến sẽ hiển thị ngay sau khi kết nối Supabase.
        </div>
      )}

      {/* Staff Thursday & Sunday CTKM Proposal Status Alert */}
      {showStaffThursdaySundayAlert && (
        <div
          className={`rounded-xl border p-4 sm:p-5 space-y-3 ${
            promoAlertStats.myToday.length === 0
              ? 'bg-amber-50/70 border-amber-300'
              : promoAlertStats.myWeekRejected.length > 0
                ? 'bg-rose-50/50 border-rose-200'
                : 'bg-emerald-50/60 border-emerald-200'
          }`}
        >
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
            <div className="flex items-start gap-3">
              <div
                className={`p-2 rounded-lg shrink-0 ${
                  promoAlertStats.myToday.length === 0
                    ? 'bg-amber-100 text-amber-700'
                    : promoAlertStats.myWeekRejected.length > 0
                      ? 'bg-rose-100 text-rose-700'
                      : 'bg-emerald-100 text-emerald-700'
                }`}
              >
                <BellRing className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Cảnh báo đề xuất CTKM · Hôm nay là {promoAlertStats.weekdayLabel}
                </h3>
                <p className="mt-1 text-xs sm:text-sm text-slate-700">
                  {promoLoading
                    ? 'Đang kiểm tra trạng thái đề xuất CTKM của bạn...'
                    : promoAlertStats.myToday.length === 0
                      ? `Bạn chưa gửi đề xuất CTKM nào trong ngày ${promoAlertStats.weekdayLabel} (${formatViDate(promoAlertStats.todayYmd)}). Vui lòng kiểm tra hàng cận date và gửi đề xuất đúng hạn.`
                      : `Bạn đã gửi ${promoAlertStats.myToday.length} đề xuất CTKM trong ngày ${promoAlertStats.weekdayLabel} hôm nay.`}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {modules.expiry && (
                <button
                  type="button"
                  onClick={() => onNavigate('expiry')}
                  className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Kiểm soát HSD
                </button>
              )}
              <button
                type="button"
                onClick={() => onNavigate('promoProposals')}
                className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-sky-600 text-white text-xs font-semibold hover:bg-sky-700 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <span>Mở Đề xuất CTKM</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {!promoLoading && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
              <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
                <span className="text-[11px] text-slate-500">Hôm nay</span>
                <p className="text-sm font-bold text-slate-900 tabular-nums">
                  {promoAlertStats.myToday.length} đề xuất
                </p>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
                <span className="text-[11px] text-slate-500">Chờ duyệt (tuần)</span>
                <p className="text-sm font-bold text-amber-700 tabular-nums">
                  {promoAlertStats.myWeekPending.length}
                </p>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
                <span className="text-[11px] text-slate-500">Đã duyệt chính thức</span>
                <p className="text-sm font-bold text-emerald-700 tabular-nums">
                  {promoAlertStats.myWeekApproved.length}
                </p>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
                <span className="text-[11px] text-slate-500">Bị từ chối (tuần)</span>
                <p className="text-sm font-bold text-rose-700 tabular-nums">
                  {promoAlertStats.myWeekRejected.length}
                </p>
              </div>
            </div>
          )}

          {promoAlertStats.myLatestRejected && (
            <div className="rounded-lg bg-white border border-rose-200 px-3 py-2 text-xs text-rose-800">
              <span className="font-semibold">
                Ghi chú không duyệt gần nhất ({promoAlertStats.myLatestRejected.productCode}):
              </span>{' '}
              {promoAlertStats.myLatestRejected.rejectionReason || 'Chưa có ghi chú'}
            </div>
          )}
        </div>
      )}

      {/* Approver Reminder: Pending Review & Official CTKM Proposals */}
      {showApproverPromoReminder && (
        <div
          className={`rounded-xl border p-4 sm:p-5 space-y-3 ${
            promoAlertStats.pendingAll.length > 0 || promoAlertStats.isPromoReportDay
              ? 'bg-sky-50/60 border-sky-200'
              : 'bg-white border-slate-200'
          }`}
        >
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-lg bg-sky-100 text-sky-700 shrink-0">
                <CheckCheck className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Nhắc nhở duyệt &amp; đề xuất CTKM chính thức
                  {promoAlertStats.isPromoReportDay
                    ? ` · ${promoAlertStats.weekdayLabel}`
                    : ''}
                </h3>
                <p className="mt-1 text-xs sm:text-sm text-slate-700">
                  {promoLoading
                    ? 'Đang tổng hợp dữ liệu đề xuất CTKM...'
                    : promoAlertStats.pendingAll.length > 0
                      ? `Hiện có ${promoAlertStats.pendingAll.length} đề xuất CTKM đang chờ Trưởng ca / Giám sát / Quản lý phê duyệt vào bảng chính thức.${
                          promoAlertStats.isPromoReportDay
                            ? ` Hôm nay là ${promoAlertStats.weekdayLabel}, vui lòng rà soát và chốt danh sách CTKM chính thức.`
                            : ''
                        }`
                      : promoAlertStats.isPromoReportDay
                        ? `Hôm nay là ${promoAlertStats.weekdayLabel} — Đã xử lý hết hàng chờ duyệt (${promoAlertStats.approvedWeek.length} mã trong bảng CTKM chính thức tuần này). Kiểm tra lại nhân sự chưa gửi nếu cần.`
                        : `Không có đề xuất CTKM tồn đọng chờ duyệt. Hiện có ${promoAlertStats.approvedWeek.length} mã trong Bảng đề xuất CTKM chính thức tuần này.`}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => onNavigate('promoProposals')}
              className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-sky-600 text-white text-xs font-semibold hover:bg-sky-700 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>Duyệt &amp; chốt CTKM chính thức</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {!promoLoading && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 pt-1">
              <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
                <span className="text-[11px] text-slate-500">Đang chờ duyệt</span>
                <p
                  className={`text-sm font-bold tabular-nums ${
                    promoAlertStats.pendingAll.length > 0
                      ? 'text-amber-700'
                      : 'text-emerald-700'
                  }`}
                >
                  {promoAlertStats.pendingAll.length} đề xuất
                </p>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
                <span className="text-[11px] text-slate-500">
                  Bảng CTKM chính thức (tuần / tổng)
                </span>
                <p className="text-sm font-bold text-sky-700 tabular-nums">
                  {promoAlertStats.approvedWeek.length}{' '}
                  <span className="text-xs font-medium text-slate-400">
                    / {promoAlertStats.approvedAll.length} mã
                  </span>
                </p>
              </div>
              <div className="col-span-2 sm:col-span-1 bg-white border border-slate-200 rounded-lg px-3 py-2">
                <span className="text-[11px] text-slate-500">
                  User đã gửi ĐX tuần này
                </span>
                <p className="text-sm font-bold text-slate-900 tabular-nums">
                  {promoAlertStats.submittedStaffCount}
                  <span className="text-xs font-medium text-slate-400">
                    /{promoAlertStats.totalStaffCount} NV
                  </span>
                </p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Primary Operational Status Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {/* Today's Schedule */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-500">Lịch làm việc hôm nay</span>
              <CalendarDays className="h-4 w-4 text-blue-600" />
            </div>
            {loading && !summary ? (
              <div className="mt-3 h-10 bg-slate-100 rounded animate-pulse" />
            ) : summary && summary.myTodaySchedules.length > 0 ? (
              <div className="mt-2.5 space-y-1.5">
                {summary.myTodaySchedules.map((s) => (
                  <div key={s.id} className="text-sm">
                    <p className="font-bold text-slate-900">
                      {s.isDayOff ? 'Nghỉ tuần (DO)' : s.title}
                    </p>
                    {!s.isDayOff && (
                      <p className="text-xs font-mono text-slate-600 tabular-nums">
                        {s.startTime} – {s.endTime}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="mt-2.5 text-sm font-medium text-slate-500">
                Chưa có ca đăng ký cho hôm nay.
              </p>
            )}
          </div>
          {modules.schedule && (
            <button
              type="button"
              onClick={() => onNavigate('schedule')}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700"
            >
              <span>Mở lịch làm việc</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Today's Attendance */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-500">Trạng thái chấm công</span>
              <Clock className="h-4 w-4 text-emerald-600" />
            </div>
            {loading && !summary ? (
              <div className="mt-3 h-10 bg-slate-100 rounded animate-pulse" />
            ) : summary?.myTodayAttendance ? (
              <div className="mt-2.5">
                <p className="text-base font-bold text-emerald-700">
                  Đã chấm công · {summary.myTodayAttendance.shiftName}
                </p>
                <p className="mt-1 text-xs font-mono text-slate-600 tabular-nums">
                  Giờ vào:{' '}
                  {new Intl.DateTimeFormat('vi-VN', {
                    hour: '2-digit',
                    minute: '2-digit',
                  }).format(new Date(summary.myTodayAttendance.checkInAt))}
                </p>
              </div>
            ) : (
              <div className="mt-2.5">
                <p className="text-base font-bold text-amber-700">Chưa chấm công hôm nay</p>
                <p className="mt-1 text-xs text-slate-500">
                  Xác nhận ca làm để ghi nhận giờ vào theo thời gian máy chủ.
                </p>
              </div>
            )}
          </div>
          {modules.attendance && (
            <button
              type="button"
              onClick={() => onNavigate('attendance')}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700"
            >
              <span>Đi tới Chấm công</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Customer Feedback Quota */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-500">Ý kiến khách hàng hôm nay</span>
              <MessageSquareText className="h-4 w-4 text-blue-600" />
            </div>
            {loading && !summary ? (
              <div className="mt-3 h-10 bg-slate-100 rounded animate-pulse" />
            ) : (
              <div className="mt-2.5">
                <p className="text-2xl font-bold text-slate-900 tabular-nums">
                  <span
                    className={
                      (summary?.myTodayFeedbackCount ?? 0) >= 2
                        ? 'text-emerald-600'
                        : 'text-amber-600'
                    }
                  >
                    {summary?.myTodayFeedbackCount ?? 0}
                  </span>
                  <span className="text-sm font-normal text-slate-500"> / 2 mục tiêu cá nhân</span>
                </p>
                <p className="mt-1 text-xs text-slate-500 tabular-nums">
                  Toàn đội hôm nay: {summary?.teamTodayFeedbackCount ?? 0} ý kiến
                </p>
              </div>
            )}
          </div>
          {modules.feedback && (
            <button
              type="button"
              onClick={() => onNavigate('feedback')}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700"
            >
              <span>Gửi &amp; xem ý kiến KH</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Actionable Operational Alerts */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <h3 className="text-sm font-bold text-slate-900">Cảnh báo cần xử lý</h3>
        <div className="mt-4 grid grid-cols-1 md:grid-cols-3 gap-4">
          <button
            type="button"
            disabled={!modules.expiry}
            onClick={() => modules.expiry && onNavigate('expiry')}
            className="text-left border border-slate-200 rounded-xl p-4 hover:bg-slate-50 transition-colors disabled:opacity-60"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-600">Hàng sắp hết hạn (≤ 30 ngày)</span>
              <AlertTriangle className="h-4 w-4 text-amber-600" />
            </div>
            <p className="mt-2 text-2xl font-bold text-amber-700 tabular-nums">
              {loading && !summary ? '—' : summary?.expiringSoonCount ?? 0}
            </p>
            <p className="mt-1 text-xs text-slate-500">Kiểm tra hạn sử dụng &amp; chính sách đổi trả</p>
          </button>

          <button
            type="button"
            disabled={!modules.returns}
            onClick={() => modules.returns && onNavigate('returns')}
            className="text-left border border-slate-200 rounded-xl p-4 hover:bg-slate-50 transition-colors disabled:opacity-60"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-600">Đơn đổi trả đang xử lý</span>
              <RotateCcw className="h-4 w-4 text-red-600" />
            </div>
            <p className="mt-2 text-2xl font-bold text-slate-900 tabular-nums">
              {loading && !summary ? '—' : summary?.processingReturnsCount ?? 0}
            </p>
            <p className="mt-1 text-xs text-slate-500">Cập nhật tiến độ với nhà cung cấp</p>
          </button>

          <button
            type="button"
            disabled={!modules.promotions}
            onClick={() => modules.promotions && onNavigate('promotions')}
            className="text-left border border-slate-200 rounded-xl p-4 hover:bg-slate-50 transition-colors disabled:opacity-60"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-600">Khuyến mãi đang chạy</span>
              <Tag className="h-4 w-4 text-emerald-600" />
            </div>
            <p className="mt-2 text-2xl font-bold text-emerald-700 tabular-nums">
              {loading && !summary ? '—' : summary?.activePromosCount ?? 0}
            </p>
            <p className="mt-1 text-xs text-slate-500">Theo dõi giá KM &amp; tồn HSD ngắn</p>
          </button>
        </div>
      </div>

      {/* Tomorrow Withdrawal Alert for Promotions */}
      <div className="bg-white border border-red-200 rounded-xl p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-lg bg-red-50 text-red-600 shrink-0">
              <PackageX className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-bold text-slate-900">
                  Cảnh báo rút huỷ hàng
                </h3>
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-800 tabular-nums">
                  {loading && !summary ? '—' : tomorrowWithdrawPromos.length} mã
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-600">
                Các mã hàng trong Chương trình khuyến mãi có hạn sử dụng vào ngày tiếp theo (
                <span className="font-mono font-semibold text-slate-800 tabular-nums">
                  {formatViDate(summary?.tomorrowDate || tomorrowFallbackDate)}
                </span>
                ).
              </p>
            </div>
          </div>

          {modules.promotions && (
            <button
              type="button"
              onClick={() => onNavigate('promotions')}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700 hover:text-red-800 whitespace-nowrap shrink-0"
            >
              <span>Mở Chương trình KM</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {loading && !summary ? (
          <div className="mt-4 h-16 bg-slate-100 rounded-lg animate-pulse" />
        ) : tomorrowWithdrawPromos.length === 0 ? (
          <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
            Không có mã hàng khuyến mãi nào có hạn sử dụng vào ngày mai (
            <span className="font-mono tabular-nums">
              {formatViDate(summary?.tomorrowDate || tomorrowFallbackDate)}
            </span>
            ).
          </div>
        ) : (
          <>
            {/* Desktop table */}
            <div className="hidden md:block mt-4 overflow-x-auto border border-red-100 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-red-50/70 text-slate-700 font-semibold border-b border-red-100">
                  <tr>
                    <th className="py-2.5 px-3 whitespace-nowrap">Mã hàng</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Mã vạch</th>
                    <th className="py-2.5 px-3 min-w-[200px]">Tên hàng</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">SL</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">HSD</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Tỷ lệ KM</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Giá KM</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Người PT</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Trạng thái</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {tomorrowWithdrawPromos.map((item) => (
                    <tr key={item.id} className="hover:bg-red-50/30">
                      <td className="py-2.5 px-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                        {item.productCode}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-600 whitespace-nowrap">
                        {item.barcode || '—'}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">
                        <span>{item.productName || '—'}</span>
                        {item.hasBBadge && (
                          <span className="ml-1 inline-flex items-center justify-center h-4 min-w-[16px] px-1 rounded bg-amber-100 border border-amber-300 text-[10px] font-bold text-amber-900">
                            B
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                        {item.quantity} {item.unit}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-bold text-red-700 tabular-nums whitespace-nowrap">
                        {formatViDate(item.expDate)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold text-emerald-700 tabular-nums whitespace-nowrap">
                        {formatDiscountRateLabel(item.discountRate)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-700 tabular-nums whitespace-nowrap">
                        {item.promoPrice.toLocaleString('vi-VN')} đ
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-slate-800 whitespace-nowrap">
                        {extractShortStaffName(item.ptCode) || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            item.status === 'active'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {item.status === 'active' ? 'Đang áp dụng' : 'Sắp diễn ra'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile cards */}
            <div className="md:hidden mt-4 space-y-2.5">
              {tomorrowWithdrawPromos.map((item) => (
                <div
                  key={`m-${item.id}`}
                  className="border border-red-200 bg-red-50/30 rounded-lg p-3 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-bold text-slate-900">
                      {item.productCode}
                    </span>
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                        item.status === 'active'
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {item.status === 'active' ? 'Đang áp dụng' : 'Sắp diễn ra'}
                    </span>
                  </div>
                  <p className="font-semibold text-slate-900 leading-snug">
                    {item.productName || '—'}
                    {item.hasBBadge && (
                      <span className="ml-1 inline-flex items-center justify-center h-4 min-w-[16px] px-1 rounded bg-amber-100 border border-amber-300 text-[10px] font-bold text-amber-900">
                        B
                      </span>
                    )}
                  </p>
                  {item.barcode && (
                    <p className="font-mono text-slate-500">Mã vạch: {item.barcode}</p>
                  )}
                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1.5 border-t border-red-100">
                    <div>
                      <span className="text-slate-500">HSD rút huỷ: </span>
                      <strong className="font-mono text-red-700 tabular-nums">
                        {formatViDate(item.expDate)}
                      </strong>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-500">SL: </span>
                      <strong className="font-mono text-slate-900 tabular-nums">
                        {item.quantity} {item.unit}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-500">KM: </span>
                      <strong className="font-mono text-emerald-700 tabular-nums">
                        {formatDiscountRateLabel(item.discountRate)} · {item.promoPrice.toLocaleString('vi-VN')} đ
                      </strong>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-500">Người PT: </span>
                      <strong className="text-slate-900">
                        {extractShortStaffName(item.ptCode) || '—'}
                      </strong>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Tomorrow Withdrawal Alert for Goods Returns */}
      <div className="bg-white border border-amber-200 rounded-xl p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-lg bg-amber-50 text-amber-700 shrink-0">
              <RotateCcw className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-bold text-slate-900">
                  Cảnh báo rút hàng đổi trả
                </h3>
                <span className="text-xs font-semibold text-amber-800 tabular-nums">
                  · {loading && !summary ? '—' : tomorrowWithdrawReturns.length} mã hàng
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-600">
                Các mã hàng trong Đổi trả hàng hóa (đang xử lý) có hạn sử dụng vào ngày tiếp theo (
                <span className="font-mono font-semibold text-slate-800 tabular-nums">
                  {formatViDate(summary?.tomorrowDate || tomorrowFallbackDate)}
                </span>
                ).
              </p>
            </div>
          </div>

          {modules.returns && (
            <button
              type="button"
              onClick={() => onNavigate('returns')}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700 hover:text-amber-800 whitespace-nowrap shrink-0"
            >
              <span>Mở Đổi trả hàng hóa</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {loading && !summary ? (
          <div className="mt-4 h-16 bg-slate-100 rounded-lg animate-pulse" />
        ) : tomorrowWithdrawReturns.length === 0 ? (
          <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
            Không có mã hàng đổi trả nào có hạn sử dụng vào ngày mai (
            <span className="font-mono tabular-nums">
              {formatViDate(summary?.tomorrowDate || tomorrowFallbackDate)}
            </span>
            ).
          </div>
        ) : (
          <>
            {/* Desktop table */}
            <div className="hidden md:block mt-4 overflow-x-auto border border-amber-100 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-amber-50/70 text-slate-700 font-semibold border-b border-amber-100">
                  <tr>
                    <th className="py-2.5 px-3 min-w-[180px]">Tên NCC HT</th>
                    <th className="py-2.5 px-3 min-w-[240px]">Hàng đổi trả</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">HSD rút đổi trả</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Hình thức đổi trả</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Ngày báo</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Người PT</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Tiến độ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {tomorrowWithdrawReturns.map((item) => (
                    <tr key={item.id} className="hover:bg-amber-50/30">
                      <td className="py-2.5 px-3 font-semibold text-slate-900">
                        {item.supplierSystemName || '—'}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">
                        {item.itemSummary}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-bold text-amber-700 tabular-nums whitespace-nowrap">
                        {formatViDate(item.expDate)}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">
                        {item.returnMethod || '—'}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-600 tabular-nums whitespace-nowrap">
                        {item.reportedDate ? formatViDate(item.reportedDate) : '—'}
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-slate-800 whitespace-nowrap">
                        {extractShortStaffName(item.ptCode) || '—'}
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-amber-800 whitespace-nowrap">
                        Đang xử lý
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile cards */}
            <div className="md:hidden mt-4 space-y-2.5">
              {tomorrowWithdrawReturns.map((item) => (
                <div
                  key={`m-${item.id}`}
                  className="border border-amber-200 bg-amber-50/30 rounded-lg p-3 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900">
                      {item.supplierSystemName || '—'}
                    </span>
                    <span className="font-semibold text-amber-800 whitespace-nowrap">
                      Đang xử lý
                    </span>
                  </div>
                  <p className="font-medium text-slate-900 leading-snug">
                    {item.itemSummary}
                  </p>
                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1.5 border-t border-amber-100">
                    <div>
                      <span className="text-slate-500">HSD rút đổi trả: </span>
                      <strong className="font-mono text-amber-700 tabular-nums">
                        {formatViDate(item.expDate)}
                      </strong>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-500">Người PT: </span>
                      <strong className="text-slate-900">
                        {extractShortStaffName(item.ptCode) || '—'}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-500">Hình thức: </span>
                      <strong className="text-slate-800">
                        {item.returnMethod || '—'}
                      </strong>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-500">Ngày báo: </span>
                      <strong className="font-mono text-slate-800 tabular-nums">
                        {item.reportedDate ? formatViDate(item.reportedDate) : '—'}
                      </strong>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
