// Web Push subscription helpers for the installed PWA.
// iOS note: push only works from the home-screen-installed app (iOS 16.4+),
// and Notification.requestPermission() must be triggered by a user tap.
import { supabase } from './supabaseClient';

// Public VAPID key (safe to ship in the bundle). The matching PRIVATE key is a
// Supabase Edge Function secret (VAPID_PRIVATE_KEY) used by send-push.
const VAPID_PUBLIC = 'BMR8pDFfApOrO4ln8ovUQX7zMMhb6BU2ZGX10NJkuwvfN-FCf4H4SuKhymenQRyTvkxLBpIyiVO_1-Eu36loqMU';

function urlB64ToUint8Array(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const b = (base64 + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export async function websitePushKey(userId) {
  const { data, error } = await supabase.from('website_push_recipients')
    .select('vapid_public_key').eq('user_id', userId).maybeSingle();
  if (error) throw new Error('Could not check website notification settings.');
  return data?.vapid_public_key ?? null;
}

export async function pushStatus(websiteLeads = false) {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  const sub = reg && (await reg.pushManager.getSubscription());
  if (sub) {
    const { data, error } = await supabase.from('push_subscriptions').select('id')
      .eq('endpoint', sub.endpoint).eq('website_leads', websiteLeads).maybeSingle();
    if (error) throw new Error('Could not check registration for this device.');
    if (data) return 'enabled';
  }
  return Notification.permission === 'granted' ? 'granted' : 'default';
}

// Must be called from a user gesture (button tap).
export async function enablePush(userId, websiteKey) {
  if (!pushSupported()) {
    throw new Error('Push notifications aren’t supported here. On iPhone, first add this app to your Home Screen, then open it and try again.');
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notification permission was not granted.');

  const reg = await navigator.serviceWorker.ready;
  const key = urlB64ToUint8Array(websiteKey || VAPID_PUBLIC);
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    const registeredKey = new Uint8Array(sub.options.applicationServerKey ?? []);
    if (registeredKey.length !== key.length || key.some((byte, i) => byte !== registeredKey[i])) {
      await disablePush();
      sub = null;
    }
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key,
    });
  }
  const j = sub.toJSON();
  const { error } = await supabase.from('push_subscriptions').upsert(
    { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, user_id: userId, website_leads: Boolean(websiteKey) },
    { onConflict: 'endpoint' }
  );
  if (error) throw new Error(error.message);
  return true;
}

export async function disablePush() {
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  const sub = reg && (await reg.pushManager.getSubscription());
  if (sub) {
    const { error } = await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
    if (error) throw new Error('Could not remove this device from notifications.');
    await sub.unsubscribe();
  }
  return true;
}
