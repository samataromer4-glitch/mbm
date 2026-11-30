import { useState, type FormEvent } from 'react';
import { Lock, ShieldCheck, X } from 'lucide-react';
import type { AuthUserDTO } from '../domain/types.ts';
import { apiRequest, ApiError, setAuthToken } from '../lib/api.ts';

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onAuthenticated: (user: AuthUserDTO) => void;
  defaultTargetLabel?: string;
}

export function AuthModal({ open, onClose, onAuthenticated, defaultTargetLabel }: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [secondaryPin, setSecondaryPin] = useState('');
  const [showSecondaryPinField, setShowSecondaryPinField] = useState(false);

  const [regName, setRegName] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regAddress, setRegAddress] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  function resetSensitiveInputs() {
    setPassword('');
    setSecondaryPin('');
    setRegPassword('');
    setShowSecondaryPinField(false);
    setError(null);
  }

  function handleClose() {
    resetSensitiveInputs();
    onClose();
  }

  async function handleLoginSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const trimmedPin = secondaryPin.trim();
      const res = await apiRequest<{ token: string; user: AuthUserDTO }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email,
          password,
          mfaPin: trimmedPin ? trimmedPin : undefined,
        }),
      });
      setAuthToken(res.token);
      resetSensitiveInputs();
      setEmail('');
      onAuthenticated(res.user);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.mfaRequired) {
        setShowSecondaryPinField(true);
      }
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function handleRegisterSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ token: string; user: AuthUserDTO }>('/api/auth/register-customer', {
        method: 'POST',
        body: JSON.stringify({
          fullName: regName,
          phone: regPhone,
          address: regAddress,
          email: regEmail,
          password: regPassword,
        }),
      });
      setAuthToken(res.token);
      resetSensitiveInputs();
      onAuthenticated(res.user);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
    >
      <div className="w-full max-w-lg rounded-lg border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div className="flex items-center gap-3">
            <img
              src="/assets/aistudio/WhatsApp_Image_2026-11-30_at_18.00.41_966f7ffb.jpeg"
              alt="MBM Maasha Allah Building Materials"
              className="h-10 w-auto rounded object-contain bg-white"
            />
            <div>
              <h2 id="auth-modal-title" className="text-lg font-semibold text-slate-900">
                {mode === 'login' ? 'Sign In to MBM' : 'Create Customer Account'}
              </h2>
              {defaultTargetLabel && (
                <p className="text-xs text-slate-500 mt-0.5">Destination: {defaultTargetLabel}</p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close sign in dialog"
            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6">
          <div className="mb-5 flex gap-1 rounded-md bg-slate-100 p-1">
            <button
              type="button"
              onClick={() => { setMode('login'); setError(null); }}
              className={`flex-1 rounded py-1.5 text-sm font-medium transition-colors ${mode === 'login' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
            >
              Staff & Customer Sign In
            </button>
            <button
              type="button"
              onClick={() => { setMode('register'); setError(null); }}
              className={`flex-1 rounded py-1.5 text-sm font-medium transition-colors ${mode === 'register' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
            >
              Register Customer
            </button>
          </div>

          {error && (
            <div role="alert" className="mb-4 rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
              {error}
            </div>
          )}

          {mode === 'login' ? (
            <form onSubmit={handleLoginSubmit} className="space-y-4" autoComplete="off">
              <div>
                <label htmlFor="login-email" className="block text-sm font-medium text-slate-700 mb-1">
                  Email address
                </label>
                <input
                  id="login-email"
                  type="email"
                  required
                  autoComplete="username"
                  placeholder="name@company.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/20"
                />
              </div>

              <div>
                <label htmlFor="login-password" className="block text-sm font-medium text-slate-700 mb-1">
                  Password
                </label>
                <input
                  id="login-password"
                  type="password"
                  required
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/20"
                />
              </div>

              {showSecondaryPinField ? (
                <div>
                  <label htmlFor="login-secondary-pin" className="flex items-center gap-1.5 text-sm font-medium text-slate-700 mb-1">
                    <ShieldCheck className="w-3.5 h-3.5 text-blue-700" aria-hidden="true" />
                    <span>Secondary Verification PIN</span>
                  </label>
                  <input
                    id="login-secondary-pin"
                    type="password"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={secondaryPin}
                    onChange={(e) => setSecondaryPin(e.target.value)}
                    placeholder="Enter Secondary PIN"
                    className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/20"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    Secondary Verification PIN (knowledge factor; TOTP/WebAuthn MFA still required for full multi-factor authentication).
                  </p>
                </div>
              ) : (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => setShowSecondaryPinField(true)}
                    className="text-xs font-medium text-blue-700 hover:text-blue-900 hover:underline"
                  >
                    Enter Secondary Verification PIN
                  </button>
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
              >
                <Lock className="w-4 h-4" aria-hidden="true" />
                <span>{loading ? 'Signing in...' : 'Sign In'}</span>
              </button>
            </form>
          ) : (
            <form onSubmit={handleRegisterSubmit} className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="reg-name" className="block text-sm font-medium text-slate-700 mb-1">Full Name</label>
                  <input id="reg-name" required value={regName} onChange={(e) => setRegName(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                </div>
                <div>
                  <label htmlFor="reg-phone" className="block text-sm font-medium text-slate-700 mb-1">Phone (+252...)</label>
                  <input id="reg-phone" required value={regPhone} onChange={(e) => setRegPhone(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                </div>
              </div>
              <div>
                <label htmlFor="reg-addr" className="block text-sm font-medium text-slate-700 mb-1">Delivery Address</label>
                <input id="reg-addr" required value={regAddress} onChange={(e) => setRegAddress(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="reg-email" className="block text-sm font-medium text-slate-700 mb-1">Email</label>
                  <input id="reg-email" type="email" required value={regEmail} onChange={(e) => setRegEmail(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                </div>
                <div>
                  <label htmlFor="reg-pass" className="block text-sm font-medium text-slate-700 mb-1">Password</label>
                  <input id="reg-pass" type="password" minLength={8} required value={regPassword} onChange={(e) => setRegPassword(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                </div>
              </div>
              <button
                type="submit"
                disabled={loading}
                className="w-full rounded-md bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
              >
                {loading ? 'Creating account...' : 'Create Account'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
