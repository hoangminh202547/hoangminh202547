import type { LuckyWheelPrize, LuckyWheelResult, LuckyWheelTopic } from '../types';

const STORAGE_KEY = 'cua_hang_mini_lucky_wheel_v1';

export const LUCKY_WHEEL_COLORS = [
  '#2563EB', // blue
  '#059669', // emerald
  '#D97706', // amber
  '#DC2626', // red
  '#7C3AED', // violet
  '#0891B2', // cyan
  '#DB2777', // pink
  '#4F46E5', // indigo
  '#EA580C', // orange
  '#0D9488', // teal
];

export interface LuckyWheelLocalState {
  topics: LuckyWheelTopic[];
  results: LuckyWheelResult[];
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function createStarterTopics(): LuckyWheelTopic[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'topic_starter_weekly',
      title: 'Vòng quay may mắn chào tuần mới',
      description: 'Quay thưởng vui vẻ đầu tuần cho toàn bộ thành viên cửa hàng.',
      active: true,
      allowMultipleSpinsPerUser: true,
      prizes: [
        {
          id: 'prize_tra_sua',
          name: 'Ly trà sữa / cà phê',
          quantity: 5,
          remaining: 5,
          color: LUCKY_WHEEL_COLORS[0],
        },
        {
          id: 'prize_snack',
          name: 'Combo snack tự chọn',
          quantity: 8,
          remaining: 8,
          color: LUCKY_WHEEL_COLORS[1],
        },
        {
          id: 'prize_uu_tien_ca',
          name: 'Phiếu ưu tiên chọn ca',
          quantity: 3,
          remaining: 3,
          color: LUCKY_WHEEL_COLORS[2],
        },
        {
          id: 'prize_lixi_50k',
          name: 'Thưởng nóng 50.000đ',
          quantity: 2,
          remaining: 2,
          color: LUCKY_WHEEL_COLORS[3],
        },
        {
          id: 'prize_nuoc_uong',
          name: 'Nước giải khát miễn phí',
          quantity: 10,
          remaining: 10,
          color: LUCKY_WHEEL_COLORS[4],
        },
        {
          id: 'prize_may_man_lan_sau',
          name: 'Chúc bạn may mắn lần sau',
          quantity: 12,
          remaining: 12,
          color: LUCKY_WHEEL_COLORS[5],
        },
      ],
      createdByName: 'Cửa hàng Mini',
      updatedByName: 'Cửa hàng Mini',
      createdAt: now,
      updatedAt: now,
    },
  ];
}

function sanitizePrize(raw: Partial<LuckyWheelPrize>, idx: number): LuckyWheelPrize {
  const qty = Math.max(0, Math.floor(Number(raw.quantity) || 0));
  const remRaw = raw.remaining !== undefined ? Number(raw.remaining) : qty;
  const rem = Math.max(0, Math.min(qty, Math.floor(Number.isFinite(remRaw) ? remRaw : qty)));
  return {
    id: String(raw.id || makeId(`prize_${idx}`)),
    name: String(raw.name || `Phần thưởng ${idx + 1}`).trim(),
    quantity: qty,
    remaining: rem,
    color: String(raw.color || LUCKY_WHEEL_COLORS[idx % LUCKY_WHEEL_COLORS.length]),
  };
}

function sanitizeTopic(raw: Partial<LuckyWheelTopic>, idx: number): LuckyWheelTopic {
  const prizes = Array.isArray(raw.prizes)
    ? raw.prizes.map((p, pIdx) => sanitizePrize(p, pIdx))
    : [];
  return {
    id: String(raw.id || makeId(`topic_${idx}`)),
    title: String(raw.title || `Chủ đề ${idx + 1}`).trim(),
    description: String(raw.description || '').trim(),
    active: raw.active !== false,
    allowMultipleSpinsPerUser: raw.allowMultipleSpinsPerUser !== false,
    prizes,
    createdByName: String(raw.createdByName || 'Nhân viên'),
    updatedByName: String(raw.updatedByName || 'Nhân viên'),
    createdAt: raw.createdAt ? String(raw.createdAt) : null,
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : null,
  };
}

