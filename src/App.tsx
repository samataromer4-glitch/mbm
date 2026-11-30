import { useState } from 'react';
import type { AuthUserDTO } from './domain/types.ts';
import { apiRequest, setAuthToken } from './lib/api.ts';
import { AuthModal } from './components/AuthModal.tsx';
import { PublicStore } from './components/PublicStore.tsx';
import { PosTerminal } from './components/PosTerminal.tsx';
import { ErpConsole } from './components/ErpConsole.tsx';

type WorkspaceMode = 'store' | 'pos' | 'erp';

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceMode>('store');
  const [authUser, setAuthUser] = useState<AuthUserDTO | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [authTargetLabel, setAuthTargetLabel] = useState<string | undefined>(undefined);
  const [pendingWorkspace, setPendingWorkspace] = useState<WorkspaceMode | null>(null);

  function handleOpenAuth(targetLabel?: string, nextMode?: WorkspaceMode) {
    setAuthTargetLabel(targetLabel);
    setPendingWorkspace(nextMode ?? null);
    setAuthOpen(true);
  }

  function handleAuthenticated(user: AuthUserDTO) {
    setAuthUser(user);
    if (pendingWorkspace) {
      setWorkspace(pendingWorkspace);
      setPendingWorkspace(null);
      return;
    }
    if (user.role === 'cashier') {
      setWorkspace('pos');
    } else if (user.role !== 'customer') {
      setWorkspace('erp');
    } else {
      setWorkspace('store');
    }
  }

  function handleSwitchWorkspace(next: WorkspaceMode) {
    if (next === 'store') {
      setWorkspace('store');
      return;
    }
    if (!authUser || authUser.role === 'customer') {
      handleOpenAuth(next === 'pos' ? 'POS Terminal' : 'ERP Console', next);
      return;
    }
    if (next === 'pos' && !authUser.permissions.includes('sales.pos.create')) {
      handleOpenAuth('POS Terminal (Cashier/Manager Required)', 'pos');
      return;
    }
    setWorkspace(next);
  }

  async function handleLogout() {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore logout network error
    }
    setAuthToken(null);
    setAuthUser(null);
    setWorkspace('store');
  }

  return (
    <>
      {workspace === 'store' && (
        <PublicStore
          authUser={authUser}
          onOpenAuth={(label) => handleOpenAuth(label)}
          onSwitchWorkspace={(m) => handleSwitchWorkspace(m)}
          onLogout={handleLogout}
        />
      )}

      {workspace === 'pos' && authUser && (
        <PosTerminal
          authUser={authUser}
          onSwitchWorkspace={(m) => handleSwitchWorkspace(m)}
          onLogout={handleLogout}
        />
      )}

      {workspace === 'erp' && authUser && authUser.role !== 'customer' && (
        <ErpConsole
          authUser={authUser}
          onSwitchWorkspace={(m) => handleSwitchWorkspace(m)}
          onLogout={handleLogout}
        />
      )}

      <AuthModal
        open={authOpen}
        onClose={() => {
          setAuthOpen(false);
          setPendingWorkspace(null);
        }}
        onAuthenticated={handleAuthenticated}
        defaultTargetLabel={authTargetLabel}
      />
    </>
  );
}
