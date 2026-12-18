import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { useEffect, useRef } from 'react';
import { appCache } from './cache';
import { SUPER_ADMIN_EMAIL, extractShortStaffName, normalizeEmail } from './permissions';
import { normalizePromoCodeKey } from './promoUtils';
import { extractReturnWithdrawalAlerts } from './returnUtils';
import {
  formatSupabaseReadError,
  formatSupabaseWriteError,
  isMissingColumnError,
  isRangeNotSatisfiableError,
  isStatementTimeoutError,
  requireAuthenticatedSession,
} from './supabase';
import type {
  AttendanceNoteEntry,
  AttendanceRecord,
  CustomerFeedback,
  ExpiryTrackingItem,
  LeaveRulesConfig,
  ProductCatalogItem,
  PromotionItem,
  ReturnRecordItem,
  ReturnWithdrawalAlertItem,
  ShiftDefinition,
  StorageFileEntry,
  SupplierPolicyItem,
  UserProfileRecord,
} from '../types';

export const STORAGE_BUCKET = 'internal-media';

// ============================================================================
// Client Operation Telemetry Counter (Honest client-side op count, NOT Supabase server quota)
// ============================================================================
let clientDbOpsCount = 0;
const opsListeners = new Set<(count: number) => void>();

export function recordClientDbOp(delta = 1) {
  clientDbOpsCount += delta;
  opsListeners.forEach((fn) => fn(clientDbOpsCount));
}

export function getClientDbOpsCount(): number {
  return clientDbOpsCount;
}

export function subscribeClientDbOps(fn: (count: number) => void): () => void {
  opsListeners.add(fn);
  return () => opsListeners.delete(fn);
}

async function runPagedQueryWithTimeoutFallback<Row extends Record<string, unknown>>(
  buildQuery: (
    countMode: 'exact' | 'estimated' | undefined,
    from: number,
    to: number
  ) => PromiseLike<{
    data: unknown[] | null;
    count: number | null;
    error: { message?: string; code?: string } | null;
  }>,
  page: number,
  pageSize: number,
  contextLabel: string
): Promise<{ rows: Row[]; total: number; clampedPage?: number; error?: string }> {
  const safePageSize = Math.max(1, Math.floor(pageSize || 25));
  const safePage = Math.max(1, Math.floor(page || 1));

  const execRange = async (fromOffset: number, toOffset: number) => {
    let res = await buildQuery('exact', fromOffset, toOffset);
    let estimatedTotal: number | null = res.count ?? null;

    if (res.error && isStatementTimeoutError(res.error.message)) {
      recordClientDbOp();
      res = await buildQuery('estimated', fromOffset, toOffset);
      estimatedTotal = res.count ?? null;

      if (res.error && isStatementTimeoutError(res.error.message)) {
        recordClientDbOp();
        res = await buildQuery(undefined, fromOffset, toOffset);
        if (!res.error) {
          const list = (res.data || []) as Row[];
          estimatedTotal =
            list.length < safePageSize
              ? fromOffset + list.length
              : fromOffset + list.length + safePageSize;
        }
      }
    }

    return {
      rows: (res.data || []) as Row[],
      total: estimatedTotal ?? (res.data?.length ?? 0),
      error: res.error,
    };
  };

  const from = (safePage - 1) * safePageSize;
  const to = from + safePageSize - 1;
  const initial = await execRange(from, to);

  if (!initial.error) {
    return {
      rows: initial.rows,
      total: initial.total,
    };
  }

  if (!isRangeNotSatisfiableError(initial.error.message, initial.error.code)) {
    return {
      rows: [],
      total: 0,
      error: formatSupabaseReadError(initial.error.message, contextLabel),
    };
  }

  // PostgREST returns 416 (PGRST103) when offset >= totalRows; clamp safely without error
  if (safePage <= 1) {
    return { rows: [], total: 0 };
  }

  recordClientDbOp();
  const pageOne = await execRange(0, safePageSize - 1);
  if (pageOne.error) {
    if (isRangeNotSatisfiableError(pageOne.error.message, pageOne.error.code)) {
      return { rows: [], total: 0, clampedPage: 1 };
    }
    return {
      rows: [],
      total: 0,
      error: formatSupabaseReadError(pageOne.error.message, contextLabel),
    };
  }

  if (pageOne.total <= safePageSize) {
    return {
      rows: pageOne.rows,
      total: pageOne.total,
      clampedPage: 1,
    };
  }

  const lastPage = Math.max(1, Math.ceil(pageOne.total / safePageSize));
  if (lastPage <= 1) {
    return {
      rows: pageOne.rows,
      total: pageOne.total,
      clampedPage: 1,
    };
  }

  recordClientDbOp();
  const lastFrom = (lastPage - 1) * safePageSize;
  const lastTo = lastFrom + safePageSize - 1;
  const clamped = await execRange(lastFrom, lastTo);
  if (!clamped.error) {
    return {
      rows: clamped.rows,
      total: clamped.total,
      clampedPage: lastPage,
    };
  }

  return {
    rows: pageOne.rows,
    total: pageOne.total,
    clampedPage: 1,
  };
}

async function fetchAllRowsInChunks<Row extends Record<string, unknown>>(
  fetchRange: (
    from: number,
    to: number
  ) => PromiseLike<{ data: unknown[] | null; error: { message?: string; code?: string } | null }>,
  maxRows = 5000,
  initialChunkSize = 1000
): Promise<{ rows: Row[]; error?: { message?: string; code?: string } | null }> {
  const collected: Row[] = [];
  let chunkSize = initialChunkSize;
  let offset = 0;

  while (offset < maxRows) {
    const end = Math.min(maxRows - 1, offset + chunkSize - 1);
    const { data, error } = await fetchRange(offset, end);
    if (error) {
      if (isRangeNotSatisfiableError(error.message, error.code)) {
        break;
      }
      if (isStatementTimeoutError(error.message) && chunkSize > 250) {
        chunkSize = 250;
        recordClientDbOp();
        continue;
      }
      return { rows: collected, error };
    }
    const batch = (data || []) as Row[];
    collected.push(...batch);
    if (batch.length < end - offset + 1) {
      break;
    }
    offset += batch.length;
    recordClientDbOp();
  }

  return { rows: collected, error: null };
}

async function runCountHeadWithFallback(
  buildHeadQuery: (
    countMode: 'exact' | 'estimated'
  ) => PromiseLike<{ count: number | null; error: { message?: string } | null }>
): Promise<number> {
  const res = await buildHeadQuery('exact');
  if (!res.error) return res.count ?? 0;
  if (isStatementTimeoutError(res.error.message)) {
    const est = await buildHeadQuery('estimated');
    if (!est.error) return est.count ?? 0;
  }
  return 0;
}

function expandCodeCaseVariants(codes: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of codes) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    for (const variant of [trimmed, trimmed.toLowerCase(), trimmed.toUpperCase()]) {
      if (!seen.has(variant)) {
        seen.add(variant);
        out.push(variant);
      }
    }
  }
  return out;
}

async function runInConcurrencyBatches<T, R>(
  items: T[],
  batchSize: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const chunkResults = await Promise.all(slice.map((item) => worker(item)));
    results.push(...chunkResults);
  }
  return results;
}

// ============================================================================
// Scoped Realtime Cache Invalidation + Hook (Debounced + Tab-Visibility Aware)
// ============================================================================
export function invalidateCacheForTable(table: string): void {
  switch (table) {
    case 'product_catalog':
      appCache.invalidatePrefix('catalog:');
      appCache.invalidatePrefix('overview:');
      break;
    case 'supplier_policies':
      appCache.invalidatePrefix('policies:');
      break;
    case 'shift_definitions':
      appCache.invalidatePrefix('shifts:');
      break;
    case 'system_settings':
      appCache.invalidatePrefix('settings:');
      break;
    case 'user_profiles':
    case 'staff_profile_overrides':
    case 'user_access':
      appCache.invalidatePrefix('profiles:');
      appCache.invalidatePrefix('staff:short_options');
      break;
    case 'work_schedules':
    case 'attendance_logs':
    case 'customer_feedbacks':
    case 'expiry_tracking':
    case 'return_records':
    case 'promotions':
      appCache.invalidatePrefix('overview:');
      break;
    default:
      break;
  }
}

export function useScopedRealtime(
  client: SupabaseClient | null,
  enabled: boolean,
  tables: string[],
  onChange: () => void,
  debounceMs = 450
) {
  const tablesKey = tables.join(',');
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!client || !enabled || tables.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    let visTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingWhileHidden = false;

    const triggerRefresh = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        pendingWhileHidden = true;
        return;
      }
      pendingWhileHidden = false;
      onChangeRef.current();
    };

    const scheduleRefresh = (table: string) => {
      invalidateCacheForTable(table);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        triggerRefresh();
      }, debounceMs);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden && pendingWhileHidden) {
        if (timer) clearTimeout(timer);
        timer = null;
        if (visTimer) clearTimeout(visTimer);
        // Let the browser complete tab/app viewport & scroll restoration before applying React updates
        visTimer = setTimeout(() => {
          visTimer = null;
          triggerRefresh();
        }, 180);
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    const channelName = `scoped-${tablesKey}-${Math.random().toString(36).slice(2, 7)}`;
    let channel: RealtimeChannel = client.channel(channelName);
    for (const table of tables) {
      channel = channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table },
        () => {
          scheduleRefresh(table);
        }
      );
    }
    channel.subscribe();

    return () => {
      if (timer) clearTimeout(timer);
      if (visTimer) clearTimeout(visTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      void client.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, enabled, tablesKey, debounceMs]);
}

// ============================================================================
// Reference Settings & Shift Definitions (Cached with targeted invalidation)
// ============================================================================
export const DEFAULT_LEAVE_RULES: LeaveRulesConfig = {
  maxDoPerWeek: 2,
  weekdayMaxDo: 2,
  weekendMaxDo: 1,
  requireAdminOverride: true,
};

export async function fetchLeaveRules(client: SupabaseClient): Promise<LeaveRulesConfig> {
  const cached = appCache.get<LeaveRulesConfig>('settings:leave_rules');
  if (cached) return cached;

  recordClientDbOp();
  const { data, error } = await client
    .from('system_settings')
    .select('key,value')
    .eq('key', 'leave_rules')
    .maybeSingle();

  if (error || !data) return DEFAULT_LEAVE_RULES;
  const raw = (data.value || {}) as Record<string, unknown>;
  const parsed: LeaveRulesConfig = {
    maxDoPerWeek: Number(raw.max_do_per_week ?? 2),
    weekdayMaxDo: Number(raw.weekday_max_do ?? 2),
    weekendMaxDo: Number(raw.weekend_max_do ?? 1),
    requireAdminOverride: Boolean(raw.require_admin_override ?? true),
  };
  appCache.set('settings:leave_rules', parsed, 180_000);
  return parsed;
}

export async function saveLeaveRules(
  client: SupabaseClient,
  rules: LeaveRulesConfig,
  actorEmail: string
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const { error } = await client.from('system_settings').upsert(
    {
      key: 'leave_rules',
      value: {
        max_do_per_week: rules.maxDoPerWeek,
        weekday_max_do: rules.weekdayMaxDo,
        weekend_max_do: rules.weekendMaxDo,
        require_admin_override: rules.requireAdminOverride,
      },
      updated_by: authCheck.email || normalizeEmail(actorEmail),
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'key' }
  );
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'system_settings',
        'Không thể lưu cấu hình ngày nghỉ DO.'
      ),
    };
  }
  appCache.invalidatePrefix('settings:');
  return {};
}

export async function fetchShiftDefinitions(
  client: SupabaseClient
): Promise<ShiftDefinition[]> {
  const cached = appCache.get<ShiftDefinition[]>('shifts:all');
  if (cached) return cached;

  recordClientDbOp();
  const { data, error } = await client
    .from('shift_definitions')
    .select('id,code,name,start_time,end_time,is_day_off,sort_order,active,created_at,updated_at')
    .order('sort_order', { ascending: true });

  if (error || !data) return [];
  const mapped: ShiftDefinition[] = data.map((r) => ({
    id: String(r.id),
    code: String(r.code),
    name: String(r.name),
    startTime: String(r.start_time),
    endTime: String(r.end_time),
    isDayOff: Boolean(r.is_day_off),
    sortOrder: Number(r.sort_order ?? 1),
    active: Boolean(r.active ?? true),
    createdAt: r.created_at ? String(r.created_at) : null,
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  }));
  appCache.set('shifts:all', mapped, 180_000);
  return mapped;
}

