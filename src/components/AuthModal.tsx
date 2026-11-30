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

const DEMO_ACCOUNTS = [
  { label: 'Owner (MFA)', email: 'owner@dhismomart.so', roleHint: 'Full ERP, Approvals, Audit', needsMfa: true },
  { label: 'Branch 1 Manager', email: 'manager.km4@dhismomart.so', roleHint: 'Laanta 1 KM4 Scope', needsMfa: false },
  { label: 'Cashier (KM4)', email: 'cashier.km4@dhismomart.so', roleHint: 'POS-KM4-01 Terminal', needsMfa: false },
  { label: 'Cashier (Bakaaraha)', email: 'cashier.bak@dhismomart.so', roleHint: 'POS-BAK-01 Terminal', needsMfa: false },
  { label: 'Inventory Staff', email: 'inventory@dhismomart.so', roleHint: 'Stock, Transfers, Fulfillment', needsMfa: false },
  { label: 'Accountant (MFA)', email: 'accountant@dhismomart.so', roleHint: 'Journals, Receivables, P&L', needsMfa: true },
  { label: 'Customer Account', email: 'amina@customer.so', roleHint: 'Storefront Order History', needsMfa: false },
];

export function AuthModal({ open, onClose, onAuthenticated, defaultTargetLabel }: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('owner@dhismomart.so');
  const [password, setPassword] = useState('Dhismo@2026');
  const [mfaPin, setMfaPin] = useState('2026');
  const [showMfaField, setShowMfaField] = useState(true);

  const [regName, setRegName] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regAddress, setRegAddress] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  async function handleLoginSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ token: string; user: AuthUserDTO }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email,
          password,
          mfaPin: showMfaField ? mfaPin : undefined,
        }),
      });
      setAuthToken(res.token);
      onAuthenticated(res.user);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.mfaRequired) {
        setShowMfaField(true);
      }
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function handleQuickSignIn(acc: (typeof DEMO_ACCOUNTS)[number]) {
    setEmail(acc.email);
    setPassword('Dhismo@2026');
    setShowMfaField(acc.needsMfa);
    setMfaPin(acc.needsMfa ? '2026' : '');
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ token: string; user: AuthUserDTO }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: acc.email,
          password: 'Dhismo@2026',
          mfaPin: acc.needsMfa ? '2026' : undefined,
        }),
      });
      setAuthToken(res.token);
      onAuthenticated(res.user);
      onClose();
    } catch (err) {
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
          <div>
            <h2 id="auth-modal-title" className="text-lg font-semibold text-slate-900">
              {mode === 'login' ? 'Sign In to DhismoMart' : 'Create Customer Account'}
            </h2>
            {defaultTargetLabel && (
              <p className="text-xs text-slate-500 mt-0.5">Destination: {defaultTargetLabel}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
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
            <>
              <form onSubmit={handleLoginSubmit} className="space-y-4">
                <div>
                  <label htmlFor="login-email" className="block text-sm font-medium text-slate-700 mb-1">
                    Email address
                  </label>
                  <input
                    id="login-email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/20"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="login-password" className="block text-sm font-medium text-slate-700 mb-1">
                      Password
                    </label>
                    <input
                      id="login-password"
                      type="password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/20"
                    />
                  </div>
                  {showMfaField && (
                    <div>
                      <label htmlFor="login-mfa" className="flex items-center gap-1.5 text-sm font-medium text-slate-700 mb-1">
                        <ShieldCheck className="w-3.5 h-3.5 text-blue-700" aria-hidden="true" />
                        <span>MFA PIN (Owner/Accountant)</span>
                      </label>
                      <input
                        id="login-mfa"
                        type="password"
                        value={mfaPin}
                        onChange={(e) => setMfaPin(e.target.value)}
                        placeholder="2026"
                        className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/20"
                      />
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="flex w-full items-center justify-center gap-2 rounded-md bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
                >
                  <Lock className="w-4 h-4" aria-hidden="true" />
                  <span>{loading ? 'Signing in...' : 'Sign In'}</span>
                </button>
              </form>

              <div className="mt-6 border-t border-slate-200 pt-4">
                <p className="text-xs font-medium text-slate-500 mb-2.5">
                  Demo role presets (verifies via server scrypt + RBAC):
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {DEMO_ACCOUNTS.map((acc) => (
                    <button
                      key={acc.email}
                      type="button"
                      disabled={loading}
                      onClick={() => handleQuickSignIn(acc)}
                      className="flex flex-col items-start rounded-md border border-slate-200 px-3 py-2 text-left hover:border-blue-600 hover:bg-blue-50/50 transition-colors"
                    >
                      <span className="text-xs font-semibold text-slate-900">{acc.label}</span>
                      <span className="text-[11px] text-slate-500">{acc.roleHint}</span>
                    </button>
                  ))}
                </div>
              </div>
            </>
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
                  <input id="reg-pass" type="password" minLength={6} required value={regPassword} onChange={(e) => setRegPassword(e.target.value)} className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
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
