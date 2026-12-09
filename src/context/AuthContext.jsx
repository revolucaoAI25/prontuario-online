import { createContext, useContext, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase.js';

const AuthContext = createContext(null);

// How long a login lasts on a computer before the e-mail and password are
// asked again. The reception's (a shared desk) lasts 5 hours; the others
// stay signed in.
const LOGIN_LIMIT_MS = { secretaria: 5 * 60 * 60 * 1000 };
const loginKey = (userId) => `login.desde.${userId}`;
export const LOGIN_EXPIRED_KEY = 'login.expirou';
function readStorage(storage, key) {
  try { return storage.getItem(key); } catch { return null; }
}
function writeStorage(storage, key, value) {
  try { if (value == null) storage.removeItem(key); else storage.setItem(key, value); } catch { /* private mode */ }
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(undefined);
  const [staff, setStaff] = useState(null);
  const [staffLoading, setStaffLoading] = useState(false);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = supabase.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => data.subscription.unsubscribe();
  }, []);

  const userId = session?.user?.id;
  useEffect(() => {
    if (!userId) {
      setStaff(null);
      return;
    }
    setStaffLoading(true);
    supabase.from('staff').select('*').eq('id', userId).maybeSingle()
      .then(({ data }) => setStaff(data ?? null))
      .finally(() => setStaffLoading(false));
  }, [userId]);

  // The reception's login expires after LOGIN_LIMIT_MS.
  const limit = LOGIN_LIMIT_MS[staff?.role];
  useEffect(() => {
    if (!userId || !limit) return undefined;
    // logged in before this rule existed: the count starts now
    if (!readStorage(localStorage, loginKey(userId))) writeStorage(localStorage, loginKey(userId), String(Date.now()));
    const check = () => {
      const since = Number(readStorage(localStorage, loginKey(userId)));
      if (since && Date.now() - since > limit) {
        writeStorage(sessionStorage, LOGIN_EXPIRED_KEY, '1');
        // the time is cleared only once the session is gone, so a page
        // closed halfway still finds it expired when opened again
        supabase.auth.signOut({ scope: 'local' }).finally(() => writeStorage(localStorage, loginKey(userId), null));
      }
    };
    check();
    const id = setInterval(check, 60_000);
    // a computer that slept or a tab left in the background checks on return
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', check); };
  }, [userId, limit]);

  const value = {
    session,
    staff,
    loading: session === undefined || staffLoading,
    isAdmin: staff?.role === 'admin',
    // Admin and secretaries: the Financeiro screen (each sees what the database lets them).
    isReception: staff?.role === 'admin' || staff?.role === 'secretaria',
    isSuperAdmin: staff?.role === 'admin' && Boolean(staff?.is_superadmin),
    // Each person silences their own notification sounds.
    setMute: async (prefs) => {
      const next = { mute_whatsapp: staff?.mute_whatsapp ?? false, mute_chat: staff?.mute_chat ?? false, ...prefs };
      const { error } = await supabase.rpc('set_my_notification_prefs', { p_mute_whatsapp: next.mute_whatsapp, p_mute_chat: next.mute_chat });
      if (!error) setStaff((s) => ({ ...s, ...next }));
      return error;
    },
    // Team chat alerts for one group, only for this person.
    setChannelMuted: async (channelId, muted) => {
      const current = staff?.chat_muted_channels ?? [];
      const next = muted ? [...new Set([...current, channelId])] : current.filter((id) => id !== channelId);
      const { error } = await supabase.rpc('set_my_muted_channels', { p_channels: next });
      if (!error) setStaff((s) => ({ ...s, chat_muted_channels: next }));
      return error;
    },
    signIn: async (email, password) => {
      const result = await supabase.auth.signInWithPassword({ email, password });
      const id = result.data?.user?.id;
      if (id) {
        writeStorage(localStorage, loginKey(id), String(Date.now()));
        writeStorage(sessionStorage, LOGIN_EXPIRED_KEY, null);
      }
      return result;
    },
    signOut: () => {
      if (userId) writeStorage(localStorage, loginKey(userId), null);
      return supabase.auth.signOut();
    },
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);