export async function saveShiftDefinition(
  client: SupabaseClient,
  shift: {
    id?: string;
    code: string;
    name: string;
    startTime: string;
    endTime: string;
    isDayOff: boolean;
    sortOrder: number;
    active: boolean;
  }
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const id = shift.id || `shift-${shift.code.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
  const { error } = await client.from('shift_definitions').upsert(
    {
      id,
      code: shift.code.trim().toUpperCase(),
      name: shift.name.trim(),
      start_time: shift.isDayOff ? '00:00' : shift.startTime,
      end_time: shift.isDayOff ? '00:00' : shift.endTime,
      is_day_off: shift.isDayOff,
      sort_order: shift.sortOrder,
      active: shift.active,
    },
    { onConflict: 'id' }
  );
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'shift_definitions',
        'Không thể lưu định nghĩa ca làm.'
      ),
    };
  }
  appCache.invalidatePrefix('shifts:');
  return {};
}

export async function deleteShiftDefinition(
  client: SupabaseClient,
  id: string
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const { error } = await client.from('shift_definitions').delete().eq('id', id);
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'shift_definitions',
        'Không thể xóa định nghĩa ca làm.'
      ),
    };
  }
  appCache.invalidatePrefix('shifts:');
  return {};
}

// ============================================================================
// Overview Lightweight Queries (Counts & Today Targeted Rows Only)
// ============================================================================
export interface OverviewSummary {
  todayDate: string;
  tomorrowDate: string;
  myTodaySchedules: Array<{ id: string; title: string; startTime: string; endTime: string; isDayOff: boolean; status: string }>;
  myTodayAttendance: { id: string; shiftName: string; checkInAt: string; status: string } | null;
  myTodayFeedbackCount: number;
  teamTodayFeedbackCount: number;
  expiringSoonCount: number;
  processingReturnsCount: number;
  activePromosCount: number;
  tomorrowWithdrawPromos: PromotionItem[];
  tomorrowWithdrawReturns: ReturnWithdrawalAlertItem[];
}

export async function fetchOverviewSummary(
  client: SupabaseClient,
  email: string,
  forceRefresh = false
): Promise<OverviewSummary> {
  const cleanEmail = normalizeEmail(email);
  const cacheKey = `overview:${cleanEmail}`;
  if (!forceRefresh) {
    const cached = appCache.get<OverviewSummary>(cacheKey);
    if (cached) return cached;
  }

  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
    today.getDate()
  ).padStart(2, '0')}`;
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(
    tomorrow.getDate()
  ).padStart(2, '0')}`;
  const in30Days = new Date(today);
  in30Days.setDate(in30Days.getDate() + 30);
  const thresholdStr = `${in30Days.getFullYear()}-${String(in30Days.getMonth() + 1).padStart(2, '0')}-${String(
    in30Days.getDate()
  ).padStart(2, '0')}`;

  recordClientDbOp(9);
  const [
    schedResInitial,
    attRes,
    myFbCount,
    teamFbCount,
    expCount,
    retCount,
    promoCount,
    tomorrowPromosRes,
    processingReturnsRes,
  ] = await Promise.all([
    client
      .from('work_schedules')
      .select('id,title,start_time,end_time,is_day_off,status')
      .eq('work_date', todayStr)
      .ilike('owner_email', cleanEmail)
      .neq('status', 'cancelled')
      .limit(50),
    client
      .from('attendance_logs')
      .select('id,shift_name,check_in_at,status')
      .eq('work_date', todayStr)
      .ilike('owner_email', cleanEmail)
      .order('check_in_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    runCountHeadWithFallback((countMode) =>
      client
        .from('customer_feedbacks')
        .select('id', { count: countMode, head: true })
        .eq('feedback_date', todayStr)
        .ilike('owner_email', cleanEmail)
    ),
    runCountHeadWithFallback((countMode) =>
      client
        .from('customer_feedbacks')
        .select('id', { count: countMode, head: true })
        .eq('feedback_date', todayStr)
    ),
    runCountHeadWithFallback((countMode) =>
      client
        .from('expiry_tracking')
        .select('id', { count: countMode, head: true })
        .lte('exp_date', thresholdStr)
    ),
    runCountHeadWithFallback((countMode) =>
      client
        .from('return_records')
        .select('id', { count: countMode, head: true })
        .eq('progress', 'processing')
    ),
    runCountHeadWithFallback((countMode) =>
      client
        .from('promotions')
        .select('id', { count: countMode, head: true })
        .eq('status', 'active')
    ),
    client
      .from('promotions')
      .select(
        'id,product_code,barcode,product_name,has_b_badge,unit,exp_date,quantity,discount_rate,regular_price,promo_price,pt_code,status,updated_by,created_at,updated_at'
      )
      .eq('exp_date', tomorrowStr)
      .neq('status', 'ended')
      .order('product_code', { ascending: true })
      .limit(200),
    fetchAllRowsInChunks(
      (from, to) =>
        client
          .from('return_records')
          .select(RETURN_COLUMNS_LEGACY)
          .eq('progress', 'processing')
          .order('reported_date', { ascending: true })
          .range(from, to),
      5000,
      1000
    ),
  ]);

  let schedRes = schedResInitial;
  if (
    schedRes.error &&
    isMissingColumnError(
      schedRes.error.message,
      (schedRes.error as { code?: string }).code
    )
  ) {
    const fallbackSched = await client
      .from('work_schedules')
      .select('id,title,start_time,end_time,status')
      .eq('work_date', todayStr)
      .ilike('owner_email', cleanEmail)
      .neq('status', 'cancelled')
      .limit(50);
    if (!fallbackSched.error && fallbackSched.data) {
      schedRes = {
        ...fallbackSched,
        data: fallbackSched.data.map((r) => ({ ...r, is_day_off: false })),
      } as typeof schedResInitial;
    }
  }

  const tomorrowWithdrawPromos = !tomorrowPromosRes.error && tomorrowPromosRes.data
    ? tomorrowPromosRes.data.map((r) => mapPromotion(r as Record<string, unknown>))
    : [];

  const processingReturnRecords = !processingReturnsRes.error
    ? processingReturnsRes.rows.map((r) => mapReturnRecord(r))
    : [];
  const tomorrowWithdrawReturns = extractReturnWithdrawalAlerts(
    processingReturnRecords,
    tomorrowStr
  );

  const summary: OverviewSummary = {
    todayDate: todayStr,
    tomorrowDate: tomorrowStr,
    myTodaySchedules: (schedRes.data || []).map((r) => ({
      id: String(r.id),
      title: String(r.title),
      startTime: String(r.start_time),
      endTime: String(r.end_time),
      isDayOff: Boolean(r.is_day_off),
      status: String(r.status),
    })),
    myTodayAttendance: attRes.data
      ? {
          id: String(attRes.data.id),
          shiftName: String(attRes.data.shift_name),
          checkInAt: String(attRes.data.check_in_at),
          status: String(attRes.data.status),
        }
      : null,
    myTodayFeedbackCount: myFbCount,
    teamTodayFeedbackCount: teamFbCount,
    expiringSoonCount: expCount,
    processingReturnsCount: retCount,
    activePromosCount: promoCount,
    tomorrowWithdrawPromos,
    tomorrowWithdrawReturns,
  };
  appCache.set(cacheKey, summary, 20_000);
  return summary;
}

// ============================================================================
// Staff Profiles (Nhân sự)
// ============================================================================
export async function fetchUserProfiles(
  client: SupabaseClient,
  forceRefresh = false
): Promise<UserProfileRecord[]> {
  if (!forceRefresh) {
    const cached = appCache.get<UserProfileRecord[]>('profiles:all');
    if (cached) return cached;
  }

  recordClientDbOp();
  let { data, error } = await client
    .from('user_profiles')
    .select(
      'id,email,display_name,position,avatar_url,avatar_path,birth_date,gender,phone,updated_at'
    )
    .order('display_name', { ascending: true })
    .limit(500);

  if (
    error &&
    isMissingColumnError(error.message, (error as { code?: string }).code)
  ) {
    const midFallback = await client
      .from('user_profiles')
      .select('id,email,display_name,avatar_url,avatar_path,birth_date,gender,phone,updated_at')
      .order('display_name', { ascending: true })
      .limit(500);
    data = midFallback.data as typeof data;
    error = midFallback.error;

    if (
      error &&
      isMissingColumnError(error.message, (error as { code?: string }).code)
    ) {
      const coreFallback = await client
        .from('user_profiles')
        .select('id,email,display_name,avatar_url,updated_at')
        .order('display_name', { ascending: true })
        .limit(500);
      data = coreFallback.data as typeof data;
      error = coreFallback.error;
    }
  }

  const byEmail = new Map<string, UserProfileRecord>();
  if (!error && Array.isArray(data)) {
    for (const r of data as Array<Record<string, unknown>>) {
      const email = normalizeEmail(String(r.email || ''));
      const mappedRow: UserProfileRecord = {
        id: String(r.id),
        email,
        displayName: String(r.display_name || ''),
        position: String(r.position || ''),
        avatarUrl: String(r.avatar_url || ''),
        avatarPath: String(r.avatar_path || ''),
        birthDate: String(r.birth_date || ''),
        gender: String(r.gender || ''),
        phone: String(r.phone || ''),
        updatedAt: r.updated_at ? String(r.updated_at) : null,
      };
      byEmail.set(email || mappedRow.id, mappedRow);
    }
  }

  try {
    const { data: ovData, error: ovErr } = await client
      .from('staff_profile_overrides')
      .select('email,display_name,position,birth_date,gender,phone,updated_at')
      .limit(500);
    if (!ovErr && Array.isArray(ovData)) {
      for (const r of ovData as Array<Record<string, unknown>>) {
        const email = normalizeEmail(String(r.email || ''));
        if (!email || byEmail.has(email)) continue;
        byEmail.set(email, {
          id: `override:${email}`,
          email,
          displayName: String(r.display_name || ''),
          position: String(r.position || ''),
          avatarUrl: '',
          avatarPath: '',
          birthDate: String(r.birth_date || ''),
          gender: String(r.gender || ''),
          phone: String(r.phone || ''),
          updatedAt: r.updated_at ? String(r.updated_at) : null,
        });
      }
    }
  } catch {
    // Migration 009 not yet applied — ignore overrides table safely
  }

  const mapped = Array.from(byEmail.values()).sort((a, b) =>
    (a.displayName || a.email).localeCompare(b.displayName || b.email, 'vi')
  );
  if (mapped.length > 0) {
    appCache.set('profiles:all', mapped, 60_000);
  }
  return mapped;
}

export interface AuthorizedStaffOption {
  email: string;
  displayName: string;
  shortName: string;
  role?: string;
  position?: string;
}

export async function fetchAuthorizedStaffOptions(
  client: SupabaseClient,
  fallbackMembers: Array<{ email: string; displayName: string; active: boolean; role?: string }> = [],
  forceRefresh = false
): Promise<AuthorizedStaffOption[]> {
  if (forceRefresh) {
    appCache.invalidatePrefix('staff:short_options');
  } else if (fallbackMembers.length === 0) {
    const cached = appCache.get<AuthorizedStaffOption[]>('staff:short_options');
    if (cached && cached.length > 0) return cached;
  }

  const inactiveEmails = new Set<string>();
  const activeFallbackEmails = new Set<string>();
  for (const m of fallbackMembers) {
    const em = normalizeEmail(m.email);
    if (!em) continue;
    if (m.active) activeFallbackEmails.add(em);
    else inactiveEmails.add(em);
  }

  const byEmail = new Map<string, AuthorizedStaffOption>();
  const register = (
    emailRaw: string,
    nameRaw: string,
    role?: string,
    preferIncoming = false,
    positionRaw?: string
  ) => {
    const email = normalizeEmail(emailRaw);
    if (email && inactiveEmails.has(email)) return;
    if (
      fallbackMembers.length > 0 &&
      email &&
      activeFallbackEmails.size > 0 &&
      !activeFallbackEmails.has(email)
    ) {
      return;
    }

    const displayName = String(nameRaw || '').trim();
    const position = String(positionRaw || '').trim();
    const shortName = extractShortStaffName(displayName, email);
    if (!shortName) return;
    const key = email || shortName.toLowerCase();
    const prev = byEmail.get(key);
    if (
      !prev ||
      preferIncoming ||
      (!prev.displayName && displayName) ||
      (!prev.role && role) ||
      (!prev.position && position)
    ) {
      byEmail.set(key, {
        email,
        displayName: displayName || prev?.displayName || shortName,
        shortName: extractShortStaffName(displayName || prev?.displayName || '', email) || shortName,
        role: role || prev?.role,
        position: position || prev?.position || '',
      });
    }
  };

  for (const m of fallbackMembers) {
    if (m.active) {
      register(m.email, m.displayName, m.role, true);
    }
  }

  let rpcLoaded = false;
  let rpcHasPositionCol = false;
  try {
    recordClientDbOp();
    const { data, error } = await client.rpc('get_authorized_staff_directory');
    if (!error && Array.isArray(data) && data.length > 0) {
      rpcLoaded = true;
      rpcHasPositionCol = Object.prototype.hasOwnProperty.call(data[0], 'position');
      for (const row of data as Array<Record<string, unknown>>) {
        const incomingName = String(row.display_name || '').trim();
        const incomingPosition = String(row.position || '').trim();
        register(
          String(row.email || ''),
          incomingName,
          String(row.role || ''),
          Boolean(incomingName),
          incomingPosition
        );
      }
    }
  } catch {
    // RPC 007/009 not yet applied — fall back seamlessly to user_profiles + fallbackMembers
  }

  if (!rpcLoaded || !rpcHasPositionCol || byEmail.size === 0) {
    const profiles = await fetchUserProfiles(client, forceRefresh);
    for (const p of profiles) {
      const incomingName = (p.displayName || '').trim();
      const incomingPosition = (p.position || '').trim();
      register(
        p.email,
        incomingName,
        undefined,
        Boolean(incomingName),
        incomingPosition
      );
    }
  }

  const list = Array.from(byEmail.values()).sort((a, b) =>
    a.shortName.localeCompare(b.shortName, 'vi')
  );
  if (list.length > 0 && fallbackMembers.length === 0) {
    appCache.set('staff:short_options', list, 60_000);
  }
  return list;
}

export async function updateMyProfileDetails(
  client: SupabaseClient,
  _uid: string,
  email: string,
  updates: {
    displayName: string;
    position?: string;
    birthDate: string;
    gender: string;
    phone: string;
    avatarPath?: string;
    avatarUrl?: string;
  }
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  const actorEmail = authCheck.email || normalizeEmail(email);
  const trimmedPosition = (updates.position ?? '').trim().slice(0, 60);
  recordClientDbOp();
  const payload: Record<string, unknown> = {
    id: authCheck.userId,
    email: actorEmail,
    display_name: updates.displayName.trim().slice(0, 120),
    birth_date: updates.birthDate.trim(),
    gender: updates.gender.trim(),
    phone: updates.phone.trim().slice(0, 30),
    updated_at: new Date().toISOString(),
  };
  if (updates.position !== undefined) payload.position = trimmedPosition;
  if (updates.avatarPath !== undefined) payload.avatar_path = updates.avatarPath;
  if (updates.avatarUrl !== undefined) payload.avatar_url = updates.avatarUrl;

  let { error } = await client.from('user_profiles').upsert(payload, { onConflict: 'id' });
  if (
    error &&
    isMissingColumnError(error.message, (error as { code?: string }).code)
  ) {
    if (trimmedPosition && error.message.toLowerCase().includes('position')) {
      return {
        error:
          'Cột Chức vụ chưa được cập nhật trên Supabase. Vui lòng nhờ Quản trị viên chạy script SQL 009_staff_profile_position_and_super_admin.sql trong Quản lý Supabase.',
      };
    }
    const withoutPositionPayload = { ...payload };
    delete withoutPositionPayload.position;
    let retry = await client
      .from('user_profiles')
      .upsert(withoutPositionPayload, { onConflict: 'id' });
    if (
      retry.error &&
      isMissingColumnError(retry.error.message, (retry.error as { code?: string }).code)
    ) {
      const corePayload: Record<string, unknown> = {
        id: authCheck.userId,
        email: actorEmail,
        display_name: updates.displayName.trim().slice(0, 120),
        updated_at: new Date().toISOString(),
      };
      if (updates.avatarUrl !== undefined) corePayload.avatar_url = updates.avatarUrl;
      retry = await client
        .from('user_profiles')
        .upsert(corePayload, { onConflict: 'id' });
    }
    error = retry.error;
  }
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'user_profiles',
        'Không thể cập nhật hồ sơ cá nhân.'
      ),
    };
  }
  appCache.invalidatePrefix('profiles:');
  appCache.invalidatePrefix('staff:short_options');
  return {};
}

export async function adminUpdateStaffProfile(
  client: SupabaseClient,
  actorEmail: string,
  updates: {
    email: string;
    displayName: string;
    position: string;
    birthDate: string;
    gender: string;
    phone: string;
  }
): Promise<{ error?: string }> {
  if (normalizeEmail(actorEmail) !== SUPER_ADMIN_EMAIL) {
    return {
      error:
        'Chỉ tài khoản quản trị gốc hệ thống mới có quyền điều chỉnh hồ sơ nhân sự khác.',
    };
  }
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  const targetEmail = normalizeEmail(updates.email);
  if (!targetEmail) return { error: 'Email nhân sự không hợp lệ.' };
  const displayName = updates.displayName.trim().slice(0, 120);
  if (!displayName) return { error: 'Vui lòng nhập họ và tên nhân sự.' };

  recordClientDbOp();
  const { error } = await client.rpc('admin_upsert_staff_profile', {
    p_email: targetEmail,
    p_display_name: displayName,
    p_position: updates.position.trim().slice(0, 60),
    p_birth_date: updates.birthDate.trim(),
    p_gender: updates.gender.trim(),
    p_phone: updates.phone.trim().slice(0, 30),
  });

  if (error) {
    const msg = String(error.message || '');
    const lower = msg.toLowerCase();
    if (
      error.code === '42883' ||
      error.code === 'PGRST202' ||
      lower.includes('could not find the function') ||
      lower.includes('admin_upsert_staff_profile')
    ) {
      return {
        error:
          'Chức năng điều chỉnh hồ sơ nhân sự cần chạy script SQL 009_staff_profile_position_and_super_admin.sql trong mục Quản lý Supabase.',
      };
    }
    return {
      error: formatSupabaseWriteError(
        msg,
        'user_profiles',
        'Không thể điều chỉnh hồ sơ nhân sự.'
      ),
    };
  }

  appCache.invalidatePrefix('profiles:');
  appCache.invalidatePrefix('staff:short_options');
  return {};
}

// ============================================================================
// Attendance (Chấm công)
// ============================================================================
function mapAttendance(r: Record<string, unknown>): AttendanceRecord {
  const rawNotes = Array.isArray(r.notes_history) ? r.notes_history : [];
  return {
    id: String(r.id),
    scheduleId: r.schedule_id ? String(r.schedule_id) : null,
    ownerId: String(r.owner_id || ''),
    ownerEmail: normalizeEmail(String(r.owner_email || '')),
    employeeName: String(r.employee_name || ''),
    shiftName: String(r.shift_name || ''),
    workDate: String(r.work_date || ''),
    checkInAt: String(r.check_in_at || ''),
    checkOutAt: r.check_out_at ? String(r.check_out_at) : null,
    isUnscheduled: Boolean(r.is_unscheduled),
    status: (String(r.status || 'checked_in') as AttendanceRecord['status']) || 'checked_in',
    notesHistory: rawNotes.map((item) => {
      const obj = (item || {}) as Record<string, unknown>;
      return {
        id: String(obj.id || ''),
        type: (String(obj.type || 'note') as AttendanceNoteEntry['type']) || 'note',
        content: String(obj.content || ''),
        createdAt: String(obj.createdAt || ''),
        createdBy: String(obj.createdBy || ''),
      };
    }),
    createdAt: r.created_at ? String(r.created_at) : null,
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  };
}

export async function fetchAttendancePage(
  client: SupabaseClient,
  params: {
    page: number;
    pageSize: number;
    search: string;
    datePrefix: string; // YYYY-MM-DD or YYYY-MM or YYYY or ''
  }
): Promise<{ rows: AttendanceRecord[]; total: number; clampedPage?: number; error?: string }> {
  recordClientDbOp();
  const search = params.search.trim();

  const res = await runPagedQueryWithTimeoutFallback(
    (countMode, from, to) => {
      let q = client
        .from('attendance_logs')
        .select(
          'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at',
          countMode ? { count: countMode } : undefined
        )
        .order('work_date', { ascending: false })
        .order('check_in_at', { ascending: false })
        .range(from, to);

      if (params.datePrefix) {
        q = q.like('work_date', `${params.datePrefix}%`);
      }
      if (search) {
        q = q.or(
          `employee_name.ilike.%${search}%,owner_email.ilike.%${search}%,shift_name.ilike.%${search}%`
        );
      }
      return q;
    },
    params.page,
    params.pageSize,
    'Chấm công'
  );

  if (res.error) return { rows: [], total: 0, error: res.error };
  return {
    rows: res.rows.map((r) => mapAttendance(r)),
    total: res.total,
    clampedPage: res.clampedPage,
  };
}

export async function fetchAllAttendanceForExport(
  client: SupabaseClient,
  params: {
    search: string;
    datePrefix: string;
  }
): Promise<{ rows: AttendanceRecord[]; error?: string }> {
  recordClientDbOp();
  const search = params.search.trim();
  const res = await fetchAllRowsInChunks(
    (from, to) => {
      let q = client
        .from('attendance_logs')
        .select(
          'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at'
        )
        .order('work_date', { ascending: false })
        .order('check_in_at', { ascending: false })
        .range(from, to);

      if (params.datePrefix) {
        q = q.like('work_date', `${params.datePrefix}%`);
      }
      if (search) {
        q = q.or(
          `employee_name.ilike.%${search}%,owner_email.ilike.%${search}%,shift_name.ilike.%${search}%`
        );
      }
      return q;
    },
    5000,
    500
  );

  if (res.error) {
    return {
      rows: [],
      error: formatSupabaseReadError(res.error.message, 'xuất dữ liệu Chấm công'),
    };
  }
  return { rows: res.rows.map((r) => mapAttendance(r)) };
}

export async function fetchMyTodayAttendance(
  client: SupabaseClient,
  email: string,
  workDate: string
): Promise<AttendanceRecord[]> {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || !workDate) return [];
  recordClientDbOp();
  const { data, error } = await client
    .from('attendance_logs')
    .select(
      'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at'
    )
    .eq('work_date', workDate)
    .ilike('owner_email', cleanEmail)
    .limit(50);

  if (error || !data) return [];
  return (data as Record<string, unknown>[]).map((r) => mapAttendance(r));
}

export async function createAttendanceCheckIn(
  client: SupabaseClient,
  params: {
    scheduleId: string | null;
    ownerId: string;
    ownerEmail: string;
    employeeName: string;
    shiftName: string;
    workDate: string;
    checkInAt?: string;
    isUnscheduled: boolean;
    initialNote?: string;
    initialNoteType?: AttendanceNoteEntry['type'];
    initialStatus?: AttendanceRecord['status'];
  }
): Promise<{ data?: AttendanceRecord; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  const actorEmail = authCheck.email || normalizeEmail(params.ownerEmail);
  recordClientDbOp();
  const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const nowIso = params.checkInAt || new Date().toISOString();
  const notes: AttendanceNoteEntry[] = params.initialNote?.trim()
    ? [
        {
          id: `note-${Date.now()}`,
          type: params.initialNoteType || 'note',
          content: params.initialNote.trim(),
          createdAt: nowIso,
          createdBy: actorEmail,
        },
      ]
    : [];

  const requestedStatus: AttendanceRecord['status'] = params.initialStatus || 'checked_in';
  let { data, error } = await client
    .from('attendance_logs')
    .insert({
      id,
      schedule_id: params.scheduleId,
      owner_id: authCheck.userId,
      owner_email: actorEmail,
      employee_name: params.employeeName.trim(),
      shift_name: params.shiftName.trim(),
      work_date: params.workDate,
      check_in_at: nowIso,
      is_unscheduled: params.isUnscheduled,
      status: requestedStatus,
      notes_history: notes,
    })
    .select(
      'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at'
    )
    .single();

  if (
    error &&
    requestedStatus === 'clear_time' &&
    /status_check|violates check constraint/i.test(error.message)
  ) {
    const retry = await client
      .from('attendance_logs')
      .insert({
        id,
        schedule_id: params.scheduleId,
        owner_id: authCheck.userId,
        owner_email: actorEmail,
        employee_name: params.employeeName.trim(),
        shift_name: params.shiftName.trim(),
        work_date: params.workDate,
        check_in_at: nowIso,
        is_unscheduled: params.isUnscheduled,
        status: 'checked_in',
        notes_history: notes,
      })
      .select(
        'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at'
      )
      .single();
    data = retry.data;
    error = retry.error;
  }

  if (error || !data) {
    return {
      error: formatSupabaseWriteError(
        error?.message,
        'attendance_logs',
        'Không thể chấm công.'
      ),
    };
  }
  return { data: mapAttendance(data as Record<string, unknown>) };
}

export async function appendAttendanceNoteOrCheckout(
  client: SupabaseClient,
  record: AttendanceRecord,
  params: {
    actorEmail: string;
    noteType: AttendanceNoteEntry['type'];
    noteContent: string;
    nextStatus?: AttendanceRecord['status'];
    markCheckout?: boolean;
    clearCheckout?: boolean;
  }
): Promise<{ data?: AttendanceRecord; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  const actorEmail = authCheck.email || normalizeEmail(params.actorEmail);
  recordClientDbOp();
  const nextNotes: AttendanceNoteEntry[] = [...record.notesHistory];
  const nowIso = new Date().toISOString();
  if (params.noteContent.trim()) {
    nextNotes.push({
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      type: params.noteType,
      content: params.noteContent.trim(),
      createdAt: nowIso,
      createdBy: actorEmail,
    });
  }

  const updates: Record<string, unknown> = {
    notes_history: nextNotes,
  };
  if (params.nextStatus) updates.status = params.nextStatus;
  if (params.clearCheckout) {
    updates.check_out_at = null;
    if (!params.nextStatus) updates.status = 'clear_time';
  } else if (params.markCheckout) {
    updates.check_out_at = nowIso;
    if (!params.nextStatus) updates.status = 'checked_out';
  }

  let { data, error } = await client
    .from('attendance_logs')
    .update(updates)
    .eq('id', record.id)
    .select(
      'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at'
    )
    .single();

  if (
    error &&
    updates.status === 'clear_time' &&
    /status_check|violates check constraint/i.test(error.message)
  ) {
    const fallbackUpdates = {
      ...updates,
      status: params.clearCheckout ? 'checked_in' : 'checked_out',
    };
    const retry = await client
      .from('attendance_logs')
      .update(fallbackUpdates)
      .eq('id', record.id)
      .select(
        'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at'
      )
      .single();
    data = retry.data;
    error = retry.error;
  }

  if (error || !data) {
    return {
      error: formatSupabaseWriteError(
        error?.message,
        'attendance_logs',
        'Không thể cập nhật chấm công.'
      ),
    };
  }
  return { data: mapAttendance(data as Record<string, unknown>) };
}

export async function updateAttendanceRecord(
  client: SupabaseClient,
  record: AttendanceRecord,
  params: {
    actorEmail: string;
    employeeName: string;
    shiftName: string;
    workDate: string;
    checkInAt: string;
    checkOutAt: string | null;
    status: AttendanceRecord['status'];
    adjustmentNote?: string;
    noteType?: AttendanceNoteEntry['type'];
  }
): Promise<{ data?: AttendanceRecord; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  const actorEmail = authCheck.email || normalizeEmail(params.actorEmail);
  recordClientDbOp();

  const nextNotes: AttendanceNoteEntry[] = [...record.notesHistory];
  if (params.adjustmentNote?.trim()) {
    nextNotes.push({
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      type: params.noteType || 'note',
      content: params.adjustmentNote.trim(),
      createdAt: new Date().toISOString(),
      createdBy: actorEmail,
    });
  }

  const updates: Record<string, unknown> = {
    employee_name: params.employeeName.trim() || record.employeeName,
    shift_name: params.shiftName.trim() || record.shiftName,
    work_date: params.workDate,
    check_in_at: params.checkInAt,
    check_out_at: params.checkOutAt,
    status: params.status,
    notes_history: nextNotes,
  };

  let { data, error } = await client
    .from('attendance_logs')
    .update(updates)
    .eq('id', record.id)
    .select(
      'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at'
    )
    .single();

  if (
    error &&
    params.status === 'clear_time' &&
    /status_check|violates check constraint/i.test(error.message)
  ) {
    const retry = await client
      .from('attendance_logs')
      .update({
        ...updates,
        status: params.checkOutAt ? 'checked_out' : 'checked_in',
      })
      .eq('id', record.id)
      .select(
        'id,schedule_id,owner_id,owner_email,employee_name,shift_name,work_date,check_in_at,check_out_at,is_unscheduled,status,notes_history,created_at,updated_at'
      )
      .single();
    data = retry.data;
    error = retry.error;
  }

  if (error || !data) {
    return {
      error: formatSupabaseWriteError(
        error?.message,
        'attendance_logs',
        'Không thể điều chỉnh thông tin chấm công.'
      ),
    };
  }
  return { data: mapAttendance(data as Record<string, unknown>) };
}

export async function deleteAttendanceRecord(
  client: SupabaseClient,
  id: string
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const { error } = await client.from('attendance_logs').delete().eq('id', id);
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'attendance_logs',
        'Không thể xóa bản ghi chấm công.'
      ),
    };
  }
  return {};
}

// ============================================================================
// Customer Feedbacks (Ý kiến khách hàng)
// ============================================================================
function mapFeedback(r: Record<string, unknown>): CustomerFeedback {
  return {
    id: String(r.id),
    ownerId: String(r.owner_id || ''),
    ownerEmail: normalizeEmail(String(r.owner_email || '')),
    employeeName: String(r.employee_name || ''),
    feedbackDate: String(r.feedback_date || ''),
    category: r.category === 'product' ? 'product' : 'service',
    productName: String(r.product_name || ''),
    content: String(r.content || ''),
    imagePath: String(r.image_path || ''),
    imageThumbPath: String(r.image_thumb_path || ''),
    createdAt: String(r.created_at || ''),
  };
}

export async function fetchFeedbackPage(
  client: SupabaseClient,
  params: {
    page: number;
    pageSize: number;
    datePrefix: string; // YYYY-MM-DD or YYYY-MM or ''
    dateFrom?: string;
    dateTo?: string;
    ownerFilter?: string;
    categoryFilter?: 'ALL' | 'product' | 'service';
  }
): Promise<{ rows: CustomerFeedback[]; total: number; clampedPage?: number; error?: string }> {
  recordClientDbOp();

  const res = await runPagedQueryWithTimeoutFallback(
    (countMode, from, to) => {
      let q = client
        .from('customer_feedbacks')
        .select(
          'id,owner_id,owner_email,employee_name,feedback_date,category,product_name,content,image_path,image_thumb_path,created_at',
          countMode ? { count: countMode } : undefined
        )
        .order('created_at', { ascending: true })
        .range(from, to);

      if (params.dateFrom && params.dateTo) {
        q = q.gte('feedback_date', params.dateFrom).lte('feedback_date', params.dateTo);
      } else if (params.datePrefix) {
        q = q.like('feedback_date', `${params.datePrefix}%`);
      }
      if (params.ownerFilter) {
        q = q.ilike('owner_email', params.ownerFilter);
      }
      if (params.categoryFilter && params.categoryFilter !== 'ALL') {
        q = q.eq('category', params.categoryFilter);
      }
      return q;
    },
    params.page,
    params.pageSize,
    'Ý kiến khách hàng'
  );

  if (res.error) return { rows: [], total: 0, error: res.error };
  return {
    rows: res.rows.map((r) => mapFeedback(r)),
    total: res.total,
    clampedPage: res.clampedPage,
  };
}

export async function fetchAllFeedbackForExport(
  client: SupabaseClient,
  params: {
    datePrefix: string;
    dateFrom?: string;
    dateTo?: string;
    ownerFilter?: string;
    categoryFilter?: 'ALL' | 'product' | 'service';
  }
): Promise<{ rows: CustomerFeedback[]; error?: string }> {
  recordClientDbOp();
  const res = await fetchAllRowsInChunks(
    (from, to) => {
      let q = client
        .from('customer_feedbacks')
        .select(
          'id,owner_id,owner_email,employee_name,feedback_date,category,product_name,content,image_path,image_thumb_path,created_at'
        )
        .order('created_at', { ascending: true })
        .range(from, to);

      if (params.dateFrom && params.dateTo) {
        q = q.gte('feedback_date', params.dateFrom).lte('feedback_date', params.dateTo);
      } else if (params.datePrefix) {
        q = q.like('feedback_date', `${params.datePrefix}%`);
      }
      if (params.ownerFilter) {
        q = q.ilike('owner_email', params.ownerFilter);
      }
      if (params.categoryFilter && params.categoryFilter !== 'ALL') {
        q = q.eq('category', params.categoryFilter);
      }
      return q;
    },
    5000,
    500
  );

  if (res.error) {
    return {
      rows: [],
      error: formatSupabaseReadError(res.error.message, 'xuất Excel ý kiến khách hàng'),
    };
  }
  return {
    rows: res.rows.map((r) => mapFeedback(r)),
  };
}

export async function fetchMyTodayFeedbackCount(
  client: SupabaseClient,
  email: string,
  feedbackDate: string
): Promise<number> {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || !feedbackDate) return 0;
  recordClientDbOp();
  return runCountHeadWithFallback((countMode) =>
    client
      .from('customer_feedbacks')
      .select('id', { count: countMode, head: true })
      .eq('feedback_date', feedbackDate)
      .ilike('owner_email', cleanEmail)
  );
}

export async function createCustomerFeedback(
  client: SupabaseClient,
  params: {
    ownerId: string;
    ownerEmail: string;
    employeeName: string;
    category: 'product' | 'service';
    productName: string;
    content: string;
    imagePath: string;
    imageThumbPath: string;
  }
): Promise<{ data?: CustomerFeedback; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  const actorEmail = authCheck.email || normalizeEmail(params.ownerEmail);
  recordClientDbOp();
  const id = `fb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const { data, error } = await client
    .from('customer_feedbacks')
    .insert({
      id,
      owner_id: authCheck.userId,
      owner_email: actorEmail,
      employee_name: params.employeeName.trim(),
      category: params.category,
      product_name: params.productName.trim(),
      content: params.content.trim(),
      image_path: params.imagePath,
      image_thumb_path: params.imageThumbPath,
    })
    .select(
      'id,owner_id,owner_email,employee_name,feedback_date,category,product_name,content,image_path,image_thumb_path,created_at'
    )
    .single();

  if (error || !data) {
    return {
      error: formatSupabaseWriteError(
        error?.message,
        'customer_feedbacks',
        'Không thể lưu ý kiến khách hàng.'
      ),
    };
  }
  return { data: mapFeedback(data as Record<string, unknown>) };
}

