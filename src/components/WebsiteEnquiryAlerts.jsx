import { useEffect, useState } from 'react';
import { IconX } from '../icons';
import { supabase } from '../supabaseClient';
import LeadDetailModal from './LeadDetailModal';

const alertLabel = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata',
});

export default function WebsiteEnquiryAlerts({ userId, onOpenChat }) {
  const storageKey = `website-enquiry-alerts-seen:${userId}`;
  const [alerts, setAlerts] = useState([]);
  const [seen, setSeen] = useState(() => {
    try {
      const ids = JSON.parse(localStorage.getItem(storageKey));
      return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
    } catch {
      return [];
    }
  });
  const [openContact, setOpenContact] = useState(null);

  useEffect(() => {
    let active = true;
    let request = 0;

    async function refresh() {
      const current = ++request;
      const { data, error } = await supabase.from('website_enquiry_alerts')
        .select('enquiry_id, contact_id, created_at')
        .order('created_at', { ascending: false })
        .order('enquiry_id', { ascending: false })
        .limit(50);
      if (active && current === request && !error) setAlerts(data);
    }

    const channel = supabase.channel('website-enquiry-alerts')
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'website_enquiry_alerts',
      }, refresh)
      .subscribe(status => { if (status === 'SUBSCRIBED') refresh(); });
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
      supabase.removeChannel(channel);
    };
  }, []);

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(seen)); } catch { /* Keep this session's dismissal. */ }
  }, [storageKey, seen]);

  useEffect(() => {
    const url = new URL(window.location.href);
    const reference = url.searchParams.get('websiteEnquiry');
    if (!reference) return;
    let active = true;
    supabase.from('website_enquiry_alerts').select('enquiry_id, contact_id')
      .eq('enquiry_id', reference).maybeSingle().then(({ data, error }) => {
        if (!active || error) return;
        url.searchParams.delete('websiteEnquiry');
        window.history.replaceState(window.history.state, '', url);
        if (!data) return;
        setOpenContact(data.contact_id);
        setSeen(ids => [data.enquiry_id, ...ids.filter(id => id !== data.enquiry_id)].slice(0, 100));
      });
    return () => { active = false; };
  }, []);

  const alert = alerts.find(row => !seen.includes(row.enquiry_id));

  function markSeen() {
    setSeen(ids => [alert.enquiry_id, ...ids].slice(0, 100));
  }

  return (
    <>
      {alert && (
        <aside aria-label="Website enquiry notification" style={{
          display: 'flex', alignItems: 'center', gap: 10, padding: '6px 12px',
          background: '#EAF6E4', borderBottom: '1px solid rgba(27,76,94,.12)', flexShrink: 0,
        }}>
          <div role="status" style={{ flex: 1, color: 'var(--brand-primary-dark)' }}>
            <strong style={{ fontSize: 13 }}>New website enquiry</strong>
            <div style={{ fontSize: 11.5, marginTop: 2 }}>
              {alertLabel.format(new Date(alert.created_at))} IST
            </div>
          </div>
          <button type="button" onClick={() => { setOpenContact(alert.contact_id); markSeen(); }} style={{
            padding: '0 10px', minHeight: 44, background: 'transparent', border: 0, cursor: 'pointer',
            color: 'var(--brand-primary-dark)', font: 'inherit', fontSize: 13, fontWeight: 800,
          }}>View lead</button>
          <button type="button" onClick={markSeen} aria-label="Dismiss website enquiry alert" style={{
            display: 'grid', placeItems: 'center', width: 44, height: 44, padding: 0,
            background: 'transparent', border: 0, cursor: 'pointer', color: 'var(--brand-primary-dark)',
          }}><IconX /></button>
        </aside>
      )}
      {openContact && (
        <LeadDetailModal contactId={openContact} onClose={() => setOpenContact(null)}
          onOpenChat={id => { setOpenContact(null); onOpenChat(id); }} />
      )}
    </>
  );
}
