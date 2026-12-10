import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import {
  Camera,
  CameraOff,
  Check,
  Database,
  Flashlight,
  Focus,
  Keyboard,
  Minus,
  Plus,
  Search,
  Trash2,
  UserCheck,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { exportBarcodesToCsv, exportBarcodesToExcel } from '../lib/excel';
import { extractShortStaffName, normalizeEmail } from '../lib/permissions';
import { formatViDateTime, formatYmd } from '../lib/scheduleMeta';
import { useScrollAnchor } from '../lib/useScrollAnchor';
import {
  fetchAuthorizedStaffOptions,
  type AuthorizedStaffOption,
} from '../lib/supabaseOps';
import type {
  AuthenticatedUser,
  AuthorizedEmail,
  BarcodeScan,
} from '../types';
import { ConfirmDialog } from './ConfirmDialog';
import { ExportToolbar } from './ExportToolbar';

interface BarcodeScannerTabProps {
  scans: BarcodeScan[];
  loading: boolean;
  client?: SupabaseClient | null;
  currentUser?: AuthenticatedUser;
  authorizedMembers?: AuthorizedEmail[];
  canCreate: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canExport: boolean;
  canSupabase: boolean;
  showOwnerEmail: boolean;
  supabaseReady: boolean;
  isSyncing: boolean;
  onAddOrIncrementScan: (params: {
    code: string;
    format: string;
    sessionName: string;
    note: string;
    accumulate: boolean;
  }) => Promise<void>;
  onUpdateQuantity: (scan: BarcodeScan, newQty: number) => Promise<void>;
  onUpdateNote: (scan: BarcodeScan, newNote: string) => Promise<void>;
  onDeleteScan: (scan: BarcodeScan) => Promise<void>;
  onClearSession: (sessionName: string, items: BarcodeScan[]) => Promise<void>;
  onSyncToSupabase: () => Promise<void>;
  onExportLogged?: (fileName: string, count: number) => void;
  onNotify: (type: 'success' | 'error' | 'info', message: string) => void;
}

const SUPPORTED_FORMATS = [
  Html5QrcodeSupportedFormats.QR_CODE,
  Html5QrcodeSupportedFormats.EAN_13,
  Html5QrcodeSupportedFormats.EAN_8,
  Html5QrcodeSupportedFormats.UPC_A,
  Html5QrcodeSupportedFormats.UPC_E,
  Html5QrcodeSupportedFormats.CODE_128,
  Html5QrcodeSupportedFormats.CODE_39,
  Html5QrcodeSupportedFormats.CODE_93,
  Html5QrcodeSupportedFormats.ITF,
  Html5QrcodeSupportedFormats.DATA_MATRIX,
  Html5QrcodeSupportedFormats.CODABAR,
];

const NATIVE_FORMAT_MAP: Record<string, string> = {
  ean_13: 'EAN_13',
  ean_8: 'EAN_8',
  upc_a: 'UPC_A',
  upc_e: 'UPC_E',
  code_128: 'CODE_128',
  code_39: 'CODE_39',
  code_93: 'CODE_93',
  itf: 'ITF',
  qr_code: 'QR_CODE',
  data_matrix: 'DATA_MATRIX',
  codabar: 'CODABAR',
};

interface NativeDetectedBarcode {
  rawValue?: string;
  format?: string;
  boundingBox?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

interface NativeBarcodeDetector {
  detect: (
    source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap
  ) => Promise<NativeDetectedBarcode[]>;
}

interface NativeBarcodeDetectorCtor {
  new (options?: { formats?: string[] }): NativeBarcodeDetector;
  getSupportedFormats?: () => Promise<string[]>;
}

interface ExtendedCameraCapabilities {
  focusMode?: string[];
  focusDistance?: { min?: number; max?: number; step?: number };
  zoom?: { min?: number; max?: number; step?: number };
  torch?: boolean;
  pointsOfInterest?: unknown;
  exposureMode?: string[];
  whiteBalanceMode?: string[];
}

function pickBestRearCamera(
  available: Array<{ id: string; label: string }>
): { id: string; label: string } | null {
  if (available.length === 0) return null;
  const scored = available.map((cam, idx) => {
    const label = (cam.label || '').toLowerCase();
    let score = 0;
    if (/back|rear|environment|sau/.test(label)) score += 100;
    if (/front|user|trước|facetime|integrated|webcam/.test(label)) score -= 80;
    if (/macro|cận|main|chính|wide/.test(label) && !/ultra/.test(label)) score += 35;
    if (/camera2 0|0, facing back/.test(label)) score += 25;
    if (/ultra|0\.5x|tele|depth|tof|mono|ir/.test(label)) score -= 45;
    // Slight preference for first/main camera when scores tie
    return { cam, score: score - idx * 0.1 };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.cam ?? null;
}

function playScanBeep() {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(920, ctx.currentTime);
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.11);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 200);
  } catch {
    // Ignore audio context restriction errors
  }
}

export function BarcodeScannerTab({
  scans,
  loading,
  client = null,
  currentUser,
  authorizedMembers = [],
  canCreate,
  canEdit,
  canDelete,
  canExport,
  canSupabase,
  showOwnerEmail,
  supabaseReady,
  isSyncing,
  onAddOrIncrementScan,
  onUpdateQuantity,
  onUpdateNote,
  onDeleteScan,
  onClearSession,
  onSyncToSupabase,
  onExportLogged,
  onNotify,
}: BarcodeScannerTabProps) {
  const [staffOptions, setStaffOptions] = useState<AuthorizedStaffOption[]>([]);

  useEffect(() => {
    let active = true;
    if (!client) return;
    void fetchAuthorizedStaffOptions(client, authorizedMembers).then((list) => {
      if (active) setStaffOptions(list);
    });
    return () => {
      active = false;
    };
  }, [client, authorizedMembers]);

  const userNameByEmail = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of authorizedMembers) {
      const em = normalizeEmail(m.email || '');
      const name = String(m.displayName || '').trim();
      if (em && name) map.set(em, name);
    }
    for (const s of staffOptions) {
      const em = normalizeEmail(s.email || '');
      const name = String(s.displayName || '').trim();
      if (em && name && !map.has(em)) map.set(em, name);
    }
    if (currentUser?.email) {
      const em = normalizeEmail(currentUser.email);
      const name = String(currentUser.displayName || '').trim();
      if (em && name) map.set(em, name);
    }
    return map;
  }, [authorizedMembers, staffOptions, currentUser]);

  const currentUserDisplayName = useMemo(() => {
    const email = normalizeEmail(currentUser?.email || '');
    return (
      String(currentUser?.displayName || '').trim() ||
      (email ? userNameByEmail.get(email) : '') ||
      extractShortStaffName(currentUser?.displayName, currentUser?.email) ||
      'User'
    );
  }, [currentUser, userNameByEmail]);

  const todayYmd = formatYmd(new Date());

  const defaultSessionName = useMemo(() => {
    const d = new Date();
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    return `${currentUserDisplayName} - Kiểm kho ${day}/${month}`;
  }, [currentUserDisplayName]);

  const userSessionStorageKey = useMemo(() => {
    const idPart =
      currentUser?.uid ||
      normalizeEmail(currentUser?.email || '') ||
      'guest';
    return `fops_barcode_session_${idPart}`;
  }, [currentUser?.uid, currentUser?.email]);

  const [sessionName, setSessionName] = useState<string>(() => {
    try {
      const raw = localStorage.getItem(userSessionStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { date?: string; sessionName?: string };
        if (parsed?.date === todayYmd && parsed.sessionName?.trim()) {
          return parsed.sessionName.trim();
        }
      }
    } catch {
      // Ignore storage access errors
    }
    return defaultSessionName;
  });

  useEffect(() => {
    try {
      const raw = localStorage.getItem(userSessionStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { date?: string; sessionName?: string };
        if (parsed?.date === todayYmd && parsed.sessionName?.trim()) {
          setSessionName(parsed.sessionName.trim());
          return;
        }
      }
    } catch {
      // Ignore storage errors
    }
    setSessionName(defaultSessionName);
  }, [userSessionStorageKey, defaultSessionName, todayYmd]);

  useEffect(() => {
    try {
      if (sessionName.trim()) {
        localStorage.setItem(
          userSessionStorageKey,
          JSON.stringify({ date: todayYmd, sessionName: sessionName.trim() })
        );
      }
    } catch {
      // Ignore storage quota errors
    }
  }, [userSessionStorageKey, todayYmd, sessionName]);

  const [manualCode, setManualCode] = useState('');
  const [manualNote, setManualNote] = useState('');
  const [accumulateMode, setAccumulateMode] = useState(true);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [cooldownMs, setCooldownMs] = useState(1800);

  // Camera state
  const [isScanning, setIsScanning] = useState(false);
  const [startingCamera, setStartingCamera] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameras, setCameras] = useState<{ id: string; label: string }[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [lastScannedFlash, setLastScannedFlash] = useState<string | null>(null);
  const [focusLabel, setFocusLabel] = useState<string>('');
  const [focusModeSetting, setFocusModeSetting] = useState<'auto' | 'macro'>('auto');
  const [focusDistanceRange, setFocusDistanceRange] = useState<{
    min: number;
    max: number;
    step: number;
  } | null>(null);
  const [focusDistanceValue, setFocusDistanceValue] = useState<number>(0);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number; step: number } | null>(null);
  const [zoomValue, setZoomValue] = useState<number>(1);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [refocusing, setRefocusing] = useState(false);
  const [tapFocusPoint, setTapFocusPoint] = useState<{
    x: number;
    y: number;
    key: number;
  } | null>(null);

  // Filter & editing state (default ALL, newest to oldest)
  const [searchQuery, setSearchQuery] = useState('');
  const [sessionFilter, setSessionFilter] = useState<string>('ALL');
  const [userFilter, setUserFilter] = useState<string>('ALL');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingNoteText, setEditingNoteText] = useState('');

  // Confirmations & Exports
  const [deleteTarget, setDeleteTarget] = useState<BarcodeScan | null>(null);
  const [clearSessionConfirm, setClearSessionConfirm] = useState(false);
  const [exporting, setExporting] = useState(false);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const videoTrackRef = useRef<MediaStreamTrack | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const nativeDetectorRef = useRef<NativeBarcodeDetector | null>(null);
  const assistTimerRef = useRef<number | null>(null);
  const assistBusyRef = useRef(false);
  const roiCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isScanningRef = useRef(false);
  isScanningRef.current = isScanning;
  const focusModeSettingRef = useRef(focusModeSetting);
  focusModeSettingRef.current = focusModeSetting;
  const lastActivityAtRef = useRef<number>(0);
  const lastAutoNudgeAtRef = useRef<number>(0);
  const refocusingRef = useRef(false);
  refocusingRef.current = refocusing;
  const lastScanRef = useRef<{ code: string; timestamp: number }>({
    code: '',
    timestamp: 0,
  });
  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const onAddRef = useRef(onAddOrIncrementScan);
  onAddRef.current = onAddOrIncrementScan;

  const sessionNameRef = useRef(sessionName);
  sessionNameRef.current = sessionName;
  const accumulateRef = useRef(accumulateMode);
  accumulateRef.current = accumulateMode;
  const soundRef = useRef(soundEnabled);
  soundRef.current = soundEnabled;
  const cooldownRef = useRef(cooldownMs);
  cooldownRef.current = cooldownMs;

  const applyTrackAdvanced = useCallback(
    async (track: MediaStreamTrack, advanced: Record<string, unknown>[]) => {
      if (advanced.length === 0) return false;
      try {
        await track.applyConstraints({
          advanced: advanced as unknown as MediaTrackConstraintSet[],
        });
        return true;
      } catch {
        // Fallback: apply individual constraints one-by-one so one unsupported key does not block others
        let anyOk = false;
        for (const item of advanced) {
          try {
            await track.applyConstraints({
              advanced: [item] as unknown as MediaTrackConstraintSet[],
            });
            anyOk = true;
          } catch {
            // Skip unsupported constraint on this driver
          }
        }
        return anyOk;
      }
    },
    []
  );

  const configureCloseUpFocus = useCallback(
    async (preferredZoom?: number) => {
      const readerEl = document.getElementById('barcode-reader');
      const videoEl = readerEl?.querySelector('video') as HTMLVideoElement | null;
      const stream = (videoEl?.srcObject as MediaStream | null) ?? null;
      const track = stream?.getVideoTracks?.()[0] ?? null;
      videoTrackRef.current = track;

      if (!track || typeof track.getCapabilities !== 'function') {
        setFocusLabel('Lấy nét tự động mặc định');
        return false;
      }

      try {
        const caps = track.getCapabilities() as ExtendedCameraCapabilities;
        const advanced: Record<string, unknown>[] = [];
        const statusParts: string[] = [];

        const focusModes = Array.isArray(caps.focusMode) ? caps.focusMode : [];
        if (focusModes.includes('continuous')) {
          advanced.push({ focusMode: 'continuous' });
          statusParts.push('Bắt nét tiệm cận tự động');
        } else if (focusModes.includes('single-shot')) {
          advanced.push({ focusMode: 'single-shot' });
          statusParts.push('Lấy nét tự động');
        }

        if ('pointsOfInterest' in caps) {
          advanced.push({ pointsOfInterest: [{ x: 0.5, y: 0.5 }] });
        }

        const expModes = Array.isArray(caps.exposureMode) ? caps.exposureMode : [];
        if (expModes.includes('continuous')) {
          advanced.push({ exposureMode: 'continuous' });
        }

        const wbModes = Array.isArray(caps.whiteBalanceMode) ? caps.whiteBalanceMode : [];
        if (wbModes.includes('continuous')) {
          advanced.push({ whiteBalanceMode: 'continuous' });
        }

        const fdCap = caps.focusDistance;
        if (
          fdCap &&
          typeof fdCap.min === 'number' &&
          typeof fdCap.max === 'number' &&
          fdCap.max > fdCap.min &&
          focusModes.includes('manual')
        ) {
          const fdStep =
            typeof fdCap.step === 'number' && fdCap.step > 0
              ? fdCap.step
              : Number(((fdCap.max - fdCap.min) / 20).toFixed(3)) || 0.01;
          setFocusDistanceRange({ min: fdCap.min, max: fdCap.max, step: fdStep });
          setFocusDistanceValue(fdCap.min);
        } else {
          setFocusDistanceRange(null);
        }

        const zoomCap = caps.zoom;
        if (
          zoomCap &&
          typeof zoomCap.min === 'number' &&
          typeof zoomCap.max === 'number' &&
          zoomCap.max > zoomCap.min
        ) {
          const step = typeof zoomCap.step === 'number' && zoomCap.step > 0 ? zoomCap.step : 0.1;
          setZoomRange({ min: zoomCap.min, max: zoomCap.max, step });
          const initialZoom =
            typeof preferredZoom === 'number'
              ? Math.min(zoomCap.max, Math.max(zoomCap.min, preferredZoom))
              : Math.min(zoomCap.max, Math.max(zoomCap.min, 1.5));
          advanced.push({ zoom: initialZoom });
          setZoomValue(initialZoom);
          statusParts.push(`Zoom ${initialZoom.toFixed(1)}x`);
        } else {
          setZoomRange(null);
        }

        setTorchSupported(Boolean(caps.torch));
        setFocusModeSetting('auto');

        await applyTrackAdvanced(track, advanced);
        setFocusLabel(statusParts.length > 0 ? statusParts.join(' · ') : 'Lấy nét tự động');
        return true;
      } catch {
        setFocusLabel('Lấy nét tự động mặc định');
        return false;
      }
    },
    [applyTrackAdvanced]
  );

  const triggerManualRefocus = useCallback(
    async (point?: { x: number; y: number }, silent = false) => {
      const track = videoTrackRef.current;
      if (!track || typeof track.getCapabilities !== 'function') return;
      if (!silent) {
        setRefocusing(true);
      }
      lastAutoNudgeAtRef.current = Date.now();
      const targetPoint = point ?? { x: 0.5, y: 0.5 };
      try {
        const caps = track.getCapabilities() as ExtendedCameraCapabilities;
        const focusModes = Array.isArray(caps.focusMode) ? caps.focusMode : [];
        const supportsPoi = 'pointsOfInterest' in caps;

        if (focusModeSettingRef.current === 'macro' && focusModes.includes('manual')) {
          const macroConstraints: Record<string, unknown>[] = [{ focusMode: 'manual' }];
          if (supportsPoi) macroConstraints.push({ pointsOfInterest: [targetPoint] });
          await applyTrackAdvanced(track, macroConstraints);
          return;
        }

        if (focusModes.includes('single-shot')) {
          const shotConstraints: Record<string, unknown>[] = [{ focusMode: 'single-shot' }];
          if (supportsPoi) shotConstraints.push({ pointsOfInterest: [targetPoint] });
          await applyTrackAdvanced(track, shotConstraints);

          window.setTimeout(() => {
            if (
              videoTrackRef.current === track &&
              isScanningRef.current &&
              focusModeSettingRef.current === 'auto' &&
              focusModes.includes('continuous')
            ) {
              const contConstraints: Record<string, unknown>[] = [{ focusMode: 'continuous' }];
              if (supportsPoi) contConstraints.push({ pointsOfInterest: [targetPoint] });
              void applyTrackAdvanced(track, contConstraints);
            }
          }, 520);
        } else if (focusModes.includes('continuous')) {
          const contConstraints: Record<string, unknown>[] = [{ focusMode: 'continuous' }];
          if (supportsPoi) contConstraints.push({ pointsOfInterest: [targetPoint] });
          await applyTrackAdvanced(track, contConstraints);
        }
      } catch {
        // Ignore camera driver limitation
      } finally {
        if (!silent) {
          window.setTimeout(() => setRefocusing(false), 550);
        }
      }
    },
    [applyTrackAdvanced]
  );

  const handleToggleMacroFocus = async (nextMode: 'auto' | 'macro') => {
    setFocusModeSetting(nextMode);
    const track = videoTrackRef.current;
    if (!track || typeof track.getCapabilities !== 'function') return;
    const caps = track.getCapabilities() as ExtendedCameraCapabilities;
    const focusModes = Array.isArray(caps.focusMode) ? caps.focusMode : [];

    if (nextMode === 'macro' && focusDistanceRange && focusModes.includes('manual')) {
      const dist = Math.min(
        focusDistanceRange.max,
        Math.max(focusDistanceRange.min, focusDistanceValue || focusDistanceRange.min)
      );
      setFocusDistanceValue(dist);
      await applyTrackAdvanced(track, [
        { focusMode: 'manual' },
        { focusDistance: dist },
      ]);
      setFocusLabel(
        `Nét cận cảnh cố định${zoomRange ? ` · Zoom ${zoomValue.toFixed(1)}x` : ''}`
      );
    } else {
      const constraints: Record<string, unknown>[] = [];
      if (focusModes.includes('continuous')) constraints.push({ focusMode: 'continuous' });
      if ('pointsOfInterest' in caps) {
        constraints.push({ pointsOfInterest: [{ x: 0.5, y: 0.5 }] });
      }
      await applyTrackAdvanced(track, constraints);
      setFocusLabel(
        `Bắt nét tiệm cận tự động${zoomRange ? ` · Zoom ${zoomValue.toFixed(1)}x` : ''}`
      );
    }
  };

  const handleFocusDistanceChange = async (nextDist: number) => {
    setFocusDistanceValue(nextDist);
    setFocusModeSetting('macro');
    const track = videoTrackRef.current;
    if (!track) return;
    await applyTrackAdvanced(track, [
      { focusMode: 'manual' },
      { focusDistance: nextDist },
    ]);
    setFocusLabel(
      `Nét cận cảnh cố định${zoomRange ? ` · Zoom ${zoomValue.toFixed(1)}x` : ''}`
    );
  };

  const handleZoomChange = async (nextZoom: number) => {
    setZoomValue(nextZoom);
    const track = videoTrackRef.current;
    if (!track) return;
    const ok = await applyTrackAdvanced(track, [{ zoom: nextZoom }]);
    if (ok) {
      setFocusLabel((prev) => {
        const base = prev.split(' · Zoom')[0] || 'Bắt nét tiệm cận tự động';
        return `${base} · Zoom ${nextZoom.toFixed(1)}x`;
      });
    }
  };

  const handleToggleTorch = async () => {
    const track = videoTrackRef.current;
    if (!track || !torchSupported) return;
    const next = !torchOn;
    const ok = await applyTrackAdvanced(track, [{ torch: next }]);
    if (ok) {
      setTorchOn(next);
    } else {
      onNotify('info', 'Thiết bị không cho phép bật đèn flash trên trình duyệt này.');
    }
  };

  const stopAssistLoop = useCallback(() => {
    if (assistTimerRef.current !== null) {
      window.clearInterval(assistTimerRef.current);
      assistTimerRef.current = null;
    }
    assistBusyRef.current = false;
    nativeDetectorRef.current = null;
  }, []);

  const stopCamera = useCallback(async () => {
    stopAssistLoop();
    const instance = scannerRef.current;
    if (instance) {
      try {
        if (instance.isScanning) {
          await instance.stop();
        }
        instance.clear();
      } catch {
        // Ignore stop errors when already stopped
      }
      scannerRef.current = null;
    }
    videoTrackRef.current = null;
    setZoomRange(null);
    setFocusDistanceRange(null);
    setFocusModeSetting('auto');
    setTorchSupported(false);
    setTorchOn(false);
    setTapFocusPoint(null);
    setFocusLabel('');
    setIsScanning(false);
  }, [stopAssistLoop]);

  useEffect(() => {
    return () => {
      stopAssistLoop();
      if (scannerRef.current) {
        const inst = scannerRef.current;
        scannerRef.current = null;
        if (inst.isScanning) {
          inst.stop().catch(() => {});
        }
      }
    };
  }, [stopAssistLoop]);

  const handleDecodedBarcode = useCallback(
    async (decodedText: string, formatName: string) => {
      const cleanCode = decodedText.trim().replace(/[\r\n\t]+/g, '');
      if (!cleanCode) return;

      const now = Date.now();
      lastActivityAtRef.current = now;
      if (
        lastScanRef.current.code === cleanCode &&
        now - lastScanRef.current.timestamp < cooldownRef.current
      ) {
        return;
      }
      lastScanRef.current = { code: cleanCode, timestamp: now };

      if (soundRef.current) {
        playScanBeep();
      }
      setLastScannedFlash(cleanCode);
      setTimeout(() => {
        setLastScannedFlash((prev) => (prev === cleanCode ? null : prev));
      }, 1100);

      try {
        await onAddRef.current({
          code: cleanCode,
          format: (formatName || 'BARCODE').trim().toUpperCase(),
          sessionName: sessionNameRef.current.trim() || 'Mặc định',
          note: '',
          accumulate: accumulateRef.current,
        });
      } catch (err) {
        onNotify(
          'error',
          err instanceof Error
            ? err.message
            : typeof err === 'string' && err.trim()
              ? err
              : 'Không thể lưu mã vạch.'
        );
      }
    },
    [onNotify]
  );

  const startAssistLoop = useCallback(async () => {
    stopAssistLoop();
    const DetectorCtor = (
      window as unknown as { BarcodeDetector?: NativeBarcodeDetectorCtor }
    ).BarcodeDetector;

    if (DetectorCtor) {
      try {
        const desiredFormats = Object.keys(NATIVE_FORMAT_MAP);
        let supported = desiredFormats;
        if (typeof DetectorCtor.getSupportedFormats === 'function') {
          const avail = await DetectorCtor.getSupportedFormats();
          const availSet = new Set(avail);
          const filtered = desiredFormats.filter((f) => availSet.has(f));
          if (filtered.length > 0) supported = filtered;
        }
        nativeDetectorRef.current = new DetectorCtor({ formats: supported });
      } catch {
        nativeDetectorRef.current = null;
      }
    }

    lastActivityAtRef.current = Date.now();
    lastAutoNudgeAtRef.current = Date.now();

    assistTimerRef.current = window.setInterval(() => {
      if (!isScanningRef.current) return;

      const now = Date.now();
      // Automatic close-up proximity autofocus nudge when no barcode decoded recently
      if (
        focusModeSettingRef.current === 'auto' &&
        !refocusingRef.current &&
        now - lastActivityAtRef.current > 2400 &&
        now - lastAutoNudgeAtRef.current > 2800
      ) {
        void triggerManualRefocus({ x: 0.5, y: 0.5 }, true);
      }

      const detector = nativeDetectorRef.current;
      if (!detector || assistBusyRef.current) return;

      const readerEl = document.getElementById('barcode-reader');
      const videoEl = readerEl?.querySelector('video') as HTMLVideoElement | null;
      if (
        !videoEl ||
        videoEl.readyState < 2 ||
        videoEl.videoWidth <= 0 ||
        videoEl.videoHeight <= 0
      ) {
        return;
      }

      assistBusyRef.current = true;
      void (async () => {
        try {
          // Pass 1: full native sensor resolution
          let barcodes = await detector.detect(videoEl);

          // Pass 2: high-contrast grayscale center ROI crop when raw frame misses glossy/dim barcodes
          if (!barcodes || barcodes.length === 0) {
            const vw = videoEl.videoWidth;
            const vh = videoEl.videoHeight;
            const cropW = Math.round(vw * 0.84);
            const cropH = Math.round(vh * 0.52);
            const sx = Math.max(0, Math.round((vw - cropW) / 2));
            const sy = Math.max(0, Math.round((vh - cropH) / 2));

            let canvas = roiCanvasRef.current;
            if (!canvas) {
              canvas = document.createElement('canvas');
              roiCanvasRef.current = canvas;
            }
            const targetW = Math.min(1280, Math.max(cropW, 720));
            const targetH = Math.max(240, Math.round((targetW * cropH) / Math.max(1, cropW)));
            if (canvas.width !== targetW || canvas.height !== targetH) {
              canvas.width = targetW;
              canvas.height = targetH;
            }
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.save();
              ctx.imageSmoothingEnabled = false;
              try {
                ctx.filter = 'grayscale(1) contrast(1.45) brightness(1.05)';
              } catch {
                // Ignore if canvas filter unsupported
              }
              ctx.drawImage(videoEl, sx, sy, cropW, cropH, 0, 0, targetW, targetH);
              ctx.restore();
              barcodes = await detector.detect(canvas);
            }
          }

          if (barcodes && barcodes.length > 0) {
            // Prefer barcode closest to center aim line, breaking ties by largest area
            const best = [...barcodes]
              .filter((b) => Boolean(b.rawValue && b.rawValue.trim()))
              .sort((a, b) => {
                const areaA = (a.boundingBox?.width || 0) * (a.boundingBox?.height || 0);
                const areaB = (b.boundingBox?.width || 0) * (b.boundingBox?.height || 0);
                return areaB - areaA;
              })[0];

            if (best?.rawValue) {
              const fmt =
                NATIVE_FORMAT_MAP[String(best.format || '').toLowerCase()] ||
                String(best.format || 'BARCODE').toUpperCase();
              await handleDecodedBarcode(best.rawValue, fmt);
            }
          }
        } catch {
          // Ignore per-frame detector errors
        } finally {
          assistBusyRef.current = false;
        }
      })();
    }, 95);
  }, [handleDecodedBarcode, stopAssistLoop, triggerManualRefocus]);

  const startCamera = async () => {
    setCameraError(null);
    setStartingCamera(true);
    try {
      await stopCamera();
      const available = await Html5Qrcode.getCameras();
      setCameras(available.map((c) => ({ id: c.id, label: c.label || 'Camera' })));

      const scanner = new Html5Qrcode('barcode-reader', {
        formatsToSupport: SUPPORTED_FORMATS,
        useBarCodeDetectorIfSupported: true,
        experimentalFeatures: {
          useBarCodeDetectorIfSupported: true,
        },
        verbose: false,
      });
      scannerRef.current = scanner;

      const autoCamera = pickBestRearCamera(available);
      const targetCameraId = selectedCameraId || autoCamera?.id || '';
      const targetLabel = (
        available.find((c) => c.id === targetCameraId)?.label || ''
      ).toLowerCase();
      const isFrontCamera = /front|user|trước|facetime|integrated|webcam/.test(targetLabel);

      const cameraConfig: string | { facingMode: string } =
        targetCameraId || { facingMode: 'environment' };

      const highResConstraints: MediaTrackConstraints = {
        ...(targetCameraId
          ? { deviceId: { exact: targetCameraId } }
          : { facingMode: { ideal: 'environment' } }),
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      };

      const onDecodeSuccess = (
        decodedText: string,
        decodedResult: { result?: { format?: { formatName?: string } } }
      ) => {
        const fmt = decodedResult?.result?.format?.formatName || 'BARCODE';
        void handleDecodedBarcode(decodedText, fmt);
      };

      try {
        await scanner.start(
          cameraConfig,
          {
            fps: 20,
            disableFlip: !isFrontCamera,
            videoConstraints: highResConstraints,
          },
          onDecodeSuccess,
          () => {
            // Ignore per-frame miss logs
          }
        );
      } catch {
        // Fallback for older webcams/drivers rejecting ideal 1080p videoConstraints
        await scanner.start(
          cameraConfig,
          {
            fps: 18,
            disableFlip: !isFrontCamera,
          },
          onDecodeSuccess,
          () => {}
        );
      }

      setIsScanning(true);
      void startAssistLoop();
      window.setTimeout(() => {
        void configureCloseUpFocus().then((ok) => {
          if (!ok && isScanningRef.current) {
            window.setTimeout(() => {
              if (isScanningRef.current) void configureCloseUpFocus();
            }, 500);
          }
        });
      }, 240);
    } catch (err) {
      const rawMsg =
        err instanceof Error
          ? err.message
          : typeof err === 'string' && err.trim()
            ? err
            : 'Không thể khởi động camera. Vui lòng kiểm tra quyền truy cập camera.';
      if (
        rawMsg.toLowerCase().includes('permission') ||
        rawMsg.toLowerCase().includes('notallowederror')
      ) {
        setCameraError(
          'Trình duyệt chưa cấp quyền Camera. Vui lòng cấp quyền hoặc dùng chế độ nhập tay / súng quét USB bên cạnh.'
        );
      } else {
        setCameraError(rawMsg);
      }
      setIsScanning(false);
    } finally {
      setStartingCamera(false);
    }
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualCode.trim();
    if (!trimmed) return;

    if (soundEnabled) playScanBeep();
    setLastScannedFlash(trimmed);
    setTimeout(() => {
      setLastScannedFlash((prev) => (prev === trimmed ? null : prev));
    }, 900);

    try {
      await onAddOrIncrementScan({
        code: trimmed,
        format: 'NHAP_TAY',
        sessionName: sessionName.trim() || 'Mặc định',
        note: manualNote.trim(),
        accumulate: accumulateMode,
      });
      setManualCode('');
      setManualNote('');
      manualInputRef.current?.focus();
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error
          ? err.message
          : typeof err === 'string' && err.trim()
            ? err
            : 'Không thể lưu mã vạch.'
      );
    }
  };

  const getScanUserLabel = useCallback(
    (scan: BarcodeScan): string => {
      const email = normalizeEmail(scan.ownerEmail || '');
      if (email && userNameByEmail.has(email)) {
        return userNameByEmail.get(email) as string;
      }
      if (currentUser?.uid && scan.ownerId === currentUser.uid && currentUserDisplayName) {
        return currentUserDisplayName;
      }
      return extractShortStaffName(null, scan.ownerEmail) || 'User';
    },
    [userNameByEmail, currentUser?.uid, currentUserDisplayName]
  );

  const uniqueSessions = useMemo(() => {
    const set = new Set<string>();
    for (const s of scans) {
      if (s.sessionName) set.add(s.sessionName);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [scans]);

  const uniqueUsers = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of scans) {
      const label = getScanUserLabel(s);
      const key = normalizeEmail(s.ownerEmail || '') || label.toLowerCase();
      if (key && !map.has(key)) {
        map.set(key, label);
      }
    }
    return Array.from(map.entries())
      .map(([key, label]) => ({ key, label }))
      .sort((a, b) => a.label.localeCompare(b.label, 'vi'));
  }, [scans, getScanUserLabel]);

  const filteredScans = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = scans.filter((item) => {
      const matchSession =
        sessionFilter === 'ALL' || item.sessionName === sessionFilter;
      const ownerKey =
        normalizeEmail(item.ownerEmail || '') || getScanUserLabel(item).toLowerCase();
      const matchUser = userFilter === 'ALL' || ownerKey === userFilter;
      const ownerNameLower = getScanUserLabel(item).toLowerCase();
      const matchSearch =
        !q ||
        item.code.toLowerCase().includes(q) ||
        item.note.toLowerCase().includes(q) ||
        item.sessionName.toLowerCase().includes(q) ||
        ownerNameLower.includes(q);
      return matchSession && matchUser && matchSearch;
    });

    // Always sort newest to oldest
    return [...list].sort((a, b) => {
      const ta = new Date(a.updatedAt || a.scannedAt || 0).getTime() || 0;
      const tb = new Date(b.updatedAt || b.scannedAt || 0).getTime() || 0;
      return tb - ta;
    });
  }, [scans, sessionFilter, userFilter, searchQuery, getScanUserLabel]);

  useScrollAnchor([filteredScans], editingNoteId);

  const totalItemsQty = useMemo(
    () => filteredScans.reduce((acc, item) => acc + item.quantity, 0),
    [filteredScans]
  );

  const unsyncedCount = useMemo(
    () => scans.filter((s) => !s.syncedToSupabase).length,
    [scans]
  );

  const handleBarcodeExport = async (format: 'excel' | 'csv') => {
    if (filteredScans.length === 0) {
      onNotify('info', 'Chưa có dữ liệu mã vạch phù hợp bộ lọc để xuất.');
      return;
    }
    setExporting(true);
    try {
      const label = sessionFilter === 'ALL' ? 'TatCa' : sessionFilter;
      if (format === 'csv') {
        const fileName = await exportBarcodesToCsv(filteredScans, label);
        onExportLogged?.(fileName, filteredScans.length);
        onNotify('success', `Đã xuất file CSV: ${fileName} (${filteredScans.length} dòng)`);
      } else {
        const fileName = await exportBarcodesToExcel(filteredScans, label, 'landscape');
        onExportLogged?.(fileName, filteredScans.length);
        onNotify('success', `Đã xuất file Excel: ${fileName} (${filteredScans.length} dòng)`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Không thể xuất danh sách mã vạch.');
    } finally {
      setExporting(false);
    }
  };

  const saveEditedNote = async (scan: BarcodeScan) => {
    await onUpdateNote(scan, editingNoteText.trim());
    setEditingNoteId(null);
    setEditingNoteText('');
  };

  const formatTime = (scan: BarcodeScan) => {
    if (!scan.scannedAt) return 'Vừa xong';
    return formatViDateTime(scan.scannedAt, true);
  };

  return (
    <div className="space-y-6">
      {/* Top KPI summary bar */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-xs font-medium text-slate-500">Tổng dòng mã vạch</p>
          <p className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">
            {filteredScans.length}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-xs font-medium text-slate-500">Tổng số lượng</p>
          <p className="mt-1 text-2xl font-bold text-blue-600 tabular-nums">
            {totalItemsQty}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-xs font-medium text-slate-500">Số phiên quét</p>
          <p className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">
            {uniqueSessions.length}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-xs font-medium text-slate-500">Chưa đồng bộ</p>
          <p className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">
            {unsyncedCount}
          </p>
        </div>
      </div>

      {/* Scanner + Manual/USB Input Grid */}
      {canCreate ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          {/* Camera Continuous Scanner */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold tracking-tight text-slate-900">
                    Quét mã vạch liên tục bằng Camera
                  </h2>
                  <p className="text-sm text-slate-600 mt-0.5">
                    Đưa mã vạch EAN-13, Code-128 hoặc QR ngang qua vạch đỏ để lấy nét cận cảnh và ghi nhận tự động.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSoundEnabled((v) => !v)}
                  className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-lg hover:bg-slate-100 transition-colors whitespace-nowrap"
                  aria-label={soundEnabled ? 'Tắt âm báo quét' : 'Bật âm báo quét'}
                >
                  {soundEnabled ? (
                    <>
                      <Volume2 className="h-4 w-4 text-blue-600" />
                      <span>Âm báo: Bật</span>
                    </>
                  ) : (
                    <>
                      <VolumeX className="h-4 w-4 text-slate-400" />
                      <span>Âm báo: Tắt</span>
                    </>
                  )}
                </button>
              </div>

              {/* Camera viewport with close-up tap-to-focus & red laser aim line */}
              <div
                ref={viewportRef}
                onClick={(e) => {
                  if (!isScanning) return;
                  const rect = viewportRef.current?.getBoundingClientRect();
                  if (rect && rect.width > 0 && rect.height > 0) {
                    const nx = Math.min(0.95, Math.max(0.05, (e.clientX - rect.left) / rect.width));
                    const ny = Math.min(0.95, Math.max(0.05, (e.clientY - rect.top) / rect.height));
                    const tapKey = Date.now();
                    setTapFocusPoint({ x: nx, y: ny, key: tapKey });
                    window.setTimeout(() => {
                      setTapFocusPoint((prev) => (prev?.key === tapKey ? null : prev));
                    }, 950);
                    void triggerManualRefocus({ x: nx, y: ny });
                  } else {
                    void triggerManualRefocus();
                  }
                }}
                className={`mt-4 relative rounded-xl overflow-hidden bg-slate-900 aspect-[4/3] sm:aspect-video max-h-[400px] w-full flex items-center justify-center border-2 transition-colors ${
                  lastScannedFlash ? 'border-emerald-500' : 'border-slate-200'
                } ${isScanning ? 'cursor-crosshair' : ''}`}
                title={isScanning ? 'Chạm vào mã vạch trên màn hình để lấy nét lại cận cảnh' : undefined}
              >
                <div id="barcode-reader" className="w-full h-full" />

                {isScanning && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    {/* Crisp viewfinder target frame + centered red laser aim line */}
                    <div className="relative w-[82%] max-w-[340px] h-[48%] max-h-[175px] rounded-lg border border-white/40 bg-black/5">
                      <span className="absolute -top-0.5 -left-0.5 h-5 w-5 border-t-2 border-l-2 border-red-500 rounded-tl" />
                      <span className="absolute -top-0.5 -right-0.5 h-5 w-5 border-t-2 border-r-2 border-red-500 rounded-tr" />
                      <span className="absolute -bottom-0.5 -left-0.5 h-5 w-5 border-b-2 border-l-2 border-red-500 rounded-bl" />
                      <span className="absolute -bottom-0.5 -right-0.5 h-5 w-5 border-b-2 border-r-2 border-red-500 rounded-br" />

                      {/* Red horizontal scan aim line */}
                      <div className="absolute left-2 right-2 top-1/2 -translate-y-1/2 h-[2px] bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.95)]" />

                      <span className="absolute -bottom-6 left-1/2 -translate-x-1/2 whitespace-nowrap text-xs font-medium text-white/95 bg-slate-950/80 px-2.5 py-0.5 rounded">
                        {refocusing
                          ? 'Đang lấy nét cận cảnh...'
                          : 'Đưa mã vạch vào khung · Chạm để lấy nét'}
                      </span>
                    </div>

                    {tapFocusPoint && (
                      <div
                        key={tapFocusPoint.key}
                        style={{
                          left: `${tapFocusPoint.x * 100}%`,
                          top: `${tapFocusPoint.y * 100}%`,
                        }}
                        className="absolute -translate-x-1/2 -translate-y-1/2 h-14 w-14 rounded-full border-2 border-amber-300 shadow-[0_0_12px_rgba(252,211,77,0.85)] animate-ping"
                      />
                    )}

                    {focusLabel && (
                      <div className="absolute top-2.5 left-2.5 px-2.5 py-1 rounded bg-slate-950/75 text-white text-xs font-medium tabular-nums">
                        {focusLabel}
                      </div>
                    )}
                  </div>
                )}

                {!isScanning && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-slate-900 text-white">
                    <Camera className="h-10 w-10 text-slate-400 mb-3" />
                    <p className="text-base font-medium">
                      Camera đang tạm dừng
                    </p>
                    <p className="text-sm text-slate-400 mt-1 max-w-sm">
                      Nhấn &quot;Bắt đầu quét&quot; để mở camera sau (tự động lấy nét cận cảnh) hoặc webcam trên máy tính.
                    </p>
                  </div>
                )}

                {lastScannedFlash && (
                  <div className="absolute bottom-3 left-3 right-3 bg-emerald-600 text-white px-4 py-2.5 rounded-lg text-sm font-medium flex items-center justify-between shadow-lg">
                    <span className="truncate">
                      Đã ghi nhận: <span className="font-mono">{lastScannedFlash}</span>
                    </span>
                    <Check className="h-4 w-4 shrink-0 ml-2" />
                  </div>
                )}
              </div>

              {cameraError && (
                <div
                  role="alert"
                  className="mt-3 p-3 rounded-lg bg-amber-50 border border-amber-200 text-sm text-amber-900"
                >
                  {cameraError}
                </div>
              )}
            </div>

            {/* Camera controls + close-up focus / macro / zoom / torch */}
            <div className="mt-4 pt-4 border-t border-slate-100 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  {!isScanning ? (
                    <button
                      type="button"
                      onClick={startCamera}
                      disabled={startingCamera}
                      className="min-h-[44px] inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap"
                    >
                      <Camera className="h-4 w-4" />
                      <span>{startingCamera ? 'Đang mở camera...' : 'Bắt đầu quét'}</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={stopCamera}
                        className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors whitespace-nowrap"
                      >
                        <CameraOff className="h-4 w-4" />
                        <span>Dừng camera</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void triggerManualRefocus()}
                        className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap"
                      >
                        <Focus className="h-4 w-4 text-blue-600" />
                        <span>Lấy nét lại</span>
                      </button>
                      {torchSupported && (
                        <button
                          type="button"
                          onClick={() => void handleToggleTorch()}
                          className={`min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                            torchOn
                              ? 'bg-amber-100 border-amber-400 text-amber-900'
                              : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          <Flashlight className="h-4 w-4" />
                          <span>{torchOn ? 'Tắt đèn' : 'Đèn flash'}</span>
                        </button>
                      )}
                    </>
                  )}

                  {cameras.length > 1 && (
                    <select
                      value={selectedCameraId}
                      onChange={(e) => setSelectedCameraId(e.target.value)}
                      disabled={isScanning}
                      className="min-h-[44px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg text-slate-700 max-w-[200px]"
                      aria-label="Chọn camera"
                    >
                      <option value="">Tự động chọn camera</option>
                      {cameras.map((cam) => (
                        <option key={cam.id} value={cam.id}>
                          {cam.label}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div className="flex items-center gap-2 text-sm text-slate-600">
                  <label htmlFor="cooldown-select" className="whitespace-nowrap">
                    Độ trễ quét lại:
                  </label>
                  <select
                    id="cooldown-select"
                    value={cooldownMs}
                    onChange={(e) => setCooldownMs(Number(e.target.value))}
                    className="min-h-[44px] px-2.5 py-1.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-800 tabular-nums"
                  >
                    <option value={1000}>1.0 giây</option>
                    <option value={1800}>1.8 giây</option>
                    <option value={3000}>3.0 giây</option>
                  </select>
                </div>
              </div>

              {isScanning && zoomRange && (
                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <span className="text-xs font-medium text-slate-600 whitespace-nowrap">
                    Thu phóng cận cảnh:
                  </span>
                  <div className="inline-flex items-center gap-1">
                    {[1.0, 1.5, 2.0]
                      .filter((z) => z >= zoomRange.min && z <= zoomRange.max)
                      .map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => void handleZoomChange(preset)}
                          className={`px-2 py-1 text-xs font-medium rounded border transition-colors tabular-nums ${
                            Math.abs(zoomValue - preset) < 0.12
                              ? 'bg-blue-600 border-blue-600 text-white'
                              : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          {preset.toFixed(1)}x
                        </button>
                      ))}
                  </div>
                  <input
                    type="range"
                    min={zoomRange.min}
                    max={Math.min(zoomRange.max, 4)}
                    step={zoomRange.step}
                    value={zoomValue}
                    onChange={(e) => void handleZoomChange(Number(e.target.value))}
                    className="flex-1 min-w-[120px] accent-blue-600"
                    aria-label="Thu phóng cận cảnh camera"
                  />
                  <span className="text-xs font-semibold text-slate-800 tabular-nums whitespace-nowrap">
                    {zoomValue.toFixed(1)}x
                  </span>
                </div>
              )}

              {isScanning && focusDistanceRange && (
                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <span className="text-xs font-medium text-slate-600 whitespace-nowrap">
                    Khoảng lấy nét:
                  </span>
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void handleToggleMacroFocus('auto')}
                      className={`px-2.5 py-1 text-xs font-medium rounded border transition-colors ${
                        focusModeSetting === 'auto'
                          ? 'bg-blue-600 border-blue-600 text-white'
                          : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      Tự động (AF)
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleToggleMacroFocus('macro')}
                      className={`px-2.5 py-1 text-xs font-medium rounded border transition-colors ${
                        focusModeSetting === 'macro'
                          ? 'bg-blue-600 border-blue-600 text-white'
                          : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      Cận cảnh (Macro)
                    </button>
                  </div>
                  {focusModeSetting === 'macro' && (
                    <input
                      type="range"
                      min={focusDistanceRange.min}
                      max={focusDistanceRange.max}
                      step={focusDistanceRange.step}
                      value={focusDistanceValue}
                      onChange={(e) => void handleFocusDistanceChange(Number(e.target.value))}
                      className="flex-1 min-w-[120px] accent-blue-600"
                      aria-label="Điều chỉnh khoảng lấy nét cận cảnh"
                    />
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Right: Session & USB/Manual Entry */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold tracking-tight text-slate-900 flex items-center gap-2">
                  <Keyboard className="h-5 w-5 text-blue-600 shrink-0" />
                  <span>Nhập tay &amp; Súng quét USB</span>
                </h2>
                <p className="text-sm text-slate-600 mt-0.5">
                  Phù hợp khi dùng máy quét cầm tay trên máy tính hoặc nhập nhanh mã bị mờ.
                </p>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <label
                    htmlFor="session-name-input"
                    className="block text-sm font-medium text-slate-700"
                  >
                    Phiên quét của User ({currentUserDisplayName})
                  </label>
                  {sessionName !== defaultSessionName && (
                    <button
                      type="button"
                      onClick={() => setSessionName(defaultSessionName)}
                      className="text-xs font-medium text-blue-600 hover:text-blue-700"
                    >
                      Mặc định theo tên User
                    </button>
                  )}
                </div>
                <div className="relative">
                  <UserCheck className="h-4 w-4 text-blue-600 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="session-name-input"
                    type="text"
                    maxLength={100}
                    value={sessionName}
                    onChange={(e) => setSessionName(e.target.value)}
                    placeholder={`VD: ${defaultSessionName}`}
                    className="w-full min-h-[44px] pl-9 pr-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  />
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Phiên quét được lưu riêng theo tên <span className="font-medium text-slate-700">{currentUserDisplayName}</span>.
                </p>
              </div>

              {/* Duplicate scan handling segmented control */}
              <div>
                <span className="block text-sm font-medium text-slate-700 mb-1.5">
                  Khi quét trùng mã trong cùng phiên
                </span>
                <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setAccumulateMode(true)}
                    className={`min-h-[40px] px-3 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                      accumulateMode
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Cộng dồn số lượng
                  </button>
                  <button
                    type="button"
                    onClick={() => setAccumulateMode(false)}
                    className={`min-h-[40px] px-3 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                      !accumulateMode
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Thêm dòng mới
                  </button>
                </div>
              </div>

              <form onSubmit={handleManualSubmit} className="space-y-3 pt-1">
                <div>
                  <label
                    htmlFor="manual-barcode-input"
                    className="block text-sm font-medium text-slate-700 mb-1.5"
                  >
                    Mã vạch (nhấn Enter để lưu ngay)
                  </label>
                  <input
                    ref={manualInputRef}
                    id="manual-barcode-input"
                    type="text"
                    maxLength={200}
                    value={manualCode}
                    onChange={(e) => setManualCode(e.target.value)}
                    placeholder="Quét hoặc nhập mã vạch..."
                    className="w-full min-h-[44px] px-3.5 py-2.5 text-base font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  />
                </div>

                <div>
                  <label
                    htmlFor="manual-note-input"
                    className="block text-sm font-medium text-slate-700 mb-1.5"
                  >
                    Ghi chú (không bắt buộc)
                  </label>
                  <input
                    id="manual-note-input"
                    type="text"
                    maxLength={300}
                    value={manualNote}
                    onChange={(e) => setManualNote(e.target.value)}
                    placeholder="Tên hàng hóa, vị trí kệ..."
                    className="w-full min-h-[44px] px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  />
                </div>

                <button
                  type="submit"
                  disabled={!manualCode.trim()}
                  className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-40 transition-colors"
                >
                  <Plus className="h-4 w-4" />
                  <span>Lưu mã vạch vào danh sách</span>
                </button>
              </form>
            </div>
          </div>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl p-4 text-sm text-slate-600">
          Tài khoản của bạn hiện chỉ có quyền xem dữ liệu mã vạch và xuất báo cáo Excel bên dưới.
        </div>
      )}

      {/* Stored Barcodes List + Export Excel Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 sm:p-5 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1">
            <div className="relative flex-1 max-w-sm">
              <Search className="h-4 w-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm mã vạch, ghi chú, user..."
                className="w-full min-h-[44px] pl-10 pr-3.5 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            {uniqueUsers.length > 0 && (
              <select
                value={userFilter}
                onChange={(e) => setUserFilter(e.target.value)}
                className="min-h-[44px] px-3.5 py-2 text-sm bg-white border border-slate-300 rounded-lg text-slate-700"
                aria-label="Lọc theo User sử dụng"
              >
                <option value="ALL">Tất cả User ({scans.length})</option>
                {uniqueUsers.map((u) => (
                  <option key={u.key} value={u.key}>
                    {u.label}
                  </option>
                ))}
              </select>
            )}

            <select
              value={sessionFilter}
              onChange={(e) => setSessionFilter(e.target.value)}
              className="min-h-[44px] px-3.5 py-2 text-sm bg-white border border-slate-300 rounded-lg text-slate-700"
              aria-label="Lọc theo phiên quét"
            >
              <option value="ALL">Tất cả phiên ({scans.length})</option>
              {uniqueSessions.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {canSupabase && supabaseReady && unsyncedCount > 0 && (
              <button
                type="button"
                onClick={onSyncToSupabase}
                disabled={isSyncing}
                className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                <Database className="h-4 w-4 text-emerald-600" />
                <span>
                  {isSyncing
                    ? 'Đang đồng bộ...'
                    : `Đồng bộ Supabase (${unsyncedCount})`}
                </span>
              </button>
            )}

            {canDelete && filteredScans.length > 0 && (
              <button
                type="button"
                onClick={() => setClearSessionConfirm(true)}
                className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-red-600 bg-white border border-red-200 rounded-lg hover:bg-red-50 transition-colors whitespace-nowrap"
              >
                <Trash2 className="h-4 w-4" />
                <span>Xóa danh sách</span>
              </button>
            )}

            {canExport && (
              <ExportToolbar
                orientation="landscape"
                onChangeOrientation={() => {}}
                onExportExcel={() => void handleBarcodeExport('excel')}
                onExportCsv={() => void handleBarcodeExport('csv')}
                busy={exporting}
                disabled={filteredScans.length === 0}
                showOrientation={false}
                compact
              />
            )}
          </div>
        </div>

        {/* Loading / Empty / Data views */}
        {loading && scans.length === 0 ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((n) => (
              <div key={n} className="h-12 bg-slate-100 rounded-lg" />
            ))}
          </div>
        ) : filteredScans.length === 0 ? (
          <div className="py-14 px-6 text-center">
            <p className="text-base font-bold text-slate-900">
              Chưa có mã vạch nào được lưu
            </p>
            <p className="mt-1.5 text-sm text-slate-600 max-w-md mx-auto">
              Hãy nhấn &quot;Bắt đầu quét&quot; để mở camera hoặc nhập mã trực tiếp vào ô súng quét USB ở trên.
            </p>
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                    <th className="py-3 px-4 w-12">STT</th>
                    <th className="py-3 px-4">Mã vạch</th>
                    <th className="py-3 px-4">Phiên &amp; Định dạng</th>
                    <th className="py-3 px-4 text-center">Số lượng</th>
                    <th className="py-3 px-4">Ghi chú</th>
                    <th className="py-3 px-4">Thời gian</th>
                    <th className="py-3 px-4 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {filteredScans.map((scan, index) => (
                    <tr key={scan.id} data-sync-row-id={scan.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3 px-4 text-slate-500 tabular-nums">
                        {index + 1}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-mono font-semibold text-slate-900">
                          {scan.code}
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5">
                          <span className="font-medium text-slate-700">
                            {getScanUserLabel(scan)}
                          </span>
                          {showOwnerEmail && scan.ownerEmail ? ` (${scan.ownerEmail})` : ''}
                          {' · '}
                          <span className="tabular-nums">v{scan.version}</span>
                          {' · '}
                          {scan.syncedToSupabase
                            ? 'Đồng bộ Supabase'
                            : 'Lưu trên đám mây'}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-slate-700">
                        <div>{scan.sessionName}</div>
                        <div className="text-xs text-slate-500 mt-0.5 font-mono">
                          {scan.format}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        {canEdit ? (
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                onUpdateQuantity(scan, Math.max(1, scan.quantity - 1))
                              }
                              disabled={scan.quantity <= 1}
                              className="h-9 w-9 flex items-center justify-center rounded-md border border-slate-200 text-slate-700 hover:bg-slate-100 disabled:opacity-40"
                              aria-label="Giảm số lượng"
                            >
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <span className="min-w-[36px] text-center font-bold text-slate-900 tabular-nums">
                              {scan.quantity}
                            </span>
                            <button
                              type="button"
                              onClick={() => onUpdateQuantity(scan, scan.quantity + 1)}
                              className="h-9 w-9 flex items-center justify-center rounded-md border border-slate-200 text-slate-700 hover:bg-slate-100"
                              aria-label="Tăng số lượng"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="text-center font-bold text-slate-900 tabular-nums">
                            {scan.quantity}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 max-w-[220px]">
                        {canEdit && editingNoteId === scan.id ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={editingNoteText}
                              onChange={(e) => setEditingNoteText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void saveEditedNote(scan);
                                if (e.key === 'Escape') setEditingNoteId(null);
                              }}
                              autoFocus
                              className="w-full px-2.5 py-1.5 text-sm border border-blue-500 rounded-md focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => saveEditedNote(scan)}
                              className="px-2.5 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-md"
                            >
                              Lưu
                            </button>
                          </div>
                        ) : canEdit ? (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingNoteId(scan.id);
                              setEditingNoteText(scan.note || '');
                            }}
                            className="text-left text-slate-600 hover:text-blue-600 transition-colors truncate block w-full"
                          >
                            {scan.note ? scan.note : 'Thêm ghi chú...'}
                          </button>
                        ) : (
                          <span className="text-slate-600 truncate block">
                            {scan.note || '—'}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-slate-500 tabular-nums whitespace-nowrap">
                        {formatTime(scan)}
                      </td>
                      <td className="py-3 px-4 text-right">
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(scan)}
                            className="h-9 w-9 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                            aria-label={`Xóa mã ${scan.code}`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile Card List */}
            <div className="md:hidden divide-y divide-slate-100">
              {filteredScans.map((scan) => (
                <div key={scan.id} data-sync-row-id={scan.id} className="p-4 space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-mono text-base font-bold text-slate-900 break-all">
                        {scan.code}
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        <span className="font-semibold text-slate-700">
                          {getScanUserLabel(scan)}
                        </span>{' '}
                        <span aria-hidden="true">·</span> {scan.sessionName}{' '}
                        <span aria-hidden="true">·</span>{' '}
                        <span className="font-mono">{scan.format}</span>{' '}
                        <span aria-hidden="true">·</span>{' '}
                        <span className="tabular-nums">{formatTime(scan)}</span>{' '}
                        <span aria-hidden="true">·</span>{' '}
                        <span className="tabular-nums">v{scan.version}</span>
                      </p>
                    </div>
                    {canDelete && (
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(scan)}
                        className="min-h-[44px] min-w-[44px] -mr-2 -mt-2 flex items-center justify-center rounded-lg text-slate-400 hover:text-red-600"
                        aria-label={`Xóa mã ${scan.code}`}
                      >
                        <Trash2 className="h-5 w-5" />
                      </button>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      {canEdit && editingNoteId === scan.id ? (
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={editingNoteText}
                            onChange={(e) => setEditingNoteText(e.target.value)}
                            className="flex-1 min-h-[44px] px-3 text-sm border border-blue-500 rounded-lg"
                            placeholder="Ghi chú..."
                          />
                          <button
                            type="button"
                            onClick={() => saveEditedNote(scan)}
                            className="min-h-[44px] px-4 text-sm font-medium text-white bg-blue-600 rounded-lg"
                          >
                            Lưu
                          </button>
                        </div>
                      ) : canEdit ? (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingNoteId(scan.id);
                            setEditingNoteText(scan.note || '');
                          }}
                          className="min-h-[44px] text-left text-sm text-slate-600 truncate w-full"
                        >
                          {scan.note ? scan.note : 'Chạm để thêm ghi chú...'}
                        </button>
                      ) : (
                        <span className="text-sm text-slate-600 truncate block">
                          {scan.note || '—'}
                        </span>
                      )}
                    </div>

                    {canEdit ? (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateQuantity(scan, Math.max(1, scan.quantity - 1))
                          }
                          disabled={scan.quantity <= 1}
                          className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg border border-slate-200 text-slate-700 disabled:opacity-40"
                          aria-label="Giảm số lượng"
                        >
                          <Minus className="h-4 w-4" />
                        </button>
                        <span className="min-w-[36px] text-center text-base font-bold text-slate-900 tabular-nums">
                          {scan.quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => onUpdateQuantity(scan, scan.quantity + 1)}
                          className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg border border-slate-200 text-slate-700"
                          aria-label="Tăng số lượng"
                        >
                          <Plus className="h-4 w-4" />
                        </button>
                      </div>
                    ) : (
                      <span className="text-base font-bold text-slate-900 tabular-nums">
                        SL: {scan.quantity}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Confirm delete single scan */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Xóa mã vạch này?"
        description={
          deleteTarget
            ? `Bạn có chắc chắn muốn xóa mã "${deleteTarget.code}" (SL: ${deleteTarget.quantity}) khỏi phiên "${deleteTarget.sessionName}"?`
            : ''
        }
        confirmLabel="Xóa mã vạch"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (deleteTarget) {
            await onDeleteScan(deleteTarget);
          }
          setDeleteTarget(null);
        }}
      />

      {/* Confirm clear filtered scans */}
      <ConfirmDialog
        open={clearSessionConfirm}
        title="Xóa các mã vạch đang hiển thị?"
        description={`Thao tác này sẽ xóa vĩnh viễn ${filteredScans.length} dòng mã vạch trong bộ lọc hiện tại. Hãy xuất Excel trước nếu cần lưu trữ bản sao.`}
        confirmLabel="Xóa tất cả"
        onCancel={() => setClearSessionConfirm(false)}
        onConfirm={async () => {
          await onClearSession(
            sessionFilter === 'ALL' ? 'Tất cả' : sessionFilter,
            filteredScans
          );
          setClearSessionConfirm(false);
        }}
      />
    </div>
  );
}