export async function deleteCustomerFeedback(
  client: SupabaseClient,
  id: string
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const { error } = await client.from('customer_feedbacks').delete().eq('id', id);
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'customer_feedbacks',
        'Không thể xóa ý kiến khách hàng.'
      ),
    };
  }
  return {};
}

// ============================================================================
// Warehouse Catalog & Supplier Policies (Kho dữ liệu)
// ============================================================================
function mapCatalog(r: Record<string, unknown>): ProductCatalogItem {
  return {
    id: String(r.id),
    productCode: String(r.product_code),
    barcode: String(r.barcode || ''),
    name: String(r.name),
    unit: String(r.unit || ''),
    price: Number(r.price || 0),
    supplierName: String(r.supplier_name || ''),
    updatedBy: String(r.updated_by || ''),
    createdAt: r.created_at ? String(r.created_at) : null,
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  };
}

export async function fetchCatalogPage(
  client: SupabaseClient,
  params: { page: number; pageSize: number; search: string }
): Promise<{ rows: ProductCatalogItem[]; total: number; clampedPage?: number; error?: string }> {
  recordClientDbOp();
  const search = params.search.trim();

  const res = await runPagedQueryWithTimeoutFallback(
    (countMode, from, to) => {
      let q = client
        .from('product_catalog')
        .select(
          'id,product_code,barcode,name,unit,price,supplier_name,updated_by,created_at,updated_at',
          countMode ? { count: countMode } : undefined
        )
        .order('product_code', { ascending: true })
        .range(from, to);

      if (search) {
        q = q.or(
          `product_code.ilike.%${search}%,barcode.ilike.%${search}%,name.ilike.%${search}%,supplier_name.ilike.%${search}%`
        );
      }
      return q;
    },
    params.page,
    params.pageSize,
    'Danh mục hàng'
  );

  if (res.error) return { rows: [], total: 0, error: res.error };
  return {
    rows: res.rows.map((r) => mapCatalog(r)),
    total: res.total,
    clampedPage: res.clampedPage,
  };
}

export async function fetchAllCatalogForCache(
  client: SupabaseClient
): Promise<ProductCatalogItem[]> {
  const cached = appCache.get<ProductCatalogItem[]>('catalog:all');
  if (cached) return cached;

  recordClientDbOp();
  const res = await fetchAllRowsInChunks(
    (from, to) =>
      client
        .from('product_catalog')
        .select('id,product_code,barcode,name,unit,price,supplier_name,updated_by,created_at,updated_at')
        .order('product_code', { ascending: true })
        .range(from, to),
    20000,
    1000
  );

  if (res.rows.length === 0) return [];
  const mapped = res.rows.map((r) => mapCatalog(r));
  if (!res.error) {
    appCache.set('catalog:all', mapped, 180_000);
  }
  return mapped;
}

export async function lookupCatalogItemDirect(
  client: SupabaseClient,
  codeOrBarcode: string
): Promise<ProductCatalogItem | null> {
  const clean = codeOrBarcode.trim();
  if (!clean) return null;

  recordClientDbOp();
  const byCode = await client
    .from('product_catalog')
    .select(
      'id,product_code,barcode,name,unit,price,supplier_name,updated_by,created_at,updated_at'
    )
    .ilike('product_code', clean)
    .limit(1);
  if (!byCode.error && byCode.data && byCode.data.length > 0) {
    return mapCatalog(byCode.data[0] as Record<string, unknown>);
  }

  recordClientDbOp();
  const byBarcode = await client
    .from('product_catalog')
    .select(
      'id,product_code,barcode,name,unit,price,supplier_name,updated_by,created_at,updated_at'
    )
    .ilike('barcode', clean)
    .limit(1);
  if (!byBarcode.error && byBarcode.data && byBarcode.data.length > 0) {
    return mapCatalog(byBarcode.data[0] as Record<string, unknown>);
  }

  return null;
}

export async function fetchAllCatalogForExport(
  client: SupabaseClient,
  params: { search: string }
): Promise<{ rows: ProductCatalogItem[]; error?: string }> {
  recordClientDbOp();
  const search = params.search.trim();
  const res = await fetchAllRowsInChunks(
    (from, to) => {
      let q = client
        .from('product_catalog')
        .select(
          'id,product_code,barcode,name,unit,price,supplier_name,updated_by,created_at,updated_at'
        )
        .order('product_code', { ascending: true })
        .range(from, to);

      if (search) {
        q = q.or(
          `product_code.ilike.%${search}%,barcode.ilike.%${search}%,name.ilike.%${search}%,supplier_name.ilike.%${search}%`
        );
      }
      return q;
    },
    10000,
    1000
  );

  if (res.error) {
    return {
      rows: [],
      error: formatSupabaseReadError(res.error.message, 'xuất Danh mục hàng'),
    };
  }
  return { rows: res.rows.map((r) => mapCatalog(r)) };
}

export async function upsertCatalogItem(
  client: SupabaseClient,
  item: Omit<ProductCatalogItem, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const id = item.id || `cat-${item.productCode.trim().replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const { error } = await client.from('product_catalog').upsert(
    {
      id,
      product_code: item.productCode.trim(),
      barcode: item.barcode.trim(),
      name: item.name.trim(),
      unit: item.unit.trim(),
      price: item.price,
      supplier_name: item.supplierName.trim(),
      updated_by: authCheck.email || normalizeEmail(item.updatedBy),
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'product_code' }
  );
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'product_catalog',
        'Không thể lưu danh mục hàng hóa.'
      ),
    };
  }
  appCache.invalidatePrefix('catalog:');
  appCache.invalidatePrefix('overview:');
  return {};
}

export async function batchUpsertCatalogItems(
  client: SupabaseClient,
  items: Array<Omit<ProductCatalogItem, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }>
): Promise<{ saved: number; error?: string }> {
  if (items.length === 0) return { saved: 0 };
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { saved: 0, error: authCheck.error };

  const actorEmail = authCheck.email;
  const nowIso = new Date().toISOString();
  // Deduplicate by product_code (keep last occurrence) to prevent Postgres ON CONFLICT affecting same row twice
  const dedupedMap = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    const code = item.productCode.trim();
    if (!code) continue;
    const id = item.id || `cat-${code.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    dedupedMap.set(code.toLowerCase(), {
      id,
      product_code: code,
      barcode: item.barcode.trim(),
      name: item.name.trim(),
      unit: item.unit.trim(),
      price: item.price,
      supplier_name: item.supplierName.trim(),
      updated_by: actorEmail || normalizeEmail(item.updatedBy),
      updated_at: nowIso,
    });
  }

  const payloads = Array.from(dedupedMap.values());
  let saved = 0;
  let chunkSize = 150;
  let idx = 0;

  while (idx < payloads.length) {
    const chunk = payloads.slice(idx, idx + chunkSize);
    recordClientDbOp();
    const { error } = await client
      .from('product_catalog')
      .upsert(chunk, { onConflict: 'product_code' });

    if (error) {
      if (isStatementTimeoutError(error.message) && chunkSize > 25) {
        chunkSize = Math.max(25, Math.floor(chunkSize / 3));
        continue;
      }
      if (saved > 0) {
        appCache.invalidatePrefix('catalog:');
        appCache.invalidatePrefix('overview:');
      }
      return {
        saved,
        error: formatSupabaseWriteError(
          error.message,
          'product_catalog',
          'Không thể cập nhật hàng loạt danh mục hàng.'
        ),
      };
    }

    saved += chunk.length;
    idx += chunk.length;
  }

  appCache.invalidatePrefix('catalog:');
  appCache.invalidatePrefix('overview:');
  return { saved };
}