function sanitizeResult(raw: Partial<LuckyWheelResult>, idx: number): LuckyWheelResult {
  return {
    id: String(raw.id || makeId(`spin_${idx}`)),
    topicId: String(raw.topicId || ''),
    topicTitle: String(raw.topicTitle || ''),
    prizeId: String(raw.prizeId || ''),
    prizeName: String(raw.prizeName || ''),
    prizeColor: String(raw.prizeColor || LUCKY_WHEEL_COLORS[0]),
    spinnerName: String(raw.spinnerName || 'Thành viên'),
    spinnerEmail: String(raw.spinnerEmail || ''),
    spinnerDepartment: String(raw.spinnerDepartment || 'Cửa hàng'),
    spunAt: raw.spunAt ? String(raw.spunAt) : new Date().toISOString(),
  };
}

export function loadLuckyWheelState(): LuckyWheelLocalState {
  if (typeof window === 'undefined') {
    return { topics: createStarterTopics(), results: [] };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const initial: LuckyWheelLocalState = {
        topics: createStarterTopics(),
        results: [],
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(initial));
      return initial;
    }
    const parsed = JSON.parse(raw) as Partial<LuckyWheelLocalState>;
    const topics = Array.isArray(parsed.topics)
      ? parsed.topics.map((t, idx) => sanitizeTopic(t, idx))
      : [];
    const results = Array.isArray(parsed.results)
      ? parsed.results.map((r, idx) => sanitizeResult(r, idx))
      : [];
    return { topics, results };
  } catch {
    return { topics: createStarterTopics(), results: [] };
  }
}

export function persistLuckyWheelState(state: LuckyWheelLocalState): LuckyWheelLocalState {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore quota errors cleanly
    }
  }
  return state;
}

export function createLuckyWheelTopicLocal(params: {
  title: string;
  description: string;
  active: boolean;
  allowMultipleSpinsPerUser: boolean;
  prizes: LuckyWheelPrize[];
  actorName: string;
}): { state: LuckyWheelLocalState; created: LuckyWheelTopic } {
  const current = loadLuckyWheelState();
  const now = new Date().toISOString();
  const cleanPrizes = params.prizes
    .filter((p) => p.name.trim().length > 0 && p.quantity > 0)
    .map((p, idx) => sanitizePrize({ ...p, remaining: p.quantity }, idx));

  const created: LuckyWheelTopic = {
    id: makeId('topic'),
    title: params.title.trim(),
    description: params.description.trim(),
    active: params.active,
    allowMultipleSpinsPerUser: params.allowMultipleSpinsPerUser,
    prizes: cleanPrizes,
    createdByName: params.actorName || 'Nhân viên',
    updatedByName: params.actorName || 'Nhân viên',
    createdAt: now,
    updatedAt: now,
  };

  const nextState = persistLuckyWheelState({
    topics: [created, ...current.topics],
    results: current.results,
  });

  return { state: nextState, created };
}

export function updateLuckyWheelTopicLocal(params: {
  topicId: string;
  title: string;
  description: string;
  active: boolean;
  allowMultipleSpinsPerUser: boolean;
  prizes: LuckyWheelPrize[];
  actorName: string;
}): { state: LuckyWheelLocalState; updated: LuckyWheelTopic } {
  const current = loadLuckyWheelState();
  const now = new Date().toISOString();
  let updatedTopic: LuckyWheelTopic | null = null;

  const cleanPrizes = params.prizes
    .filter((p) => p.name.trim().length > 0 && p.quantity > 0)
    .map((p, idx) => sanitizePrize(p, idx));

  const nextTopics = current.topics.map((topic) => {
    if (topic.id !== params.topicId) return topic;
    updatedTopic = {
      ...topic,
      title: params.title.trim(),
      description: params.description.trim(),
      active: params.active,
      allowMultipleSpinsPerUser: params.allowMultipleSpinsPerUser,
      prizes: cleanPrizes,
      updatedByName: params.actorName || 'Nhân viên',
      updatedAt: now,
    };
    return updatedTopic;
  });

  if (!updatedTopic) {
    throw new Error('Không tìm thấy chủ đề vòng quay để cập nhật.');
  }

  const nextResults = current.results.map((r) =>
    r.topicId === params.topicId ? { ...r, topicTitle: updatedTopic!.title } : r
  );

  const nextState = persistLuckyWheelState({
    topics: nextTopics,
    results: nextResults,
  });

  return { state: nextState, updated: updatedTopic };
}

export function resetLuckyWheelTopicStockLocal(
  topicId: string,
  actorName: string
): LuckyWheelLocalState {
  const current = loadLuckyWheelState();
  const now = new Date().toISOString();
  const nextTopics = current.topics.map((topic) => {
    if (topic.id !== topicId) return topic;
    return {
      ...topic,
      updatedByName: actorName || 'Nhân viên',
      updatedAt: now,
      prizes: topic.prizes.map((p) => ({ ...p, remaining: p.quantity })),
    };
  });
  return persistLuckyWheelState({ topics: nextTopics, results: current.results });
}

