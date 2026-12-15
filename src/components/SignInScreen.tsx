import { useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { KeyRound, MailCheck } from 'lucide-react';
import {
  auth,
  signInWithFirebaseGoogleToken,
  signInWithGmail as signInWithFirebaseGmail,
  waitForPendingGoogleTokenLink,
} from '../lib/firebase';
import {
  clearOAuthProviderToken,
  fetchSupabaseAuthSettings,
  formatSupabaseAuthError,
  getOAuthProviderToken,
  getSupabaseClient,
  isValidSupabaseConfig,
  signInWithSupabaseGooglePopup,
} from '../lib/supabase';
import type { SupabaseConfig } from '../types';

interface SignInScreenProps {
  supabaseConfig: SupabaseConfig;
  onSupabaseSessionReady?: (session?: Session | null) => void;
  onFirebaseScheduleSyncDeferred?: () => void;
}

export function SignInScreen({
  supabaseConfig,
  onSupabaseSessionReady,
  onFirebaseScheduleSyncDeferred,
}: SignInScreenProps) {
  const supabaseAvailable = isValidSupabaseConfig(supabaseConfig);
  const [authPanel, setAuthPanel] = useState<'none' | 'otp' | 'password'>('none');
  const [isSignUp, setIsSignUp] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const [loadingStep, setLoadingStep] = useState<'idle' | 'google' | 'sync_schedule'>('idle');

  const syncFirebaseGoogleForSchedule = async (session: Session) => {
    const expectedEmail = (session.user?.email || '').trim().toLowerCase();
    const providerToken = session.provider_token || getOAuthProviderToken();
    const pendingUser = await waitForPendingGoogleTokenLink();
    const currentFbEmail = (pendingUser?.email || auth.currentUser?.email || '').trim().toLowerCase();
    if ((pendingUser || auth.currentUser) && (!expectedEmail || currentFbEmail === expectedEmail)) {
      clearOAuthProviderToken();
      return;
    }

    if (providerToken && (!auth.currentUser || currentFbEmail !== expectedEmail)) {
      try {
        const linked = await signInWithFirebaseGoogleToken(
          null,
          providerToken,
          session.user?.email || null
        );
        const linkedEmail = (linked?.email || '').trim().toLowerCase();
        if (linked && (!expectedEmail || linkedEmail === expectedEmail)) {
          clearOAuthProviderToken();
          return;
        }
      } catch {
        // Fall back to explicit Google Auth popup if silent credential link is rejected
      }
    }

    try {
      const fbUser = await signInWithFirebaseGmail(session.user?.email || undefined);
      const fbEmail = (fbUser?.email || '').trim().toLowerCase();
      if (!expectedEmail || fbEmail === expectedEmail) {
        clearOAuthProviderToken();
      }
    } catch {
      // Do not block main app sign-in if browser blocked a second popup
      clearOAuthProviderToken();
      onFirebaseScheduleSyncDeferred?.();
    }
  };

  const handleGoogleLogin = async () => {
    setLoading(true);
    setLoadingStep('google');
    setError(null);
    setInfo(null);
    try {
      if (supabaseAvailable) {
        const settings = await fetchSupabaseAuthSettings(supabaseConfig);
        if (settings.ok && !settings.googleEnabled) {
          await signInWithFirebaseGmail();
          return;
        }
        const client = getSupabaseClient(supabaseConfig);
        if (!client) throw new Error('Không thể khởi tạo kết nối Supabase.');
        const session = await signInWithSupabaseGooglePopup(client);
        setLoadingStep('sync_schedule');
        await syncFirebaseGoogleForSchedule(session);
        onSupabaseSessionReady?.(session);
      } else {
        await signInWithFirebaseGmail();
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.includes('popup-closed-by-user')) {
        setError('Cửa sổ đăng nhập Gmail đã bị đóng trước khi hoàn tất.');
      } else if (raw.includes('popup-blocked')) {
        setError('Trình duyệt đã chặn cửa sổ bật lên. Vui lòng cho phép popup hoặc dùng Mã OTP Email.');
      } else {
        setError(formatSupabaseAuthError(err));
      }
    } finally {
      setLoading(false);
      setLoadingStep('idle');
    }
  };

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabaseAvailable) return;
    const client = getSupabaseClient(supabaseConfig);
    if (!client) return;

    setLoading(true);
    setError(null);
    setInfo(null);
    try {
      const cleanEmail = email.trim().toLowerCase();
      const callbackUrl =
        typeof window !== 'undefined'
          ? `${window.location.origin}/auth/callback`
          : undefined;
      const { error: otpErr } = await client.auth.signInWithOtp({
        email: cleanEmail,
        options: {
          shouldCreateUser: true,
          emailRedirectTo: callbackUrl,
        },
      });
      if (otpErr) throw otpErr;
      setOtpSent(true);
      setInfo(`Đã gửi mã OTP về ${cleanEmail}. Hãy kiểm tra hộp thư Gmail và nhập mã vào ô bên dưới.`);
    } catch (err) {
      setError(formatSupabaseAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabaseAvailable) return;
    const client = getSupabaseClient(supabaseConfig);
    if (!client) return;

    setLoading(true);
    setError(null);
    setInfo(null);
    try {
      const cleanEmail = email.trim().toLowerCase();
      const token = otpCode.replace(/\s+/g, '').trim();
      const { data, error: verifyErr } = await client.auth.verifyOtp({
        email: cleanEmail,
        token,
        type: 'email',
      });
      if (verifyErr) throw verifyErr;
      if (!data.session) {
        throw new Error('Mã OTP hợp lệ nhưng chưa nhận được phiên đăng nhập.');
      }
      onSupabaseSessionReady?.(data.session);
    } catch (err) {
      setError(formatSupabaseAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabaseAvailable) return;
    const client = getSupabaseClient(supabaseConfig);
    if (!client) return;

    setLoading(true);
    setError(null);
    setInfo(null);
    try {
      const callbackUrl =
        typeof window !== 'undefined'
          ? `${window.location.origin}/auth/callback`
          : undefined;
      if (isSignUp) {
        const { data, error: signUpErr } = await client.auth.signUp({
          email: email.trim().toLowerCase(),
          password,
          options: {
            emailRedirectTo: callbackUrl,
            data: {
              full_name: displayName.trim() || email.split('@')[0],
            },
          },
        });
        if (signUpErr) throw signUpErr;
        if (data.session) {
          onSupabaseSessionReady?.(data.session);
        } else {
          setInfo('Đã tạo tài khoản. Vui lòng xác nhận qua Gmail để đăng nhập.');
        }
      } else {
        const { data, error: signInErr } =
          await client.auth.signInWithPassword({
            email: email.trim().toLowerCase(),
            password,
          });
        if (signInErr) throw signInErr;
        onSupabaseSessionReady?.(data.session);
      }
    } catch (err) {
      setError(formatSupabaseAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const bgUrl = '/assets/aistudio/F-OPS__V_n_h_nh_th_ng_minh__kinh_doanh_t_t_h_n_04d99155.png';
  const badgeUrl = '/assets/aistudio/Huy_hi_u_F-OPS_v_n_h_nh_th_c_ph_m_xanh_c62069aa.png';

  return (
    <div className="relative min-h-screen w-full overflow-x-hidden bg-slate-900 flex flex-col lg:flex-row lg:items-center lg:justify-end p-4 sm:p-6 lg:px-12 xl:px-16">
      {/* Responsive Full-Viewport Background Image */}
      <div className="fixed inset-0 z-0 pointer-events-none select-none overflow-hidden bg-slate-900">
        <img
          src={bgUrl}
          alt="F-OPS Food Operations — Vận hành thông minh, kinh doanh tốt hơn"
          referrerPolicy="no-referrer"
          className="h-full w-full object-cover object-center scale-105 lg:scale-100 blur-[4px] lg:blur-none brightness-[0.68] lg:brightness-[0.95] transition-transform duration-300"
        />
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-gradient-to-b from-slate-950/65 via-slate-950/40 to-slate-950/80 lg:bg-gradient-to-r lg:from-slate-950/10 lg:via-slate-950/25 lg:to-slate-950/70"
        />
      </div>

      {/* Main Responsive Layout */}
      <div className="relative z-10 w-full max-w-md lg:max-w-[400px] xl:max-w-[420px] mx-auto lg:mx-0 my-auto flex flex-col gap-3.5 sm:gap-4">
        {/* Mobile & Tablet Uncropped Visual Banner so the 16:9 illustration stays completely visible */}
        <div className="lg:hidden w-full aspect-video rounded-2xl overflow-hidden border border-white/30 shadow-lg bg-slate-900">
          <img
            src={bgUrl}
            alt="F-OPS Food Operations — Vận hành thông minh, kinh doanh tốt hơn"
            referrerPolicy="no-referrer"
            className="h-full w-full object-cover object-center"
          />
        </div>

        {/* Sign-In Card */}
        <div className="w-full bg-white/95 backdrop-blur-md border border-white/70 rounded-2xl p-5 sm:p-6 text-center space-y-5 shadow-2xl">
          {/* App Badge Icon + Official App Name */}
          <div className="flex flex-col items-center gap-3">
            <div className="h-20 w-20 sm:h-24 sm:w-24 rounded-full bg-white p-1 shadow-md ring-2 ring-emerald-500/25 flex items-center justify-center overflow-hidden shrink-0">
              <img
                src={badgeUrl}
                alt="Biểu tượng F-OPS Food Operations"
                referrerPolicy="no-referrer"
                className="h-full w-full rounded-full object-contain"
              />
            </div>
            <div className="space-y-1">
              <h1 className="text-2xl sm:text-[26px] font-bold text-slate-900 tracking-tight leading-tight">
                F-OPS
              </h1>
              <p className="text-sm font-semibold text-emerald-700 tracking-wide">
                Food Operations
              </p>
              <p className="text-xs text-slate-600 leading-relaxed max-w-xs mx-auto">
                Vận hành thông minh, kinh doanh tốt hơn · Quản lý nhân sự, lịch làm việc &amp; kho hàng hóa
              </p>
            </div>
          </div>

        {/* Google Login Primary Gate */}
        <div className="space-y-3">
          <button
            type="button"
            onClick={handleGoogleLogin}
            disabled={loading}
            className="gsi-material-button w-full"
          >
            <svg
              version="1.1"
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 48 48"
              className="h-5 w-5 shrink-0"
              aria-hidden="true"
            >
              <path
                fill="#EA4335"
                d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
              />
              <path
                fill="#4285F4"
                d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
              />
              <path
                fill="#FBBC05"
                d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
              />
              <path
                fill="#34A853"
                d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
              />
            </svg>
            <span>
              {loading
                ? loadingStep === 'sync_schedule'
                  ? 'Đang đồng bộ Google Auth & Lịch...'
                  : 'Đang đăng nhập...'
                : 'Đăng nhập bằng Google'}
            </span>
          </button>
          <p className="text-[11px] text-slate-500 leading-snug">
            Tự động kết nối Google Auth để đồng bộ Lịch làm việc realtime ngay khi đăng nhập.
          </p>

          {supabaseAvailable && (
            <div className="flex items-center justify-center gap-3 text-xs">
              <button
                type="button"
                onClick={() => {
                  setAuthPanel((prev) => (prev === 'otp' ? 'none' : 'otp'));
                  setError(null);
                  setInfo(null);
                }}
                className="text-blue-600 hover:underline py-1"
              >
                {authPanel === 'otp' ? 'Ẩn OTP Email' : 'Mã OTP Email'}
              </button>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => {
                  setAuthPanel((prev) => (prev === 'password' ? 'none' : 'password'));
                  setError(null);
                  setInfo(null);
                }}
                className="text-slate-500 hover:text-slate-800 py-1"
              >
                {authPanel === 'password' ? 'Ẩn Mật khẩu' : 'Email & Mật khẩu'}
              </button>
            </div>
          )}
        </div>

        {supabaseAvailable && authPanel === 'otp' && (
          <div className="text-left space-y-3 pt-2 border-t border-slate-100">
            <form onSubmit={handleSendOtp} className="space-y-2.5">
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Email công việc / Gmail"
                className="w-full min-h-[42px] px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
              />
              <button
                type="submit"
                disabled={loading}
                className="w-full min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60"
              >
                <MailCheck className="h-4 w-4" />
                <span>{otpSent ? 'Gửi lại mã OTP' : 'Gửi mã OTP về Gmail'}</span>
              </button>
            </form>

            {otpSent && (
              <form onSubmit={handleVerifyOtp} className="space-y-2.5 pt-1">
                <input
                  type="text"
                  inputMode="numeric"
                  required
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  placeholder="Nhập mã OTP (VD: 123456)"
                  className="w-full min-h-[42px] px-3 py-2 text-sm font-mono tracking-widest border border-slate-300 rounded-lg"
                />
                <button
                  type="submit"
                  disabled={loading || !otpCode.trim()}
                  className="w-full min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 rounded-lg hover:bg-emerald-700 disabled:opacity-60"
                >
                  <span>Xác nhận &amp; Đăng nhập</span>
                </button>
              </form>
            )}
          </div>
        )}

        {supabaseAvailable && authPanel === 'password' && (
          <form onSubmit={handlePasswordSubmit} className="text-left space-y-3 pt-2 border-t border-slate-100">
            {isSignUp && (
              <input
                type="text"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Họ và tên"
                className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg"
              />
            )}
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Email công việc / Gmail"
              className="w-full min-h-[42px] px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
            />
            <input
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Mật khẩu"
              className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60"
            >
              <KeyRound className="h-4 w-4" />
              <span>{isSignUp ? 'Tạo tài khoản' : 'Đăng nhập'}</span>
            </button>
            <button
              type="button"
              onClick={() => setIsSignUp((v) => !v)}
              className="w-full text-center text-xs text-blue-600 hover:underline"
            >
              {isSignUp ? 'Đã có tài khoản? Đăng nhập' : 'Chưa có mật khẩu? Đăng ký'}
            </button>
          </form>
        )}

        {error && (
          <div role="alert" className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 text-left">
            {error}
          </div>
        )}

        {info && (
          <div role="status" className="p-3 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-800 text-left">
            {info}
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