export async function batchDeleteCatalogWithCheck(
  client: SupabaseClient,
  items: ProductCatalogItem[]
): Promise<{ deleted: number; blockedCodes: string[]; error?: string }> {
  if (items.length === 0) return { deleted: 0, blockedCodes: [] };
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { deleted: 0, blockedCodes: [], error: authCheck.error };

  const codes = items.map((i) => i.productCode);

  const inUseLowerSet = new Set<string>();
  for (let i = 0; i < codes.length; i += 60) {
    const codeChunk = expandCodeCaseVariants(codes.slice(i, i + 60));
    if (codeChunk.length === 0) continue;
    recordClientDbOp(2);
    const [expRef, promoRef] = await Promise.all([
      client.from('expiry_tracking').select('product_code').in('product_code', codeChunk),
      client.from('promotions').select('product_code').in('product_code', codeChunk),
    ]);
    for (const r of expRef.data || []) {
      const code = String(r.product_code || '').trim().toLowerCase();
      if (code) inUseLowerSet.add(code);
    }
    for (const r of promoRef.data || []) {
      const code = String(r.product_code || '').trim().toLowerCase();
      if (code) inUseLowerSet.add(code);
    }
  }

  const deletableIds = items
    .filter((i) => !inUseLowerSet.has(i.productCode.trim().toLowerCase()))
    .map((i) => i.id);
  const blockedCodes = items
    .filter((i) => inUseLowerSet.has(i.productCode.trim().toLowerCase()))
    .map((i) => i.productCode);

  if (deletableIds.length > 0) {
    for (let i = 0; i < deletableIds.length; i += 100) {
      const idChunk = deletableIds.slice(i, i + 100);
      recordClientDbOp();
      const { error } = await client.from('product_catalog').delete().in('id', idChunk);
      if (error) {
        return {
          deleted: 0,
          blockedCodes,
          error: formatSupabaseWriteError(
            error.message,
            'product_catalog',
            'Không thể xóa danh mục hàng.'
          ),
        };
      }
    }
    appCache.invalidatePrefix('catalog:');
    appCache.invalidatePrefix('overview:');
  }
  return { deleted: deletableIds.length, blockedCodes };
}

export async function deleteAllCatalogWithCheck(
  client: SupabaseClient
): Promise<{ deleted: number; blockedCodes: string[]; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { deleted: 0, blockedCodes: [], error: authCheck.error };

  const allItems: Array<{ id: string; productCode: string }> = [];
  const seenIds = new Set<string>();
  let pageSize = 1000;
  let offset = 0;

  while (true) {
    recordClientDbOp();
    const { data, error } = await client
      .from('product_catalog')
      .select('id,product_code')
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) {
      if (
        isRangeNotSatisfiableError(
          error.message,
          (error as { code?: string }).code
        )
      ) {
        break;
      }
      if (isStatementTimeoutError(error.message) && pageSize > 100) {
        pageSize = Math.max(100, Math.floor(pageSize / 4));
        continue;
      }
      return {
        deleted: 0,
        blockedCodes: [],
        error: formatSupabaseReadError(error.message, 'Danh mục hàng'),
      };
    }

    const batch = (data || []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const id = String(row.id || '');
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      allItems.push({
        id,
        productCode: String(row.product_code || ''),
      });
    }

    if (batch.length < pageSize) break;
    offset += batch.length;
  }

  if (allItems.length === 0) {
    return { deleted: 0, blockedCodes: [] };
  }

  const uniqueCodes = Array.from(
    new Set(allItems.map((i) => i.productCode.trim()).filter(Boolean))
  );
  const inUseLowerSet = new Set<string>();
  let refChunkSize = 60;
  let refIdx = 0;

  while (refIdx < uniqueCodes.length) {
    const rawChunk = uniqueCodes.slice(refIdx, refIdx + refChunkSize);
    const codeChunk = expandCodeCaseVariants(rawChunk);
    if (codeChunk.length === 0) {
      refIdx += rawChunk.length;
      continue;
    }
    recordClientDbOp(2);
    const [expRef, promoRef] = await Promise.all([
      client.from('expiry_tracking').select('product_code').in('product_code', codeChunk),
      client.from('promotions').select('product_code').in('product_code', codeChunk),
    ]);

    const refError = expRef.error || promoRef.error;
    if (refError) {
      if (isStatementTimeoutError(refError.message) && refChunkSize > 20) {
        refChunkSize = 20;
        continue;
      }
      return {
        deleted: 0,
        blockedCodes: [],
        error: formatSupabaseReadError(refError.message, 'Kiểm tra liên kết danh mục'),
      };
    }

    for (const r of expRef.data || []) {
      const code = String(r.product_code || '').trim().toLowerCase();
      if (code) inUseLowerSet.add(code);
    }
    for (const r of promoRef.data || []) {
      const code = String(r.product_code || '').trim().toLowerCase();
      if (code) inUseLowerSet.add(code);
    }
    refIdx += rawChunk.length;
  }

  const deletableIds = allItems
    .filter((i) => !inUseLowerSet.has(i.productCode.trim().toLowerCase()))
    .map((i) => i.id);
  const blockedCodes = Array.from(
    new Set(
      allItems
        .filter((i) => inUseLowerSet.has(i.productCode.trim().toLowerCase()))
        .map((i) => i.productCode)
        .filter(Boolean)
    )
  );

  let deleted = 0;
  let delChunkSize = 100;
  let delIdx = 0;

  while (delIdx < deletableIds.length) {
    const idChunk = deletableIds.slice(delIdx, delIdx + delChunkSize);
    recordClientDbOp();
    const { error } = await client.from('product_catalog').delete().in('id', idChunk);
    if (error) {
      if (isStatementTimeoutError(error.message) && delChunkSize > 25) {
        delChunkSize = 25;
        continue;
      }
      if (deleted > 0) {
        appCache.invalidatePrefix('catalog:');
        appCache.invalidatePrefix('overview:');
      }
      return {
        deleted,
        blockedCodes,
        error: formatSupabaseWriteError(
          error.message,
          'product_catalog',
          'Không thể xóa toàn bộ danh mục hàng.'
        ),
      };
    }
    deleted += idChunk.length;
    delIdx += idChunk.length;
  }

  if (deleted > 0) {
    appCache.invalidatePrefix('catalog:');
    appCache.invalidatePrefix('overview:');
  }
  return { deleted, blockedCodes };
}

function mapPolicy(r: Record<string, unknown>): SupplierPolicyItem {
  return {
    id: String(r.id),
    category: String(r.category || ''),
    supplierName: String(r.supplier_name || ''),
    supplierSystemName: String(r.supplier_system_name || ''),
    productName: String(r.product_name || ''),
    returnPolicy: String(r.return_policy || ''),
    warnMonthsBefore: Number(r.warn_months_before || 0),
    updatedBy: String(r.updated_by || ''),
    createdAt: r.created_at ? String(r.created_at) : null,
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  };
}

export async function fetchPoliciesPage(
  client: SupabaseClient,
  params: { page: number; pageSize: number; search: string }
): Promise<{ rows: SupplierPolicyItem[]; total: number; clampedPage?: number; error?: string }> {
  recordClientDbOp();
  const search = params.search.trim();

  const res = await runPagedQueryWithTimeoutFallback(
    (countMode, from, to) => {
      let q = client
        .from('supplier_policies')
        .select(
          'id,category,supplier_name,supplier_system_name,product_name,return_policy,warn_months_before,updated_by,created_at,updated_at',
          countMode ? { count: countMode } : undefined
        )
        .order('supplier_system_name', { ascending: true })
        .range(from, to);

      if (search) {
        q = q.or(
          `supplier_system_name.ilike.%${search}%,supplier_name.ilike.%${search}%,product_name.ilike.%${search}%,category.ilike.%${search}%`
        );
      }
      return q;
    },
    params.page,
    params.pageSize,
    'Chính sách đổi trả NCC'
  );

  if (res.error) return { rows: [], total: 0, error: res.error };
  return {
    rows: res.rows.map((r) => mapPolicy(r)),
    total: res.total,
    clampedPage: res.clampedPage,
  };
}

export async function fetchAllPoliciesForCache(
  client: SupabaseClient
): Promise<SupplierPolicyItem[]> {
  const cached = appCache.get<SupplierPolicyItem[]>('policies:all');
  if (cached) return cached;

  recordClientDbOp();
  const res = await fetchAllRowsInChunks(
    (from, to) =>
      client
        .from('supplier_policies')
        .select(
          'id,category,supplier_name,supplier_system_name,product_name,return_policy,warn_months_before,updated_by,created_at,updated_at'
        )
        .order('supplier_system_name', { ascending: true })
        .range(from, to),
    20000,
    1000
  );

  if (res.rows.length === 0) return [];
  const mapped = res.rows.map((r) => mapPolicy(r));
  if (!res.error) {
    appCache.set('policies:all', mapped, 180_000);
  }
  return mapped;
}

export async function lookupPolicyBySupplierDirect(
  client: SupabaseClient,
  supplierSystemName: string,
  productName = ''
): Promise<SupplierPolicyItem | null> {
  const cleanSup = supplierSystemName.trim().replace(/\s+/g, ' ');
  if (!cleanSup) return null;

  const norm = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
  const supKey = norm(cleanSup);
  const prodKey = norm(productName);

  const pickBest = (rows: Record<string, unknown>[], requireNormalizedSupMatch = false) => {
    const mapped = rows.map((r) => mapPolicy(r));
    const candidates = requireNormalizedSupMatch
      ? mapped.filter(
          (p) => norm(p.supplierSystemName) === supKey || norm(p.supplierName) === supKey
        )
      : mapped;
    if (candidates.length === 0) return null;
    if (prodKey) {
      const exactProd = candidates.find((p) => norm(p.productName) === prodKey);
      if (exactProd) return exactProd;
    }
    const wildcard = candidates.find((p) => {
      const k = norm(p.productName);
      return !k || k === 'tất cả' || k === 'tat ca' || k === 'all' || k === '*';
    });
    return wildcard || candidates[0] || null;
  };

  recordClientDbOp();
  const bySys = await client
    .from('supplier_policies')
    .select(
      'id,category,supplier_name,supplier_system_name,product_name,return_policy,warn_months_before,updated_by,created_at,updated_at'
    )
    .ilike('supplier_system_name', cleanSup)
    .limit(20);
  if (!bySys.error && bySys.data && bySys.data.length > 0) {
    const hit = pickBest(bySys.data as Record<string, unknown>[]);
    if (hit) return hit;
  }

  recordClientDbOp();
  const byName = await client
    .from('supplier_policies')
    .select(
      'id,category,supplier_name,supplier_system_name,product_name,return_policy,warn_months_before,updated_by,created_at,updated_at'
    )
    .ilike('supplier_name', cleanSup)
    .limit(20);
  if (!byName.error && byName.data && byName.data.length > 0) {
    const hit = pickBest(byName.data as Record<string, unknown>[]);
    if (hit) return hit;
  }

  // Fallback for multi-space discrepancies in stored supplier names
  const fuzzyToken = cleanSup.split(' ')[0];
  if (fuzzyToken && fuzzyToken.length >= 2) {
    recordClientDbOp();
    const byFuzzy = await client
      .from('supplier_policies')
      .select(
        'id,category,supplier_name,supplier_system_name,product_name,return_policy,warn_months_before,updated_by,created_at,updated_at'
      )
      .or(`supplier_system_name.ilike.%${fuzzyToken}%,supplier_name.ilike.%${fuzzyToken}%`)
      .limit(50);
    if (!byFuzzy.error && byFuzzy.data && byFuzzy.data.length > 0) {
      const hit = pickBest(byFuzzy.data as Record<string, unknown>[], true);
      if (hit) return hit;
    }
  }

  return null;
}

export async function fetchAllPoliciesForExport(
  client: SupabaseClient,
  params: { search: string }
): Promise<{ rows: SupplierPolicyItem[]; error?: string }> {
  recordClientDbOp();
  const search = params.search.trim();
  const res = await fetchAllRowsInChunks(
    (from, to) => {
      let q = client
        .from('supplier_policies')
        .select(
          'id,category,supplier_name,supplier_system_name,product_name,return_policy,warn_months_before,updated_by,created_at,updated_at'
        )
        .order('supplier_system_name', { ascending: true })
        .range(from, to);

      if (search) {
        q = q.or(
          `supplier_system_name.ilike.%${search}%,supplier_name.ilike.%${search}%,product_name.ilike.%${search}%,category.ilike.%${search}%`
        );
      }
      return q;
    },
    10000,
    1000
  );

  if (res.error) {
    return {
      rows: [],
      error: formatSupabaseReadError(res.error.message, 'xuất Chính sách đổi trả NCC'),
    };
  }
  return { rows: res.rows.map((r) => mapPolicy(r)) };
}

export async function upsertPolicyItem(
  client: SupabaseClient,
  item: Omit<SupplierPolicyItem, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const id =
    item.id ||
    `pol-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const { error } = await client.from('supplier_policies').upsert(
    {
      id,
      category: item.category.trim(),
      supplier_name: item.supplierName.trim(),
      supplier_system_name: item.supplierSystemName.trim(),
      product_name: item.productName.trim(),
      return_policy: item.returnPolicy.trim(),
      warn_months_before: Math.max(0, Math.round(item.warnMonthsBefore || 0)),
      updated_by: authCheck.email || normalizeEmail(item.updatedBy),
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'id' }
  );
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'supplier_policies',
        'Không thể lưu chính sách đổi trả NCC.'
      ),
    };
  }
  appCache.invalidatePrefix('policies:');
  return {};
}

export async function batchUpsertPolicyItems(
  client: SupabaseClient,
  items: Array<Omit<SupplierPolicyItem, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }>
): Promise<{ saved: number; error?: string }> {
  if (items.length === 0) return { saved: 0 };
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { saved: 0, error: authCheck.error };

  const actorEmail = authCheck.email;
  const nowIso = new Date().toISOString();
  const payloads = items.map((item, idx) => ({
    id:
      item.id ||
      `pol-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
    category: item.category.trim(),
    supplier_name: item.supplierName.trim(),
    supplier_system_name: item.supplierSystemName.trim(),
    product_name: item.productName.trim() || 'Tất cả',
    return_policy: item.returnPolicy.trim(),
    warn_months_before: Math.max(0, Math.round(item.warnMonthsBefore || 0)),
    updated_by: actorEmail || normalizeEmail(item.updatedBy),
    updated_at: nowIso,
  }));

  let saved = 0;
  let chunkSize = 150;
  let idx = 0;

  while (idx < payloads.length) {
    const chunk = payloads.slice(idx, idx + chunkSize);
    recordClientDbOp();
    const { error } = await client
      .from('supplier_policies')
      .upsert(chunk, { onConflict: 'id' });

    if (error) {
      if (isStatementTimeoutError(error.message) && chunkSize > 25) {
        chunkSize = Math.max(25, Math.floor(chunkSize / 3));
        continue;
      }
      if (saved > 0) {
        appCache.invalidatePrefix('policies:');
      }
      return {
        saved,
        error: formatSupabaseWriteError(
          error.message,
          'supplier_policies',
          'Không thể cập nhật hàng loạt chính sách đổi trả NCC.'
        ),
      };
    }

    saved += chunk.length;
    idx += chunk.length;
  }

  appCache.invalidatePrefix('policies:');
  return { saved };
}