export function deleteLuckyWheelTopicLocal(topicId: string): LuckyWheelLocalState {
  const current = loadLuckyWheelState();
  return persistLuckyWheelState({
    topics: current.topics.filter((t) => t.id !== topicId),
    results: current.results,
  });
}

function normalizeSpinnerKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function spinLuckyWheelLocal(params: {
  topicId: string;
  spinnerName: string;
  spinnerEmail: string;
  spinnerDepartment: string;
}): {
  state: LuckyWheelLocalState;
  topic: LuckyWheelTopic;
  result: LuckyWheelResult;
  prizeIndex: number;
} {
  const cleanName = params.spinnerName.trim();
  if (!cleanName) {
    throw new Error('Vui lòng nhập tên người quay trước khi quay.');
  }

  const current = loadLuckyWheelState();
  const topic = current.topics.find((t) => t.id === params.topicId);
  if (!topic) {
    throw new Error('Chủ đề vòng quay không tồn tại.');
  }
  if (!topic.active) {
    throw new Error('Chủ đề vòng quay này đang tạm đóng.');
  }

  if (!topic.allowMultipleSpinsPerUser) {
    const normalizedInput = normalizeSpinnerKey(cleanName);
    const alreadySpun = current.results.some(
      (r) => r.topicId === topic.id && normalizeSpinnerKey(r.spinnerName) === normalizedInput
    );
    if (alreadySpun) {
      throw new Error(`"${cleanName}" đã tham gia quay ở chủ đề này rồi.`);
    }
  }

  const available = topic.prizes
    .map((p, index) => ({ prize: p, index }))
    .filter((entry) => entry.prize.remaining > 0);

  if (available.length === 0) {
    throw new Error('Tất cả phần thưởng trong chủ đề này đã hết số lượng.');
  }

  const totalRemaining = available.reduce((sum, entry) => sum + entry.prize.remaining, 0);
  let pick = Math.floor(Math.random() * totalRemaining);
  let chosen = available[available.length - 1];
  for (const entry of available) {
    if (pick < entry.prize.remaining) {
      chosen = entry;
      break;
    }
    pick -= entry.prize.remaining;
  }

  const now = new Date().toISOString();
  const updatedTopic: LuckyWheelTopic = {
    ...topic,
    updatedAt: now,
    prizes: topic.prizes.map((p, idx) =>
      idx === chosen.index ? { ...p, remaining: Math.max(0, p.remaining - 1) } : p
    ),
  };

  const result: LuckyWheelResult = {
    id: makeId('spin'),
    topicId: topic.id,
    topicTitle: topic.title,
    prizeId: chosen.prize.id,
    prizeName: chosen.prize.name,
    prizeColor: chosen.prize.color,
    spinnerName: cleanName,
    spinnerEmail: params.spinnerEmail || '',
    spinnerDepartment: params.spinnerDepartment || 'Cửa hàng',
    spunAt: now,
  };

  const nextState = persistLuckyWheelState({
    topics: current.topics.map((t) => (t.id === topic.id ? updatedTopic : t)),
    results: [result, ...current.results],
  });

  return {
    state: nextState,
    topic: updatedTopic,
    result,
    prizeIndex: chosen.index,
  };
}

export function deleteLuckyWheelResultLocal(
  resultId: string,
  restoreStock: boolean
): { state: LuckyWheelLocalState; deleted: LuckyWheelResult | null } {
  const current = loadLuckyWheelState();
  const target = current.results.find((r) => r.id === resultId) || null;
  if (!target) {
    return { state: current, deleted: null };
  }

  let nextTopics = current.topics;
  if (restoreStock) {
    nextTopics = current.topics.map((topic) => {
      if (topic.id !== target.topicId) return topic;
      return {
        ...topic,
        updatedAt: new Date().toISOString(),
        prizes: topic.prizes.map((p) => {
          if (p.id !== target.prizeId) return p;
          return {
            ...p,
            remaining: Math.min(p.quantity, p.remaining + 1),
          };
        }),
      };
    });
  }

  const nextState = persistLuckyWheelState({
    topics: nextTopics,
    results: current.results.filter((r) => r.id !== resultId),
  });

  return { state: nextState, deleted: target };
}
