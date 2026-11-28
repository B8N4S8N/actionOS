import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ClerkProvider } from '@clerk/clerk-react';
import { AuthProvider } from './contexts/AuthContext.tsx';
import App from './App.tsx';
import './index.css';

const envKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
const PUBLISHABLE_KEY = typeof envKey === 'string' ? envKey.trim() : '';

function MissingConfigError() {
  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900 flex items-center justify-center p-6 font-sans">
      <div className="max-w-md w-full bg-white rounded-3xl border border-zinc-200 shadow-sm p-8">
        <div className="w-12 h-12 rounded-2xl bg-red-50 text-red-600 flex items-center justify-center font-bold text-xl mb-5">
          !
        </div>
        <h1 className="text-xl font-bold text-zinc-900 mb-2">
          Authentication Configuration Missing
        </h1>
        <p className="text-sm text-zinc-600 leading-relaxed mb-4">
          <code className="px-1.5 py-0.5 bg-zinc-100 rounded text-xs font-mono text-zinc-800">
            VITE_CLERK_PUBLISHABLE_KEY
          </code>{' '}
          is not set. Action-OS requires a valid Clerk publishable key to start and does not fall
          back to a hardcoded key.
        </p>
        <div className="bg-zinc-50 border border-zinc-200 rounded-xl p-4 text-xs text-zinc-600 space-y-1.5">
          <p className="font-semibold text-zinc-800">To resolve locally:</p>
          <p>
            1. Copy <code className="font-mono">.env.example</code> to{' '}
            <code className="font-mono">.env.local</code>.
          </p>
          <p>
            2. Set <code className="font-mono">VITE_CLERK_PUBLISHABLE_KEY</code> with your Clerk
            publishable key and restart the server.
          </p>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {PUBLISHABLE_KEY ? (
      <ClerkProvider publishableKey={PUBLISHABLE_KEY} afterSignOutUrl="/">
        <AuthProvider>
          <App />
        </AuthProvider>
      </ClerkProvider>
    ) : (
      <MissingConfigError />
    )}
  </StrictMode>,
);