export async function syncModulesFromWarehouseUpdates(
  client: SupabaseClient,
  params: {
    catalogItems?: Array<Pick<ProductCatalogItem, 'productCode' | 'barcode' | 'name' | 'unit' | 'price' | 'supplierName'>>;
    policies?: Array<Pick<SupplierPolicyItem, 'supplierSystemName' | 'supplierName' | 'returnPolicy' | 'warnMonthsBefore'>>;
  }
): Promise<{
  expirySynced: number;
  promotionsSynced: number;
  returnsSynced: number;
}> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) {
    return { expirySynced: 0, promotionsSynced: 0, returnsSynced: 0 };
  }

  let expirySynced = 0;
  let promotionsSynced = 0;
  let returnsSynced = 0;
  const nowIso = new Date().toISOString();

  // 1. Sync catalog master fields -> expiry_tracking & promotions
  const catalogItems = params.catalogItems || [];
  if (catalogItems.length > 0) {
    const allPolicies = await fetchAllPoliciesForCache(client);
    const policyBySys = new Map<string, SupplierPolicyItem>();
    const policyByName = new Map<string, SupplierPolicyItem>();
    for (const p of allPolicies) {
      if (p.supplierSystemName) policyBySys.set(p.supplierSystemName.toLowerCase(), p);
      if (p.supplierName) policyByName.set(p.supplierName.toLowerCase(), p);
    }

    const catByCode = new Map<string, (typeof catalogItems)[number]>();
    for (const c of catalogItems) {
      const code = c.productCode.trim();
      if (code) catByCode.set(code.toLowerCase(), c);
    }

    const codes = Array.from(
      new Set(catalogItems.map((c) => c.productCode.trim()).filter(Boolean))
    );

    for (let i = 0; i < codes.length; i += 60) {
      const rawChunk = codes.slice(i, i + 60);
      const chunk = expandCodeCaseVariants(rawChunk);
      if (chunk.length === 0) continue;
      recordClientDbOp(2);
      const [expRes, promoRes] = await Promise.all([
        client
          .from('expiry_tracking')
          .select('id,product_code,barcode,product_name,unit,supplier_system_name,return_policy,warn_months_before')
          .in('product_code', chunk),
        client
          .from('promotions')
          .select('id,product_code,barcode,product_name,has_b_badge,unit,regular_price')
          .in('product_code', chunk),
      ]);

      const expUpdateTasks: Array<() => Promise<boolean>> = [];
      for (const row of (expRes.data || []) as Record<string, unknown>[]) {
        const code = String(row.product_code || '');
        const cat = catByCode.get(code.toLowerCase());
        if (!cat) continue;
        const matchedPol = cat.supplierName
          ? policyBySys.get(cat.supplierName.trim().toLowerCase()) ||
            policyByName.get(cat.supplierName.trim().toLowerCase())
          : undefined;
        const nextSys =
          matchedPol?.supplierSystemName ||
          String(row.supplier_system_name || '') ||
          cat.supplierName.trim();
        const nextPol = matchedPol?.returnPolicy || String(row.return_policy || '');
        const nextWarn =
          matchedPol?.warnMonthsBefore ?? Number(row.warn_months_before || 0);

        const changed =
          String(row.barcode || '') !== cat.barcode.trim() ||
          String(row.product_name || '') !== cat.name.trim() ||
          String(row.unit || '') !== cat.unit.trim() ||
          String(row.supplier_system_name || '') !== nextSys ||
          String(row.return_policy || '') !== nextPol ||
          Number(row.warn_months_before || 0) !== nextWarn;

        if (!changed) continue;
        const rowId = String(row.id);
        expUpdateTasks.push(async () => {
          recordClientDbOp();
          const { error: uErr } = await client
            .from('expiry_tracking')
            .update({
              barcode: cat.barcode.trim(),
              product_name: cat.name.trim(),
              unit: cat.unit.trim(),
              supplier_system_name: nextSys,
              return_policy: nextPol,
              warn_months_before: nextWarn,
              updated_at: nowIso,
            })
            .eq('id', rowId);
          return !uErr;
        });
      }
      if (expUpdateTasks.length > 0) {
        const expOk = await runInConcurrencyBatches(expUpdateTasks, 12, (fn) => fn());
        expirySynced += expOk.filter(Boolean).length;
      }

      const promoUpdateTasks: Array<() => Promise<boolean>> = [];
      for (const row of (promoRes.data || []) as Record<string, unknown>[]) {
        const code = String(row.product_code || '');
        const cat = catByCode.get(code.toLowerCase());
        if (!cat) continue;
        const badgeMatch = /\s*\(B\)\s*$/i.exec(cat.name.trim());
        const cleanName = badgeMatch
          ? cat.name.trim().slice(0, badgeMatch.index).trim()
          : cat.name.trim();
        const hasB = Boolean(badgeMatch) || Boolean(row.has_b_badge);
        const nextPrice = cat.price > 0 ? cat.price : Number(row.regular_price || 0);

        const changed =
          String(row.barcode || '') !== cat.barcode.trim() ||
          String(row.product_name || '') !== cleanName ||
          Boolean(row.has_b_badge) !== hasB ||
          String(row.unit || '') !== cat.unit.trim() ||
          Number(row.regular_price || 0) !== nextPrice;

        if (!changed) continue;
        const rowId = String(row.id);
        promoUpdateTasks.push(async () => {
          recordClientDbOp();
          const { error: uErr } = await client
            .from('promotions')
            .update({
              barcode: cat.barcode.trim(),
              product_name: cleanName,
              has_b_badge: hasB,
              unit: cat.unit.trim(),
              regular_price: nextPrice,
              updated_at: nowIso,
            })
            .eq('id', rowId);
          return !uErr;
        });
      }
      if (promoUpdateTasks.length > 0) {
        const promoOk = await runInConcurrencyBatches(promoUpdateTasks, 12, (fn) => fn());
        promotionsSynced += promoOk.filter(Boolean).length;
      }
    }
  }

  // 2. Sync supplier policies -> expiry_tracking & return_records
  const policies = params.policies || [];
  if (policies.length > 0) {
    for (const pol of policies) {
      const sysName = pol.supplierSystemName.trim();
      if (!sysName) continue;
      recordClientDbOp(2);
      const [expRes, retRes] = await Promise.all([
        client
          .from('expiry_tracking')
          .select('id,return_policy,warn_months_before,supplier_system_name')
          .ilike('supplier_system_name', sysName),
        client
          .from('return_records')
          .select('id,supplier_system_name')
          .ilike('supplier_system_name', sysName),
      ]);

      const expPolTasks: Array<() => Promise<boolean>> = [];
      for (const row of (expRes.data || []) as Record<string, unknown>[]) {
        const changed =
          String(row.return_policy || '') !== pol.returnPolicy.trim() ||
          Number(row.warn_months_before || 0) !== pol.warnMonthsBefore ||
          String(row.supplier_system_name || '') !== sysName;
        if (!changed) continue;
        const rowId = String(row.id);
        expPolTasks.push(async () => {
          recordClientDbOp();
          const { error: uErr } = await client
            .from('expiry_tracking')
            .update({
              supplier_system_name: sysName,
              return_policy: pol.returnPolicy.trim(),
              warn_months_before: Math.max(0, Math.round(pol.warnMonthsBefore || 0)),
              updated_at: nowIso,
            })
            .eq('id', rowId);
          return !uErr;
        });
      }
      if (expPolTasks.length > 0) {
        const expOk = await runInConcurrencyBatches(expPolTasks, 12, (fn) => fn());
        expirySynced += expOk.filter(Boolean).length;
      }

      const retPolTasks: Array<() => Promise<boolean>> = [];
      for (const row of (retRes.data || []) as Record<string, unknown>[]) {
        if (String(row.supplier_system_name || '') === sysName) continue;
        const rowId = String(row.id);
        retPolTasks.push(async () => {
          recordClientDbOp();
          const { error: uErr } = await client
            .from('return_records')
            .update({
              supplier_system_name: sysName,
              updated_at: nowIso,
            })
            .eq('id', rowId);
          return !uErr;
        });
      }
      if (retPolTasks.length > 0) {
        const retOk = await runInConcurrencyBatches(retPolTasks, 12, (fn) => fn());
        returnsSynced += retOk.filter(Boolean).length;
      }
    }
  }

  if (expirySynced > 0 || promotionsSynced > 0 || returnsSynced > 0) {
    appCache.invalidatePrefix('overview:');
  }
  return { expirySynced, promotionsSynced, returnsSynced };
}

export async function deletePoliciesBatch(
  client: SupabaseClient,
  ids: string[]
): Promise<{ error?: string }> {
  if (ids.length === 0) return {};
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  for (let i = 0; i < ids.length; i += 100) {
    recordClientDbOp();
    const { error } = await client
      .from('supplier_policies')
      .delete()
      .in('id', ids.slice(i, i + 100));
    if (error) {
      return {
        error: formatSupabaseWriteError(
          error.message,
          'supplier_policies',
          'Không thể xóa chính sách đổi trả NCC.'
        ),
      };
    }
  }
  appCache.invalidatePrefix('policies:');
  return {};
}

export async function deleteAllSupplierPolicies(
  client: SupabaseClient
): Promise<{ deleted: number; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { deleted: 0, error: authCheck.error };

  const allIds: string[] = [];
  const seenIds = new Set<string>();
  let pageSize = 1000;
  let offset = 0;

  while (true) {
    recordClientDbOp();
    const { data, error } = await client
      .from('supplier_policies')
      .select('id')
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) {
      if (
        isRangeNotSatisfiableError(
          error.message,
          (error as { code?: string }).code
        )
      ) {
        break;
      }
      if (isStatementTimeoutError(error.message) && pageSize > 100) {
        pageSize = Math.max(100, Math.floor(pageSize / 4));
        continue;
      }
      return {
        deleted: 0,
        error: formatSupabaseReadError(error.message, 'Chính sách đổi trả NCC'),
      };
    }

    const batch = (data || []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const id = String(row.id || '');
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      allIds.push(id);
    }

    if (batch.length < pageSize) break;
    offset += batch.length;
  }

  if (allIds.length === 0) {
    return { deleted: 0 };
  }

  let deleted = 0;
  let delChunkSize = 100;
  let delIdx = 0;

  while (delIdx < allIds.length) {
    const idChunk = allIds.slice(delIdx, delIdx + delChunkSize);
    recordClientDbOp();
    const { error } = await client.from('supplier_policies').delete().in('id', idChunk);
    if (error) {
      if (isStatementTimeoutError(error.message) && delChunkSize > 25) {
        delChunkSize = 25;
        continue;
      }
      if (deleted > 0) {
        appCache.invalidatePrefix('policies:');
      }
      return {
        deleted,
        error: formatSupabaseWriteError(
          error.message,
          'supplier_policies',
          'Không thể xóa toàn bộ chính sách đổi trả NCC.'
        ),
      };
    }
    deleted += idChunk.length;
    delIdx += idChunk.length;
  }

  if (deleted > 0) {
    appCache.invalidatePrefix('policies:');
  }
  return { deleted };
}

export interface WarehouseUpdateEntry {
  id: string;
  source: 'catalog' | 'policy';
  codeOrSystem: string;
  title: string;
  detail: string;
  updatedBy: string;
  createdAt: string | null;
  updatedAt: string | null;
  isNew: boolean;
}

export async function fetchRecentWarehouseUpdates(
  client: SupabaseClient,
  limitPerTable = 15
): Promise<WarehouseUpdateEntry[]> {
  recordClientDbOp(2);
  const [catRes, polRes] = await Promise.all([
    client
      .from('product_catalog')
      .select('id,product_code,name,unit,price,supplier_name,updated_by,created_at,updated_at')
      .order('updated_at', { ascending: false })
      .limit(limitPerTable),
    client
      .from('supplier_policies')
      .select('id,category,supplier_name,supplier_system_name,product_name,return_policy,updated_by,created_at,updated_at')
      .order('updated_at', { ascending: false })
      .limit(limitPerTable),
  ]);

  const entries: WarehouseUpdateEntry[] = [];
  const checkIsNew = (createdAt: unknown, updatedAt: unknown): boolean => {
    const c = createdAt ? new Date(String(createdAt)).getTime() : 0;
    const u = updatedAt ? new Date(String(updatedAt)).getTime() : 0;
    if (!c || !u) return true;
    return Math.abs(u - c) <= 5000;
  };

  for (const r of (catRes.data || []) as Record<string, unknown>[]) {
    const price = Number(r.price || 0);
    entries.push({
      id: `cat_${String(r.id)}`,
      source: 'catalog',
      codeOrSystem: String(r.product_code || ''),
      title: String(r.name || ''),
      detail: `${r.unit ? `ĐVT: ${String(r.unit)} · ` : ''}Giá: ${price.toLocaleString('vi-VN')}đ${r.supplier_name ? ` · ${String(r.supplier_name)}` : ''}`,
      updatedBy: String(r.updated_by || ''),
      createdAt: r.created_at ? String(r.created_at) : null,
      updatedAt: r.updated_at ? String(r.updated_at) : null,
      isNew: checkIsNew(r.created_at, r.updated_at),
    });
  }

  for (const r of (polRes.data || []) as Record<string, unknown>[]) {
    entries.push({
      id: `pol_${String(r.id)}`,
      source: 'policy',
      codeOrSystem: String(r.supplier_system_name || ''),
      title: String(r.product_name || r.supplier_name || 'Chính sách đổi trả'),
      detail: `${r.category ? `[${String(r.category)}] ` : ''}${String(r.return_policy || 'Chưa ghi quy định')}`,
      updatedBy: String(r.updated_by || ''),
      createdAt: r.created_at ? String(r.created_at) : null,
      updatedAt: r.updated_at ? String(r.updated_at) : null,
      isNew: checkIsNew(r.created_at, r.updated_at),
    });
  }

  return entries
    .sort((a, b) => {
      const ta = new Date(a.updatedAt || a.createdAt || 0).getTime();
      const tb = new Date(b.updatedAt || b.createdAt || 0).getTime();
      return tb - ta;
    })
    .slice(0, 25);
}

// ============================================================================
// Expiry Tracking (Kiểm soát hạn sử dụng)
// ============================================================================
const EXPIRY_COLUMNS_V2 =
  'id,product_code,barcode,product_name,unit,quantity,item_status,supplier_system_name,return_policy,warn_months_before,mfg_date,exp_date,pt_code,note,updated_by,created_at,updated_at';
const EXPIRY_COLUMNS_LEGACY =
  'id,product_code,barcode,product_name,unit,supplier_system_name,return_policy,warn_months_before,mfg_date,exp_date,pt_code,note,updated_by,created_at,updated_at';

function mapExpiry(r: Record<string, unknown>): ExpiryTrackingItem {
  const qty = r.quantity !== undefined && r.quantity !== null ? Math.max(0, Number(r.quantity)) : 1;
  const rawStatus = String(r.item_status || 'active');
  const itemStatus: ExpiryTrackingItem['itemStatus'] =
    qty <= 0 ? 'out_of_stock' : rawStatus === 'out_of_stock' ? 'out_of_stock' : 'active';
  return {
    id: String(r.id),
    productCode: String(r.product_code),
    barcode: String(r.barcode || ''),
    productName: String(r.product_name || ''),
    unit: String(r.unit || ''),
    quantity: Number.isFinite(qty) ? qty : 1,
    itemStatus,
    supplierSystemName: String(r.supplier_system_name || ''),
    returnPolicy: String(r.return_policy || ''),
    warnMonthsBefore: Number(r.warn_months_before || 0),
    mfgDate: String(r.mfg_date || ''),
    expDate: String(r.exp_date || ''),
    ptCode: String(r.pt_code || ''),
    note: String(r.note || ''),
    updatedBy: String(r.updated_by || ''),
    createdAt: r.created_at ? String(r.created_at) : null,
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  };
}

export async function fetchExpiryPtOptions(
  client: SupabaseClient
): Promise<string[]> {
  recordClientDbOp();
  const res = await fetchAllRowsInChunks(
    (from, to) =>
      client
        .from('expiry_tracking')
        .select('pt_code')
        .range(from, to),
    5000,
    1000
  );
  if (res.error) return [];

  const ptMap = new Map<string, string>();
  for (const r of res.rows) {
    const short = extractShortStaffName(String(r.pt_code || ''));
    if (short && !ptMap.has(short.toLowerCase())) {
      ptMap.set(short.toLowerCase(), short);
    }
  }
  return Array.from(ptMap.values()).sort((a, b) => a.localeCompare(b, 'vi'));
}

