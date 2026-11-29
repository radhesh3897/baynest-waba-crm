// Service worker: minimal, install-enabling.
// This is a LIVE real-time tool, so we deliberately do NOT cache app code/data
// (no stale bundles). We only cache the app shell as an offline fallback for
// navigations; everything else goes straight to the network.

const CACHE = 'baynest-shell-v1';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.add('/')).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  // Page loads: network-first, fall back to the cached shell when offline.
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match('/')));
  }
  // All other GETs: pass through to the network (always fresh).
});

// ── Web Push: show a notification for new leads ──────────────────────────────
self.addEventListener('push', (e) => {
  let d = { title: 'New lead', body: 'A new lead just came in.', url: '/' };
  try { if (e.data) d = Object.assign(d, e.data.json()); } catch (_) { /* ignore */ }
  e.waitUntil(
    self.registration.showNotification(d.title, {
      body: d.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: d.url || '/' },
      tag: d.tag || 'baynest-lead',
      renotify: d.renotify ?? true,
    })
  );
});

// Tapping a website alert opens the matching enquiry in the signed-in CRM.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || '/', self.location.origin);
  if (target.origin !== self.location.origin) return;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      const existing = clients.find(client => 'focus' in client);
      if (!existing) return self.clients.openWindow(target.href);
      if (target.searchParams.has('websiteEnquiry') && existing.url !== target.href) {
        const opened = await existing.navigate(target.href).catch(() => null);
        return opened?.focus() ?? self.clients.openWindow(target.href);
      }
      return existing.focus();
    })
  );
});