function dedupeExpiryById(items: ExpiryTrackingItem[]): ExpiryTrackingItem[] {
  const seen = new Set<string>();
  const unique: ExpiryTrackingItem[] = [];
  for (const item of items) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

export async function fetchExpiryPage(
  client: SupabaseClient,
  params: {
    page: number;
    pageSize: number;
    search: string;
    ptFilter: string;
    supplierFilter: string;
    itemStatusFilter?: 'ALL' | 'active' | 'out_of_stock';
  }
): Promise<{ rows: ExpiryTrackingItem[]; total: number; clampedPage?: number; error?: string }> {
  recordClientDbOp();
  const ptFilter = params.ptFilter.trim();
  const supplierFilter = params.supplierFilter.trim();
  const search = params.search.trim();
  const itemStatusFilter = params.itemStatusFilter || 'ALL';

  const runWithColumns = (columns: string, withStatusFilter: boolean) =>
    runPagedQueryWithTimeoutFallback(
      (countMode, from, to) => {
        let q = client
          .from('expiry_tracking')
          .select(columns, countMode ? { count: countMode } : undefined)
          .order('exp_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to);

        if (ptFilter) {
          q = q.ilike('pt_code', `%${ptFilter}%`);
        }
        if (supplierFilter) {
          q = q.ilike('supplier_system_name', `%${supplierFilter}%`);
        }
        if (withStatusFilter && itemStatusFilter !== 'ALL') {
          q = q.eq('item_status', itemStatusFilter);
        }
        if (search) {
          q = q.or(
            `product_code.ilike.%${search}%,barcode.ilike.%${search}%,product_name.ilike.%${search}%,supplier_system_name.ilike.%${search}%,pt_code.ilike.%${search}%`
          );
        }
        return q;
      },
      params.page,
      params.pageSize,
      'Kiểm soát HSD'
    );

  let res = await runWithColumns(EXPIRY_COLUMNS_V2, true);
  if (res.error && isMissingColumnError(res.error)) {
    res = await runWithColumns(EXPIRY_COLUMNS_LEGACY, false);
  }

  if (res.error) return { rows: [], total: 0, error: res.error };
  return {
    rows: dedupeExpiryById(res.rows.map((r) => mapExpiry(r))),
    total: res.total,
    clampedPage: res.clampedPage,
  };
}

export async function fetchAllExpiryForExport(
  client: SupabaseClient,
  params: {
    search: string;
    ptFilter: string;
    supplierFilter: string;
    itemStatusFilter?: 'ALL' | 'active' | 'out_of_stock';
  }
): Promise<{ rows: ExpiryTrackingItem[]; error?: string }> {
  recordClientDbOp();
  const ptFilter = params.ptFilter.trim();
  const supplierFilter = params.supplierFilter.trim();
  const search = params.search.trim();
  const itemStatusFilter = params.itemStatusFilter || 'ALL';

  const runChunked = (columns: string, withStatusFilter: boolean) =>
    fetchAllRowsInChunks(
      (from, to) => {
        let q = client
          .from('expiry_tracking')
          .select(columns)
          .order('exp_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to);

        if (ptFilter) {
          q = q.ilike('pt_code', `%${ptFilter}%`);
        }
        if (supplierFilter) {
          q = q.ilike('supplier_system_name', `%${supplierFilter}%`);
        }
        if (withStatusFilter && itemStatusFilter !== 'ALL') {
          q = q.eq('item_status', itemStatusFilter);
        }
        if (search) {
          q = q.or(
            `product_code.ilike.%${search}%,barcode.ilike.%${search}%,product_name.ilike.%${search}%,supplier_system_name.ilike.%${search}%,pt_code.ilike.%${search}%`
          );
        }
        return q;
      },
      10000,
      500
    );

  let res = await runChunked(EXPIRY_COLUMNS_V2, true);
  if (res.error && isMissingColumnError(res.error.message, res.error.code)) {
    res = await runChunked(EXPIRY_COLUMNS_LEGACY, false);
  }

  if (res.error) {
    return {
      rows: [],
      error: formatSupabaseReadError(res.error.message, 'xuất Kiểm soát HSD'),
    };
  }
  return { rows: dedupeExpiryById(res.rows.map((r) => mapExpiry(r))) };
}

export async function upsertExpiryItem(
  client: SupabaseClient,
  item: Omit<ExpiryTrackingItem, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const id = item.id || `exp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const qty = Math.max(0, Math.round(Number(item.quantity ?? 1)));
  const itemStatus: ExpiryTrackingItem['itemStatus'] =
    qty <= 0 ? 'out_of_stock' : item.itemStatus === 'out_of_stock' ? 'out_of_stock' : 'active';
  const basePayload = {
    id,
    product_code: item.productCode.trim(),
    barcode: item.barcode.trim(),
    product_name: item.productName.trim(),
    unit: item.unit.trim(),
    supplier_system_name: item.supplierSystemName.trim(),
    return_policy: item.returnPolicy.trim(),
    warn_months_before: item.warnMonthsBefore || 0,
    mfg_date: item.mfgDate.trim(),
    exp_date: item.expDate.trim(),
    pt_code: item.ptCode.trim(),
    note: item.note.trim(),
    updated_by: authCheck.email || normalizeEmail(item.updatedBy),
    updated_at: new Date().toISOString(),
  };

  let { error } = await client.from('expiry_tracking').upsert(
    {
      ...basePayload,
      quantity: qty,
      item_status: itemStatus,
    },
    { onConflict: 'id' }
  );

  if (error && isMissingColumnError(error.message, (error as { code?: string }).code)) {
    const retry = await client
      .from('expiry_tracking')
      .upsert(basePayload, { onConflict: 'id' });
    error = retry.error;
  }

  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'expiry_tracking',
        'Không thể lưu thông tin hạn sử dụng.'
      ),
    };
  }
  appCache.invalidatePrefix('overview:');
  return {};
}

export async function updateExpiryPromoNoteById(
  client: SupabaseClient,
  expiryId: string,
  nextNoteBuilder: (currentNote: string) => string,
  actorEmail: string
): Promise<{ nextNote?: string; error?: string }> {
  const cleanId = expiryId.trim();
  if (!cleanId) return {};
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const { data: existing, error: readErr } = await client
    .from('expiry_tracking')
    .select('id,note')
    .eq('id', cleanId)
    .maybeSingle();

  if (readErr) {
    return {
      error: formatSupabaseReadError(readErr.message, 'cập nhật ghi chú HSD'),
    };
  }
  if (!existing) {
    return {};
  }

  const nextNote = nextNoteBuilder(String(existing.note || ''));
  recordClientDbOp();
  const { error: writeErr } = await client
    .from('expiry_tracking')
    .update({
      note: nextNote,
      updated_by: authCheck.email || normalizeEmail(actorEmail),
      updated_at: new Date().toISOString(),
    })
    .eq('id', cleanId);

  if (writeErr) {
    return {
      error: formatSupabaseWriteError(
        writeErr.message,
        'expiry_tracking',
        'Không thể cập nhật ghi chú đề xuất CTKM cho dòng HSD.'
      ),
    };
  }
  appCache.invalidatePrefix('overview:');
  return { nextNote };
}

export async function updateExpiryPromoNotesByCodeAndExp(
  client: SupabaseClient,
  productCode: string,
  expDate: string,
  nextNoteBuilder: (currentNote: string) => string,
  actorEmail: string,
  excludeIds: string[] = []
): Promise<{ updatedCount: number; error?: string }> {
  const targetCodeKey = normalizePromoCodeKey(productCode);
  const cleanExp = expDate.trim();
  if (!targetCodeKey || !cleanExp) return { updatedCount: 0 };

  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { updatedCount: 0, error: authCheck.error };

  recordClientDbOp();
  const { data: candidates, error: readErr } = await client
    .from('expiry_tracking')
    .select('id,product_code,exp_date,note')
    .eq('exp_date', cleanExp)
    .limit(500);

  if (readErr) {
    return {
      updatedCount: 0,
      error: formatSupabaseReadError(readErr.message, 'đồng bộ ghi chú HSD theo mã hàng & HSD'),
    };
  }

  const excluded = new Set(excludeIds.filter(Boolean));
  const matched = (candidates || []).filter((row) => {
    const id = String(row.id || '');
    if (!id || excluded.has(id)) return false;
    return (
      normalizePromoCodeKey(String(row.product_code || '')) === targetCodeKey &&
      String(row.exp_date || '').trim() === cleanExp
    );
  });

  if (matched.length === 0) {
    return { updatedCount: 0 };
  }

  const actor = authCheck.email || normalizeEmail(actorEmail);
  const nowIso = new Date().toISOString();
  let updatedCount = 0;

  for (const row of matched) {
    const curNote = String(row.note || '');
    const nextNote = nextNoteBuilder(curNote);
    if (nextNote === curNote) {
      updatedCount += 1;
      continue;
    }
    recordClientDbOp();
    const { error: writeErr } = await client
      .from('expiry_tracking')
      .update({
        note: nextNote,
        updated_by: actor,
        updated_at: nowIso,
      })
      .eq('id', String(row.id));

    if (writeErr) {
      return {
        updatedCount,
        error: formatSupabaseWriteError(
          writeErr.message,
          'expiry_tracking',
          'Không thể đồng bộ ghi chú duyệt CTKM sang Kiểm soát HSD.'
        ),
      };
    }
    updatedCount += 1;
  }

  if (updatedCount > 0) {
    appCache.invalidatePrefix('overview:');
  }
  return { updatedCount };
}

export async function lookupActivePromotionRateByCode(
  client: SupabaseClient,
  productCode: string
): Promise<number | null> {
  const cleanCode = productCode.trim();
  if (!cleanCode) return null;
  recordClientDbOp();
  const { data, error } = await client
    .from('promotions')
    .select('discount_rate,status')
    .ilike('product_code', cleanCode)
    .order('updated_at', { ascending: false })
    .limit(5);

  if (error || !data || data.length === 0) return null;
  const active = data.find((r) => String(r.status || 'active') === 'active') || data[0];
  const rate = Number(active.discount_rate);
  return Number.isFinite(rate) ? Math.max(0, Math.min(100, rate)) : null;
}

export async function batchUpsertExpiryItems(
  client: SupabaseClient,
  items: Array<Omit<ExpiryTrackingItem, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }>
): Promise<{ saved: number; error?: string }> {
  if (items.length === 0) return { saved: 0 };
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { saved: 0, error: authCheck.error };

  const actorEmail = authCheck.email;
  const nowIso = new Date().toISOString();
  const buildPayloads = (includeV2: boolean) =>
    items.map((item, idx) => {
      const qty = Math.max(0, Math.round(Number(item.quantity ?? 1)));
      const itemStatus: ExpiryTrackingItem['itemStatus'] =
        qty <= 0 ? 'out_of_stock' : item.itemStatus === 'out_of_stock' ? 'out_of_stock' : 'active';
      const base = {
        id:
          item.id ||
          `exp-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        product_code: item.productCode.trim(),
        barcode: item.barcode.trim(),
        product_name: item.productName.trim(),
        unit: item.unit.trim(),
        supplier_system_name: item.supplierSystemName.trim(),
        return_policy: item.returnPolicy.trim(),
        warn_months_before: item.warnMonthsBefore || 0,
        mfg_date: item.mfgDate.trim(),
        exp_date: item.expDate.trim(),
        pt_code: item.ptCode.trim(),
        note: item.note.trim(),
        updated_by: actorEmail || normalizeEmail(item.updatedBy),
        updated_at: nowIso,
      };
      return includeV2 ? { ...base, quantity: qty, item_status: itemStatus } : base;
    });

  let useV2 = true;
  let saved = 0;
  let chunkSize = 100;
  let idx = 0;

  while (idx < items.length) {
    const slice = buildPayloads(useV2).slice(idx, idx + chunkSize);
    recordClientDbOp();
    const { error } = await client
      .from('expiry_tracking')
      .upsert(slice, { onConflict: 'id' });

    if (error) {
      if (useV2 && isMissingColumnError(error.message, (error as { code?: string }).code)) {
        useV2 = false;
        continue;
      }
      if (isStatementTimeoutError(error.message) && chunkSize > 25) {
        chunkSize = 25;
        continue;
      }
      if (saved > 0) appCache.invalidatePrefix('overview:');
      return {
        saved,
        error: formatSupabaseWriteError(
          error.message,
          'expiry_tracking',
          'Không thể lưu hàng loạt dữ liệu hạn sử dụng.'
        ),
      };
    }

    saved += slice.length;
    idx += slice.length;
  }

  appCache.invalidatePrefix('overview:');
  return { saved };
}

export async function deleteExpiryBatch(
  client: SupabaseClient,
  ids: string[]
): Promise<{ error?: string }> {
  if (ids.length === 0) return {};
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  for (let i = 0; i < ids.length; i += 100) {
    recordClientDbOp();
    const { error } = await client
      .from('expiry_tracking')
      .delete()
      .in('id', ids.slice(i, i + 100));
    if (error) {
      return {
        error: formatSupabaseWriteError(
          error.message,
          'expiry_tracking',
          'Không thể xóa bản ghi hạn sử dụng.'
        ),
      };
    }
  }
  appCache.invalidatePrefix('overview:');
  return {};
}

export async function deleteAllExpiryRecords(
  client: SupabaseClient
): Promise<{ deleted: number; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { deleted: 0, error: authCheck.error };

  const allIds: string[] = [];
  const seenIds = new Set<string>();
  let pageSize = 1000;
  let offset = 0;

  while (true) {
    recordClientDbOp();
    const { data, error } = await client
      .from('expiry_tracking')
      .select('id')
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) {
      if (
        isRangeNotSatisfiableError(
          error.message,
          (error as { code?: string }).code
        )
      ) {
        break;
      }
      if (isStatementTimeoutError(error.message) && pageSize > 100) {
        pageSize = Math.max(100, Math.floor(pageSize / 4));
        continue;
      }
      return {
        deleted: 0,
        error: formatSupabaseReadError(error.message, 'Kiểm soát HSD'),
      };
    }

    const batch = (data || []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const id = String(row.id || '');
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      allIds.push(id);
    }

    if (batch.length < pageSize) break;
    offset += batch.length;
  }

  if (allIds.length === 0) return { deleted: 0 };

  let deleted = 0;
  let delChunkSize = 100;
  let delIdx = 0;

  while (delIdx < allIds.length) {
    const idChunk = allIds.slice(delIdx, delIdx + delChunkSize);
    recordClientDbOp();
    const { error } = await client.from('expiry_tracking').delete().in('id', idChunk);
    if (error) {
      if (isStatementTimeoutError(error.message) && delChunkSize > 25) {
        delChunkSize = 25;
        continue;
      }
      if (deleted > 0) appCache.invalidatePrefix('overview:');
      return {
        deleted,
        error: formatSupabaseWriteError(
          error.message,
          'expiry_tracking',
          'Không thể xóa toàn bộ dữ liệu kiểm soát HSD.'
        ),
      };
    }
    deleted += idChunk.length;
    delIdx += idChunk.length;
  }

  if (deleted > 0) appCache.invalidatePrefix('overview:');
  return { deleted };
}

// ============================================================================
// Goods Return Records (Đổi trả hàng hóa)
// ============================================================================
const RETURN_COLUMNS_V2 =
  'id,pt_code,supplier_system_name,product_summary,return_method,progress,reported_date,completed_date,last_update_note,updated_by,created_at,updated_at';
const RETURN_COLUMNS_LEGACY =
  'id,pt_code,supplier_system_name,product_summary,return_method,progress,reported_date,last_update_note,updated_by,created_at,updated_at';

function mapReturnRecord(r: Record<string, unknown>): ReturnRecordItem {
  return {
    id: String(r.id),
    ptCode: String(r.pt_code || ''),
    supplierSystemName: String(r.supplier_system_name || ''),
    productSummary: String(r.product_summary || ''),
    returnMethod: String(r.return_method || ''),
    progress: r.progress === 'completed' ? 'completed' : 'processing',
    reportedDate: String(r.reported_date || ''),
    completedDate: String(r.completed_date || ''),
    lastUpdateNote: String(r.last_update_note || ''),
    updatedBy: String(r.updated_by || ''),
    createdAt: r.created_at ? String(r.created_at) : null,
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  };
}

export type ReturnSortOption = 'supplier_asc' | 'reported_asc' | 'reported_desc';

export interface ReturnSummaryStats {
  processingTotal: number;
  processingThisWeek: number;
  processingThisMonth: number;
  completedThisWeek: number;
  completedThisMonth: number;
  weekStart: string;
  weekEnd: string;
  monthLabel: string;
}

function sortReturnRecordList(rows: ReturnRecordItem[], sortBy: ReturnSortOption): ReturnRecordItem[] {
  const copy = [...rows];
  copy.sort((a, b) => {
    if (sortBy === 'reported_asc') {
      const da = a.reportedDate || '9999-12-31';
      const db = b.reportedDate || '9999-12-31';
      if (da !== db) return da.localeCompare(db);
      return a.supplierSystemName.localeCompare(b.supplierSystemName, 'vi', {
        sensitivity: 'base',
      });
    }
    if (sortBy === 'reported_desc') {
      const da = a.reportedDate || '';
      const db = b.reportedDate || '';
      if (da !== db) return db.localeCompare(da);
      return a.supplierSystemName.localeCompare(b.supplierSystemName, 'vi', {
        sensitivity: 'base',
      });
    }
    const supCmp = a.supplierSystemName.localeCompare(b.supplierSystemName, 'vi', {
      sensitivity: 'base',
    });
    if (supCmp !== 0) return supCmp;
    return (a.reportedDate || '').localeCompare(b.reportedDate || '');
  });
  return copy;
}

export async function fetchReturnsPage(
  client: SupabaseClient,
  params: {
    page: number;
    pageSize: number;
    supplierFilter: string;
    itemFilter: string;
    methodFilter: string;
    ptFilter: string;
    progressFilter?: 'ALL' | 'processing' | 'completed';
    sortBy?: ReturnSortOption;
  }
): Promise<{ rows: ReturnRecordItem[]; total: number; clampedPage?: number; error?: string }> {
  recordClientDbOp();
  const supplierFilter = params.supplierFilter.trim();
  const itemFilter = params.itemFilter.trim();
  const methodFilter = params.methodFilter.trim();
  const ptFilter = params.ptFilter.trim();
  const progressFilter = params.progressFilter || 'ALL';
  const sortBy: ReturnSortOption = params.sortBy || 'supplier_asc';

  const runWithColumns = (columns: string) =>
    runPagedQueryWithTimeoutFallback(
      (countMode, from, to) => {
        let q = client
          .from('return_records')
          .select(columns, countMode ? { count: countMode } : undefined);

        if (sortBy === 'reported_asc') {
          q = q
            .order('reported_date', { ascending: true })
            .order('supplier_system_name', { ascending: true });
        } else if (sortBy === 'reported_desc') {
          q = q
            .order('reported_date', { ascending: false })
            .order('supplier_system_name', { ascending: true });
        } else {
          q = q
            .order('supplier_system_name', { ascending: true })
            .order('reported_date', { ascending: true });
        }
        q = q.range(from, to);

        if (progressFilter !== 'ALL') {
          q = q.eq('progress', progressFilter);
        }
        if (supplierFilter) {
          q = q.ilike('supplier_system_name', `%${supplierFilter}%`);
        }
        if (itemFilter) {
          q = q.ilike('product_summary', `%${itemFilter}%`);
        }
        if (methodFilter) {
          q = q.ilike('return_method', `%${methodFilter}%`);
        }
        if (ptFilter) {
          q = q.ilike('pt_code', `%${ptFilter}%`);
        }
        return q;
      },
      params.page,
      params.pageSize,
      'Đổi trả hàng hóa'
    );

  let res = await runWithColumns(RETURN_COLUMNS_V2);
  if (res.error && isMissingColumnError(res.error)) {
    res = await runWithColumns(RETURN_COLUMNS_LEGACY);
  }

  if (res.error) return { rows: [], total: 0, error: res.error };
  const mapped = res.rows.map((r) => mapReturnRecord(r));
  return {
    rows: sortReturnRecordList(mapped, sortBy),
    total: res.total,
    clampedPage: res.clampedPage,
  };
}

export async function fetchAllReturnsForExport(
  client: SupabaseClient,
  params: {
    supplierFilter: string;
    itemFilter: string;
    methodFilter: string;
    ptFilter: string;
    progressFilter?: 'ALL' | 'processing' | 'completed';
    sortBy?: ReturnSortOption;
  }
): Promise<{ rows: ReturnRecordItem[]; error?: string }> {
  recordClientDbOp();
  const supplierFilter = params.supplierFilter.trim();
  const itemFilter = params.itemFilter.trim();
  const methodFilter = params.methodFilter.trim();
  const ptFilter = params.ptFilter.trim();
  const progressFilter = params.progressFilter || 'ALL';
  const sortBy: ReturnSortOption = params.sortBy || 'supplier_asc';

  const runChunked = (columns: string) =>
    fetchAllRowsInChunks(
      (from, to) => {
        let q = client.from('return_records').select(columns);

        if (sortBy === 'reported_asc') {
          q = q
            .order('reported_date', { ascending: true })
            .order('supplier_system_name', { ascending: true });
        } else if (sortBy === 'reported_desc') {
          q = q
            .order('reported_date', { ascending: false })
            .order('supplier_system_name', { ascending: true });
        } else {
          q = q
            .order('supplier_system_name', { ascending: true })
            .order('reported_date', { ascending: true });
        }
        q = q.range(from, to);

        if (progressFilter !== 'ALL') {
          q = q.eq('progress', progressFilter);
        }
        if (supplierFilter) {
          q = q.ilike('supplier_system_name', `%${supplierFilter}%`);
        }
        if (itemFilter) {
          q = q.ilike('product_summary', `%${itemFilter}%`);
        }
        if (methodFilter) {
          q = q.ilike('return_method', `%${methodFilter}%`);
        }
        if (ptFilter) {
          q = q.ilike('pt_code', `%${ptFilter}%`);
        }
        return q;
      },
      10000,
      500
    );

  let res = await runChunked(RETURN_COLUMNS_V2);
  if (res.error && isMissingColumnError(res.error.message, res.error.code)) {
    res = await runChunked(RETURN_COLUMNS_LEGACY);
  }

  if (res.error) {
    return {
      rows: [],
      error: formatSupabaseReadError(res.error.message, 'xuất Đổi trả hàng hóa'),
    };
  }
  return { rows: sortReturnRecordList(res.rows.map((r) => mapReturnRecord(r)), sortBy) };
}

export async function fetchReturnSummaryStats(
  client: SupabaseClient
): Promise<ReturnSummaryStats> {
  const now = new Date();
  const toYmd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
      d.getDate()
    ).padStart(2, '0')}`;

  const day = now.getDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6);
  const weekStart = toYmd(mon);
  const weekEnd = toYmd(sun);

  const monthStartDate = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEndDate = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  const monthStart = toYmd(monthStartDate);
  const monthEnd = toYmd(monthEndDate);
  const monthLabel = `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;

  recordClientDbOp();
  let res = await fetchAllRowsInChunks(
    (from, to) =>
      client
        .from('return_records')
        .select('progress,reported_date,completed_date,updated_at')
        .range(from, to),
    5000,
    1000
  );

  if (res.error && isMissingColumnError(res.error.message, res.error.code)) {
    recordClientDbOp();
    res = await fetchAllRowsInChunks(
      (from, to) =>
        client
          .from('return_records')
          .select('progress,reported_date,updated_at')
          .range(from, to),
      5000,
      1000
    );
  }

  const toLocalYmd = (rawVal: unknown): string => {
    const raw = String(rawVal || '').trim();
    if (!raw) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    if (/^\d{4}-\d{2}-\d{2}/.test(raw) && !raw.includes('T') && !raw.includes('Z')) {
      return raw.slice(0, 10);
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return toYmd(parsed);
    }
    return raw.slice(0, 10);
  };

  let processingTotal = 0;
  let processingThisWeek = 0;
  let processingThisMonth = 0;
  let completedThisWeek = 0;
  let completedThisMonth = 0;

  if (!res.error) {
    for (const r of res.rows) {
      const progress = r.progress === 'completed' ? 'completed' : 'processing';
      const reported = toLocalYmd(r.reported_date);
      const completedRaw = toLocalYmd(r.completed_date);
      const updatedRaw = toLocalYmd(r.updated_at);
      const effectiveCompleted = completedRaw || reported || updatedRaw;

      if (progress === 'processing') {
        processingTotal += 1;
        if (reported >= weekStart && reported <= weekEnd) processingThisWeek += 1;
        if (reported >= monthStart && reported <= monthEnd) processingThisMonth += 1;
      } else if (effectiveCompleted) {
        if (effectiveCompleted >= weekStart && effectiveCompleted <= weekEnd) {
          completedThisWeek += 1;
        }
        if (effectiveCompleted >= monthStart && effectiveCompleted <= monthEnd) {
          completedThisMonth += 1;
        }
      }
    }
  }

  return {
    processingTotal,
    processingThisWeek,
    processingThisMonth,
    completedThisWeek,
    completedThisMonth,
    weekStart,
    weekEnd,
    monthLabel,
  };
}

export async function fetchReturnFilterOptions(
  client: SupabaseClient
): Promise<{ suppliers: string[]; methods: string[]; ptCodes: string[] }> {
  recordClientDbOp();
  const res = await fetchAllRowsInChunks(
    (from, to) =>
      client
        .from('return_records')
        .select('supplier_system_name,return_method,pt_code')
        .range(from, to),
    5000,
    1000
  );

  if (res.error) {
    return { suppliers: [], methods: [], ptCodes: [] };
  }

  const supplierMap = new Map<string, string>();
  const methodMap = new Map<string, string>();
  const ptMap = new Map<string, string>();

  for (const r of res.rows) {
    const sup = String(r.supplier_system_name || '').trim();
    if (sup && !supplierMap.has(sup.toLowerCase())) {
      supplierMap.set(sup.toLowerCase(), sup);
    }
    const met = String(r.return_method || '').trim();
    if (met && !methodMap.has(met.toLowerCase())) {
      methodMap.set(met.toLowerCase(), met);
    }
    const pt = extractShortStaffName(String(r.pt_code || ''));
    if (pt && !ptMap.has(pt.toLowerCase())) {
      ptMap.set(pt.toLowerCase(), pt);
    }
  }

  const sortVi = (a: string, b: string) => a.localeCompare(b, 'vi');
  return {
    suppliers: Array.from(supplierMap.values()).sort(sortVi),
    methods: Array.from(methodMap.values()).sort(sortVi),
    ptCodes: Array.from(ptMap.values()).sort(sortVi),
  };
}

export async function fetchReturnKeysForSmartFilter(
  client: SupabaseClient
): Promise<{
  keys: Array<{
    supplierSystemName: string;
    productSummary: string;
    reportedDate: string;
  }>;
  error?: string;
}> {
  recordClientDbOp();
  const res = await fetchAllRowsInChunks(
    (from, to) =>
      client
        .from('return_records')
        .select('supplier_system_name,product_summary,reported_date')
        .range(from, to),
    10000,
    1000
  );

  if (res.error) {
    return {
      keys: [],
      error: formatSupabaseReadError(res.error.message, 'kiểm tra trùng lặp Đổi trả hàng hóa'),
    };
  }

  return {
    keys: res.rows.map((r) => ({
      supplierSystemName: String(r.supplier_system_name || ''),
      productSummary: String(r.product_summary || ''),
      reportedDate: String(r.reported_date || ''),
    })),
  };
}

export async function upsertReturnRecord(
  client: SupabaseClient,
  item: Omit<ReturnRecordItem, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const id = item.id || `ret-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const basePayload = {
    id,
    pt_code: item.ptCode.trim(),
    supplier_system_name: item.supplierSystemName.trim(),
    product_summary: item.productSummary.trim(),
    return_method: item.returnMethod.trim(),
    progress: item.progress,
    reported_date: item.reportedDate.trim(),
    last_update_note: item.lastUpdateNote.trim(),
    updated_by: authCheck.email || normalizeEmail(item.updatedBy),
    updated_at: new Date().toISOString(),
  };

  let { error } = await client.from('return_records').upsert(
    {
      ...basePayload,
      completed_date: item.progress === 'completed' ? item.completedDate.trim() : '',
    },
    { onConflict: 'id' }
  );

  if (error && isMissingColumnError(error.message, (error as { code?: string }).code)) {
    const retry = await client
      .from('return_records')
      .upsert(basePayload, { onConflict: 'id' });
    error = retry.error;
  }

  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'return_records',
        'Không thể lưu hồ sơ đổi trả hàng hóa.'
      ),
    };
  }
  appCache.invalidatePrefix('overview:');
  return {};
}

export async function batchUpsertReturnRecords(
  client: SupabaseClient,
  items: Array<Omit<ReturnRecordItem, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }>
): Promise<{ saved: number; error?: string }> {
  if (items.length === 0) return { saved: 0 };
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { saved: 0, error: authCheck.error };

  const actorEmail = authCheck.email;
  const nowIso = new Date().toISOString();
  const buildPayloads = (includeCompletedDate: boolean) =>
    items.map((item, idx) => {
      const base = {
        id:
          item.id ||
          `ret-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        pt_code: item.ptCode.trim(),
        supplier_system_name: item.supplierSystemName.trim(),
        product_summary: item.productSummary.trim(),
        return_method: item.returnMethod.trim(),
        progress: item.progress,
        reported_date: item.reportedDate.trim(),
        last_update_note: item.lastUpdateNote.trim(),
        updated_by: actorEmail || normalizeEmail(item.updatedBy),
        updated_at: nowIso,
      };
      return includeCompletedDate
        ? {
            ...base,
            completed_date:
              item.progress === 'completed' ? item.completedDate.trim() : '',
          }
        : base;
    });

  let useCompletedDate = true;
  let saved = 0;
  let chunkSize = 100;
  let idx = 0;

  while (idx < items.length) {
    const slice = buildPayloads(useCompletedDate).slice(idx, idx + chunkSize);
    recordClientDbOp();
    const { error } = await client
      .from('return_records')
      .upsert(slice, { onConflict: 'id' });

    if (error) {
      if (
        useCompletedDate &&
        isMissingColumnError(error.message, (error as { code?: string }).code)
      ) {
        useCompletedDate = false;
        continue;
      }
      if (isStatementTimeoutError(error.message) && chunkSize > 25) {
        chunkSize = 25;
        continue;
      }
      if (saved > 0) appCache.invalidatePrefix('overview:');
      return {
        saved,
        error: formatSupabaseWriteError(
          error.message,
          'return_records',
          'Không thể lưu hàng loạt hồ sơ đổi trả hàng hóa.'
        ),
      };
    }

    saved += slice.length;
    idx += slice.length;
  }

  appCache.invalidatePrefix('overview:');
  return { saved };
}

export async function deleteReturnRecords(
  client: SupabaseClient,
  ids: string[]
): Promise<{ error?: string }> {
  if (ids.length === 0) return {};
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  for (let i = 0; i < ids.length; i += 100) {
    recordClientDbOp();
    const { error } = await client
      .from('return_records')
      .delete()
      .in('id', ids.slice(i, i + 100));
    if (error) {
      return {
        error: formatSupabaseWriteError(
          error.message,
          'return_records',
          'Không thể xóa hồ sơ đổi trả hàng hóa.'
        ),
      };
    }
  }
  appCache.invalidatePrefix('overview:');
  return {};
}

// ============================================================================
// Promotions (Chương trình khuyến mãi)
// ============================================================================
function mapPromotion(r: Record<string, unknown>): PromotionItem {
  const regularPrice = Number(r.regular_price || 0);
  const discountRate = Number(r.discount_rate || 0);
  const computed =
    discountRate <= 0
      ? Math.round(regularPrice)
      : Math.round(regularPrice * (1 - discountRate / 100));
  return {
    id: String(r.id),
    productCode: String(r.product_code),
    barcode: String(r.barcode || ''),
    productName: String(r.product_name || ''),
    hasBBadge: Boolean(r.has_b_badge),
    unit: String(r.unit || ''),
    expDate: String(r.exp_date || ''),
    quantity: Number(r.quantity || 0),
    discountRate,
    regularPrice,
    promoPrice: r.promo_price !== undefined ? Number(r.promo_price) : computed,
    ptCode: String(r.pt_code || ''),
    status: (String(r.status || 'active') as PromotionItem['status']) || 'active',
    updatedBy: String(r.updated_by || ''),
    createdAt: r.created_at ? String(r.created_at) : null,
    updatedAt: r.updated_at ? String(r.updated_at) : null,
  };
}

function dedupePromotionsById(items: PromotionItem[]): PromotionItem[] {
  const seen = new Set<string>();
  const unique: PromotionItem[] = [];
  for (const item of items) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

export async function fetchPromotionsPage(
  client: SupabaseClient,
  params: {
    page: number;
    pageSize: number;
    search: string;
    statusFilter: 'ALL' | 'active' | 'scheduled' | 'ended';
    onlyBBadge: 'ALL' | 'YES' | 'NO';
  }
): Promise<{ rows: PromotionItem[]; total: number; clampedPage?: number; error?: string }> {
  recordClientDbOp();
  const search = params.search.trim();

  const res = await runPagedQueryWithTimeoutFallback(
    (countMode, from, to) => {
      let q = client
        .from('promotions')
        .select(
          'id,product_code,barcode,product_name,has_b_badge,unit,exp_date,quantity,discount_rate,regular_price,promo_price,pt_code,status,updated_by,created_at,updated_at',
          countMode ? { count: countMode } : undefined
        )
        .order('exp_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to);

      if (params.statusFilter !== 'ALL') {
        q = q.eq('status', params.statusFilter);
      }
      if (params.onlyBBadge === 'YES') {
        q = q.eq('has_b_badge', true);
      } else if (params.onlyBBadge === 'NO') {
        q = q.eq('has_b_badge', false);
      }
      if (search) {
        q = q.or(
          `product_code.ilike.%${search}%,barcode.ilike.%${search}%,product_name.ilike.%${search}%`
        );
      }
      return q;
    },
    params.page,
    params.pageSize,
    'Chương trình khuyến mãi'
  );

  if (res.error) return { rows: [], total: 0, error: res.error };
  return {
    rows: dedupePromotionsById(res.rows.map((r) => mapPromotion(r))),
    total: res.total,
    clampedPage: res.clampedPage,
  };
}

export async function fetchAllPromotionsForExport(
  client: SupabaseClient,
  params: {
    search: string;
    statusFilter: 'ALL' | 'active' | 'scheduled' | 'ended';
    onlyBBadge: 'ALL' | 'YES' | 'NO';
  }
): Promise<{ rows: PromotionItem[]; error?: string }> {
  recordClientDbOp();
  const search = params.search.trim();

  const res = await fetchAllRowsInChunks(
    (from, to) => {
      let q = client
        .from('promotions')
        .select(
          'id,product_code,barcode,product_name,has_b_badge,unit,exp_date,quantity,discount_rate,regular_price,promo_price,pt_code,status,updated_by,created_at,updated_at'
        )
        .order('exp_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to);

      if (params.statusFilter !== 'ALL') {
        q = q.eq('status', params.statusFilter);
      }
      if (params.onlyBBadge === 'YES') {
        q = q.eq('has_b_badge', true);
      } else if (params.onlyBBadge === 'NO') {
        q = q.eq('has_b_badge', false);
      }
      if (search) {
        q = q.or(
          `product_code.ilike.%${search}%,barcode.ilike.%${search}%,product_name.ilike.%${search}%`
        );
      }
      return q;
    },
    10000,
    500
  );

  if (res.error) {
    return {
      rows: [],
      error: formatSupabaseReadError(res.error.message, 'xuất Chương trình khuyến mãi'),
    };
  }
  return { rows: dedupePromotionsById(res.rows.map((r) => mapPromotion(r))) };
}

export async function fetchAllPromotionsForSync(
  client: SupabaseClient
): Promise<{ rows: PromotionItem[]; error?: string }> {
  return fetchAllPromotionsForExport(client, {
    search: '',
    statusFilter: 'ALL',
    onlyBBadge: 'ALL',
  });
}

export interface PromotionSummaryStats {
  activeTotal: number;
  activeThisWeek: number;
  activeThisMonth: number;
  activeExpiringThisWeek: number;
  activeExpiringThisMonth: number;
  endedTotal: number;
  endedThisWeek: number;
  endedThisMonth: number;
  weekStart: string;
  weekEnd: string;
  monthLabel: string;
}

export async function fetchPromotionSummaryStats(
  client: SupabaseClient
): Promise<PromotionSummaryStats> {
  const now = new Date();
  const toYmd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
      d.getDate()
    ).padStart(2, '0')}`;

  const toLocalYmd = (rawVal: unknown): string => {
    const raw = String(rawVal || '').trim();
    if (!raw) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    if (/^\d{4}-\d{2}-\d{2}/.test(raw) && !raw.includes('T') && !raw.includes('Z')) {
      return raw.slice(0, 10);
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return toYmd(parsed);
    }
    return raw.slice(0, 10);
  };

  const day = now.getDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6);
  const weekStart = toYmd(mon);
  const weekEnd = toYmd(sun);

  const monthStartDate = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEndDate = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  const monthStart = toYmd(monthStartDate);
  const monthEnd = toYmd(monthEndDate);
  const monthLabel = `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;

  recordClientDbOp();
  const res = await fetchAllRowsInChunks(
    (from, to) =>
      client
        .from('promotions')
        .select('status,exp_date,created_at,updated_at')
        .range(from, to),
    10000,
    1000
  );

  let activeTotal = 0;
  let activeThisWeek = 0;
  let activeThisMonth = 0;
  let activeExpiringThisWeek = 0;
  let activeExpiringThisMonth = 0;
  let endedTotal = 0;
  let endedThisWeek = 0;
  let endedThisMonth = 0;

  if (!res.error) {
    for (const r of res.rows) {
      const status = String(r.status || 'active');
      const expYmd = toLocalYmd(r.exp_date);
      const activityYmd = toLocalYmd(r.updated_at) || toLocalYmd(r.created_at) || expYmd;

      if (status === 'active') {
        activeTotal += 1;
        if (activityYmd >= weekStart && activityYmd <= weekEnd) {
          activeThisWeek += 1;
        }
        if (activityYmd >= monthStart && activityYmd <= monthEnd) {
          activeThisMonth += 1;
        }
        if (expYmd >= weekStart && expYmd <= weekEnd) {
          activeExpiringThisWeek += 1;
        }
        if (expYmd >= monthStart && expYmd <= monthEnd) {
          activeExpiringThisMonth += 1;
        }
      } else if (status === 'ended') {
        endedTotal += 1;
        const endedRefYmd = toLocalYmd(r.updated_at) || expYmd || toLocalYmd(r.created_at);
        if (endedRefYmd >= weekStart && endedRefYmd <= weekEnd) {
          endedThisWeek += 1;
        }
        if (endedRefYmd >= monthStart && endedRefYmd <= monthEnd) {
          endedThisMonth += 1;
        }
      }
    }
  }

  return {
    activeTotal,
    activeThisWeek,
    activeThisMonth,
    activeExpiringThisWeek,
    activeExpiringThisMonth,
    endedTotal,
    endedThisWeek,
    endedThisMonth,
    weekStart,
    weekEnd,
    monthLabel,
  };
}

export async function upsertPromotionItem(
  client: SupabaseClient,
  item: Omit<PromotionItem, 'id' | 'promoPrice' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<{ error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const id = item.id || `promo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const { error } = await client.from('promotions').upsert(
    {
      id,
      product_code: item.productCode.trim(),
      barcode: item.barcode.trim(),
      product_name: item.productName.trim(),
      has_b_badge: item.hasBBadge,
      unit: item.unit.trim(),
      exp_date: item.expDate.trim(),
      quantity: Math.max(0, Math.round(item.quantity)),
      discount_rate: Math.max(0, Math.min(100, Number(item.discountRate))),
      regular_price: Math.max(0, Number(item.regularPrice)),
      pt_code: item.ptCode.trim(),
      status: item.status,
      updated_by: authCheck.email || normalizeEmail(item.updatedBy),
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'id' }
  );
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'promotions',
        'Không thể lưu chương trình khuyến mãi.'
      ),
    };
  }
  appCache.invalidatePrefix('overview:');
  return {};
}

export async function batchSyncActivePromotions(
  client: SupabaseClient,
  params: {
    toInsert: Array<Omit<PromotionItem, 'id' | 'promoPrice' | 'createdAt' | 'updatedAt'>>;
    toUpdate: Array<{ id: string; discountRate: number; quantity?: number; ptCode?: string; regularPrice?: number }>;
  }
): Promise<{ inserted: number; updated: number; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { inserted: 0, updated: 0, error: authCheck.error };

  const actorEmail = authCheck.email;
  const nowIso = new Date().toISOString();
  let inserted = 0;
  let updated = 0;

  // 1. Batch insert new active promotion rows
  if (params.toInsert.length > 0) {
    const insertPayloads = params.toInsert.map((item, idx) => ({
      id: `promo-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      product_code: item.productCode.trim(),
      barcode: item.barcode.trim(),
      product_name: item.productName.trim(),
      has_b_badge: item.hasBBadge,
      unit: item.unit.trim(),
      exp_date: item.expDate.trim(),
      quantity: Math.max(0, Math.round(item.quantity)),
      discount_rate: Math.max(0, Math.min(100, Number(item.discountRate))),
      regular_price: Math.max(0, Number(item.regularPrice)),
      pt_code: item.ptCode.trim(),
      status: 'active',
      updated_by: actorEmail || normalizeEmail(item.updatedBy),
      updated_at: nowIso,
    }));

    for (let i = 0; i < insertPayloads.length; i += 80) {
      const chunk = insertPayloads.slice(i, i + 80);
      recordClientDbOp();
      const { error } = await client
        .from('promotions')
        .upsert(chunk, { onConflict: 'id' });
      if (error) {
        return {
          inserted,
          updated,
          error: formatSupabaseWriteError(
            error.message,
            'promotions',
            'Không thể thêm hàng loạt chương trình khuyến mãi.'
          ),
        };
      }
      inserted += chunk.length;
    }
  }

  // 2. Update discount rate & active status for matching productCode + expDate in bounded parallel batches
  if (params.toUpdate.length > 0) {
    const updateResults = await runInConcurrencyBatches(
      params.toUpdate,
      12,
      async (upd) => {
        recordClientDbOp();
        const patch: Record<string, unknown> = {
          discount_rate: Math.max(0, Math.min(100, Number(upd.discountRate))),
          status: 'active',
          updated_by: actorEmail,
          updated_at: nowIso,
        };
        if (upd.quantity !== undefined) {
          patch.quantity = Math.max(0, Math.round(upd.quantity));
        }
        if (upd.ptCode !== undefined && upd.ptCode.trim()) {
          patch.pt_code = upd.ptCode.trim();
        }
        if (upd.regularPrice !== undefined && upd.regularPrice > 0) {
          patch.regular_price = upd.regularPrice;
        }

        const { error } = await client
          .from('promotions')
          .update(patch)
          .eq('id', upd.id);
        return error ? error.message : null;
      }
    );

    const firstError = updateResults.find((msg): msg is string => Boolean(msg));
    updated = updateResults.filter((msg) => msg === null).length;
    if (firstError) {
      appCache.invalidatePrefix('overview:');
      return {
        inserted,
        updated,
        error: formatSupabaseWriteError(
          firstError,
          'promotions',
          'Không thể cập nhật tỷ lệ khuyến mãi.'
        ),
      };
    }
  }

  appCache.invalidatePrefix('overview:');
  return { inserted, updated };
}

export async function deletePromotionsBatch(
  client: SupabaseClient,
  ids: string[]
): Promise<{ error?: string }> {
  if (ids.length === 0) return {};
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  for (let i = 0; i < ids.length; i += 100) {
    recordClientDbOp();
    const { error } = await client
      .from('promotions')
      .delete()
      .in('id', ids.slice(i, i + 100));
    if (error) {
      return {
        error: formatSupabaseWriteError(
          error.message,
          'promotions',
          'Không thể xóa chương trình khuyến mãi.'
        ),
      };
    }
  }
  appCache.invalidatePrefix('overview:');
  return {};
}

export async function deleteAllPromotions(
  client: SupabaseClient
): Promise<{ deleted: number; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { deleted: 0, error: authCheck.error };

  const allIds: string[] = [];
  const seenIds = new Set<string>();
  let pageSize = 1000;
  let offset = 0;

  while (true) {
    recordClientDbOp();
    const { data, error } = await client
      .from('promotions')
      .select('id')
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) {
      if (
        isRangeNotSatisfiableError(
          error.message,
          (error as { code?: string }).code
        )
      ) {
        break;
      }
      if (isStatementTimeoutError(error.message) && pageSize > 100) {
        pageSize = Math.max(100, Math.floor(pageSize / 4));
        continue;
      }
      return {
        deleted: 0,
        error: formatSupabaseReadError(error.message, 'Chương trình khuyến mãi'),
      };
    }

    const batch = (data || []) as Array<Record<string, unknown>>;
    for (const row of batch) {
      const id = String(row.id || '');
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      allIds.push(id);
    }

    if (batch.length < pageSize) break;
    offset += batch.length;
  }

  if (allIds.length === 0) return { deleted: 0 };

  let deleted = 0;
  let delChunkSize = 100;
  let delIdx = 0;

  while (delIdx < allIds.length) {
    const idChunk = allIds.slice(delIdx, delIdx + delChunkSize);
    recordClientDbOp();
    const { error } = await client.from('promotions').delete().in('id', idChunk);
    if (error) {
      if (isStatementTimeoutError(error.message) && delChunkSize > 25) {
        delChunkSize = 25;
        continue;
      }
      if (deleted > 0) appCache.invalidatePrefix('overview:');
      return {
        deleted,
        error: formatSupabaseWriteError(
          error.message,
          'promotions',
          'Không thể xóa toàn bộ chương trình khuyến mãi.'
        ),
      };
    }
    deleted += idChunk.length;
    delIdx += idChunk.length;
  }

  if (deleted > 0) appCache.invalidatePrefix('overview:');
  return { deleted };
}

// ============================================================================
// Storage Manager & Compressed Media Upload (Metadata only, zero full-file fetch)
// ============================================================================
function classifyMimeCategory(name: string, mime: string): StorageFileEntry['category'] {
  const lower = `${name} ${mime}`.toLowerCase();
  if (lower.includes('image/') || /\.(webp|png|jpe?g|gif)$/.test(lower)) return 'image';
  if (lower.includes('pdf') || /\.pdf$/.test(lower)) return 'pdf';
  if (lower.includes('spreadsheet') || lower.includes('excel') || /\.(xlsx?|csv)$/.test(lower)) {
    return 'excel';
  }
  return 'other';
}

export async function uploadMediaPairToStorage(
  client: SupabaseClient,
  _uid: string,
  folder: 'avatars' | 'feedback',
  mainBlob: Blob,
  thumbBlob?: Blob
): Promise<{ path: string; thumbPath: string; error?: string }> {
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { path: '', thumbPath: '', error: authCheck.error };

  const ownerFolder = authCheck.userId;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const ext = mainBlob.type.includes('webp') ? 'webp' : 'jpg';
  const mainPath = `${ownerFolder}/${folder}/${stamp}.${ext}`;

  recordClientDbOp();
  const { error: mainErr } = await client.storage
    .from(STORAGE_BUCKET)
    .upload(mainPath, mainBlob, {
      contentType: mainBlob.type || 'image/webp',
      cacheControl: '31536000',
      upsert: false,
    });

  if (mainErr) {
    return {
      path: '',
      thumbPath: '',
      error: formatSupabaseWriteError(
        mainErr.message,
        'storage.objects',
        'Không thể tải tệp lên Storage.'
      ),
    };
  }

  let thumbPath = '';
  if (thumbBlob) {
    thumbPath = `${ownerFolder}/${folder}/${stamp}_thumb.${ext}`;
    recordClientDbOp();
    const { error: thumbErr } = await client.storage
      .from(STORAGE_BUCKET)
      .upload(thumbPath, thumbBlob, {
        contentType: thumbBlob.type || 'image/webp',
        cacheControl: '31536000',
        upsert: false,
      });
    if (thumbErr) {
      thumbPath = mainPath;
    }
  }

  return { path: mainPath, thumbPath };
}

export async function createSignedMediaUrl(
  client: SupabaseClient,
  path: string
): Promise<string | null> {
  if (!path) return null;
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  const cached = appCache.get<string>(`signed:${path}`);
  if (cached) return cached;

  recordClientDbOp();
  const { data, error } = await client.storage
    .from(STORAGE_BUCKET)
    .createSignedUrl(path, 3600);

  if (error || !data?.signedUrl) return null;
  appCache.set(`signed:${path}`, data.signedUrl, 45 * 60 * 1000);
  return data.signedUrl;
}

export async function listAllStorageObjectsRecursive(
  client: SupabaseClient,
  bucket = STORAGE_BUCKET
): Promise<{ files: StorageFileEntry[]; error?: string }> {
  const collected: StorageFileEntry[] = [];

  async function walk(prefix: string) {
    recordClientDbOp();
    const { data, error } = await client.storage.from(bucket).list(prefix, {
      limit: 200,
      sortBy: { column: 'created_at', order: 'desc' },
    });
    if (error) {
      throw new Error(error.message);
    }
    for (const item of data || []) {
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (!item.id) {
        // Folder entry
        await walk(fullPath);
      } else {
        const meta = (item.metadata || {}) as Record<string, unknown>;
        const mime = String(meta.mimetype || '');
        const sizeBytes = Number(meta.size || 0);
        collected.push({
          id: String(item.id),
          bucket,
          name: item.name,
          path: fullPath,
          sizeBytes,
          mimeType: mime,
          createdAt: item.created_at ? String(item.created_at) : null,
          updatedAt: item.updated_at ? String(item.updated_at) : null,
          ownerFolder: fullPath.split('/')[0] || '',
          category: classifyMimeCategory(item.name, mime),
        });
      }
    }
  }

  try {
    await walk('');
    return { files: collected };
  } catch (err) {
    return {
      files: [],
      error: err instanceof Error ? err.message : 'Không thể liệt kê tệp trong Storage.',
    };
  }
}

export async function getReferencedStoragePaths(
  client: SupabaseClient
): Promise<Set<string>> {
  recordClientDbOp(3);
  const [profilesRes, fbMainRes, fbThumbRes] = await Promise.all([
    client.from('user_profiles').select('avatar_path').neq('avatar_path', '').limit(2000),
    client
      .from('customer_feedbacks')
      .select('image_path')
      .neq('image_path', '')
      .limit(5000),
    client
      .from('customer_feedbacks')
      .select('image_thumb_path')
      .neq('image_thumb_path', '')
      .limit(5000),
  ]);
  const refs = new Set<string>();
  for (const p of profilesRes.data || []) {
    if (p.avatar_path) refs.add(String(p.avatar_path));
  }
  for (const f of fbMainRes.data || []) {
    if (f.image_path) refs.add(String(f.image_path));
  }
  for (const f of fbThumbRes.data || []) {
    if (f.image_thumb_path) refs.add(String(f.image_thumb_path));
  }
  return refs;
}

export async function deleteStorageFiles(
  client: SupabaseClient,
  bucket: string,
  paths: string[]
): Promise<{ error?: string }> {
  if (paths.length === 0) return {};
  const authCheck = await requireAuthenticatedSession(client);
  if (!authCheck.ok) return { error: authCheck.error };

  recordClientDbOp();
  const { error } = await client.storage.from(bucket).remove(paths);
  if (error) {
    return {
      error: formatSupabaseWriteError(
        error.message,
        'storage.objects',
        'Không thể xóa tệp trong Storage.'
      ),
    };
  }
  for (const p of paths) {
    appCache.invalidatePrefix(`signed:${p}`);
  }
  return {};
}

// ============================================================================
// Real Supabase Usage Proxy Client Call (/api/supabase-usage)
// ============================================================================
export type ResourceSeverity =
  | 'normal'
  | 'watch'
  | 'warning'
  | 'critical'
  | 'info'
  | 'unavailable';

export interface SupabaseResourceMetric {
  id:
    | 'database_size'
    | 'database_connections'
    | 'api_requests'
    | 'storage_size'
    | 'realtime'
    | 'auth'
    | 'egress';
  name: string;
  supported: boolean;
  currentValue: number | null;
  currentFormatted: string;
  limitValue: number | null;
  limitFormatted: string | null;
  usagePercent: number | null;
  severity: ResourceSeverity;
  statusLabel: string;
  detailNote: string;
  sourceLabel: string;
  updatedAt: string | null;
}

export interface SupabaseResourceAlert {
  id: string;
  resourceId: SupabaseResourceMetric['id'];
  resourceName: string;
  severity: 'watch' | 'warning' | 'critical';
  title: string;
  currentFormatted: string;
  limitFormatted: string | null;
  usagePercent: number | null;
  recordedAt: string;
  recommendation: string;
}

export interface SupabaseUsageProxyResponse {
  available: boolean;
  reason?: string;
  message?: string;
  httpStatus?: number;
  projectRef?: string | null;
  projectName?: string | null;
  region?: string | null;
  projectStatus?: string | null;
  plan?: string | null;
  cached?: boolean;
  detailCached?: boolean;
  cacheTtlSeconds?: number;
  detailCacheTtlSeconds?: number;
  refreshCooldownSec?: number;
  fetchedAt?: string;
  detailFetchedAt?: string | null;
  resources?: SupabaseResourceMetric[];
  alerts?: SupabaseResourceAlert[];
}

const USAGE_CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;
const usageClientCache = new Map<
  string,
  { fetchedAt: number; data: SupabaseUsageProxyResponse }
>();
const usageInFlight = new Map<string, Promise<SupabaseUsageProxyResponse>>();

function safeParseJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function mapProxyHttpFailure(status: number): SupabaseUsageProxyResponse {
  if (status === 401) {
    return {
      available: false,
      reason: 'unauthorized',
      httpStatus: 401,
      message:
        'Phiên đăng nhập hoặc token giám sát không hợp lệ / đã hết hạn (HTTP 401).',
    };
  }
  if (status === 403) {
    return {
      available: false,
      reason: 'forbidden',
      httpStatus: 403,
      message:
        'Tài khoản hoặc token thiếu quyền truy cập giám sát tài nguyên (HTTP 403).',
    };
  }
  if (status === 429) {
    return {
      available: false,
      reason: 'rate_limited',
      httpStatus: 429,
      message:
        'API giám sát đang bị giới hạn tần suất yêu cầu (HTTP 429). Vui lòng thử lại sau ít phút.',
    };
  }
  if (status >= 500) {
    return {
      available: false,
      reason: 'vercel_server_error',
      httpStatus: status,
      message: `Lỗi máy chủ API trên Vercel hoặc dịch vụ trung gian (HTTP ${status}). Hãy kiểm tra Vercel Functions Log và Redeploy bản mới nhất.`,
    };
  }
  return {
    available: false,
    reason: 'invalid_response',
    httpStatus: status,
    message: `API giám sát trả về phản hồi không đúng định dạng JSON (HTTP ${status}).`,
  };
}

export async function fetchSupabaseUsageMetrics(
  supabaseUrl: string,
  anonKey: string,
  jwt: string,
  forceRefresh = false
): Promise<SupabaseUsageProxyResponse> {
  const cacheKey = supabaseUrl.trim().toLowerCase();
  const cached = usageClientCache.get(cacheKey);
  if (
    !forceRefresh &&
    cached &&
    Date.now() - cached.fetchedAt < USAGE_CLIENT_CACHE_TTL_MS
  ) {
    return { ...cached.data, cached: true };
  }

  const inflight = usageInFlight.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const reqPromise = (async (): Promise<SupabaseUsageProxyResponse> => {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(
        `/api/supabase-usage${forceRefresh ? '?refresh=1' : ''}`,
        {
          headers: {
            Authorization: `Bearer ${jwt}`,
            'X-Supabase-Url': supabaseUrl,
            'X-Supabase-Anon-Key': anonKey,
            Accept: 'application/json',
          },
          cache: 'no-store',
          signal: controller.signal,
        }
      );

      const rawText = await res.text();
      const parsed = safeParseJsonObject(rawText);

      if (!parsed) {
        return mapProxyHttpFailure(res.status || 502);
      }

      const data = parsed as unknown as SupabaseUsageProxyResponse;
      if (!res.ok) {
        const fallback = mapProxyHttpFailure(res.status);
        return {
          ...fallback,
          ...data,
          available: false,
          httpStatus: res.status,
          message:
            typeof data.message === 'string' && data.message.trim()
              ? data.message
              : fallback.message,
        };
      }

      if (data.available) {
        usageClientCache.set(cacheKey, { fetchedAt: Date.now(), data });
      }
      return data;
    } catch (err) {
      return {
        available: false,
        reason: 'network_error',
        message:
          err instanceof Error && err.name === 'AbortError'
            ? 'Hết thời gian chờ phản hồi từ máy chủ giám sát (12 giây).'
            : 'Không thể kết nối tới API giám sát tài nguyên (/api/supabase-usage).',
      };
    } finally {
      globalThis.clearTimeout(timer);
      usageInFlight.delete(cacheKey);
    }
  })();

  usageInFlight.set(cacheKey, reqPromise);
  return reqPromise;
}

export type ManualSyncScope = 'returns' | 'promotions';

export async function fetchLastManualSyncTime(
  client: SupabaseClient,
  scope: ManualSyncScope
): Promise<Date | null> {
  const settingKey =
    scope === 'returns' ? 'manual_sync_returns_at' : 'manual_sync_promotions_at';
  const targetId =
    scope === 'returns' ? 'manual_sync_returns' : 'manual_sync_promotions';

  const candidates: number[] = [];

  try {
    const [settingRes, logRes] = await Promise.all([
      client
        .from('system_settings')
        .select('value,updated_at')
        .eq('key', settingKey)
        .maybeSingle(),
      client
        .from('activity_logs')
        .select('changes,created_at')
        .eq('target_id', targetId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (!settingRes.error && settingRes.data) {
      const val = (settingRes.data.value || {}) as Record<string, unknown>;
      const iso = typeof val.synced_at === 'string' ? val.synced_at : String(settingRes.data.updated_at || '');
      const parsed = iso ? new Date(iso) : null;
      if (parsed && !Number.isNaN(parsed.getTime())) {
        candidates.push(parsed.getTime());
      }
    }

    if (!logRes.error && logRes.data) {
      const ch = (logRes.data.changes || {}) as Record<string, unknown>;
      const iso = typeof ch.synced_at === 'string' ? ch.synced_at : String(logRes.data.created_at || '');
      const parsed = iso ? new Date(iso) : null;
      if (parsed && !Number.isNaN(parsed.getTime())) {
        candidates.push(parsed.getTime());
      }
    }
  } catch {
    // Ignore transient fetch errors; localStorage fallback remains intact
  }

  if (candidates.length === 0) return null;
  return new Date(Math.max(...candidates));
}

export async function saveManualSyncTime(
  client: SupabaseClient,
  scope: ManualSyncScope,
  clickedAt: Date,
  actorEmail: string
): Promise<void> {
  const iso = clickedAt.toISOString();
  const settingKey =
    scope === 'returns' ? 'manual_sync_returns_at' : 'manual_sync_promotions_at';

  try {
    const authCheck = await requireAuthenticatedSession(client);
    if (!authCheck.ok) return;

    await client.from('system_settings').upsert(
      {
        key: settingKey,
        value: { synced_at: iso },
        updated_by: authCheck.email || normalizeEmail(actorEmail),
        updated_at: iso,
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-manager roles cannot write system_settings; activity_logs still records the timestamp
  }
}

