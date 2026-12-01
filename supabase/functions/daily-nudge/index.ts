// Tackle daily nudge. Called every 15 minutes by pg_cron; sends at each subscriber's chosen time (their time zone)
// on the days their weekly rhythm has a theme. Days set to Free, and days taken off this week, get nothing.
// Secrets (Edge Functions → Secrets): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, CRON_SECRET.
// Add ?force=1 to send now (still needs the x-cron-secret header) for testing.
import webpush from 'npm:web-push@3.6.7';
import { createClient } from 'npm:@supabase/supabase-js@2';

const PHRASE: Record<string, string> = {"plan": "planning the week", "client": "deep work", "wrap": "wrapping up", "meetings": "meetings and calls", "side": "your side hustle", "admin": "home and admin", "social": "seeing people", "health": "health and fitness", "learn": "learning and making things", "reset": "resting and resetting", "deep": "deep work", "home": "home and admin", "creative": "learning and making things"};
const DEFAULT_RHYTHM: Record<string, string> = { Mon: 'plan', Tue: 'client', Wed: 'client', Thu: 'wrap', Fri: 'custom', Sat: 'off', Sun: 'off' };
type Day = { key: string; name?: string };

function localParts(tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { day: get('weekday'), mins: (Number(get('hour')) % 24) * 60 + Number(get('minute')) };
}

// The Monday (YYYY-MM-DD) of the person's current week, in their time zone. Off days are saved under it.
const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function mondayOf(tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const d = new Date(Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day'))));
  d.setUTCDate(d.getUTCDate() - Math.max(WD.indexOf(get('weekday')), 0));
  return d.toISOString().slice(0, 10);
}

Deno.serve(async (req) => {
  if (req.headers.get('x-cron-secret') !== Deno.env.get('CRON_SECRET')) return new Response('Unauthorized', { status: 401 });
  const force = new URL(req.url).searchParams.get('force') === '1';

  webpush.setVapidDetails('https://trevco623.github.io/tackle/', Deno.env.get('VAPID_PUBLIC_KEY')!, Deno.env.get('VAPID_PRIVATE_KEY')!);
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const { data: subs, error } = await sb.from('push_subscriptions').select('endpoint, sub, tz, nudge_time, user_id');
  if (error) return new Response(error.message, { status: 500 });

  // Each person's weekly rhythm lives in their saved state.
  const ids = [...new Set((subs ?? []).map((s) => s.user_id))];
  const rhythms: Record<string, Record<string, Day>> = {};
  const offs: Record<string, Record<string, string[]>> = {};
  if (ids.length) {
    const { data: states } = await sb.from('tackle_state').select('user_id, rhythm:state->rhythm, off:state->off').in('user_id', ids);
    for (const r of states ?? []) {
      if (r.rhythm) rhythms[r.user_id] = r.rhythm as Record<string, Day>;
      if (r.off) offs[r.user_id] = r.off as Record<string, string[]>;
    }
  }

  let sent = 0, removed = 0;
  for (const s of subs ?? []) {
    const { day, mins } = localParts(s.tz || 'America/New_York');
    const [h, m] = String(s.nudge_time || '08:30').split(':').map(Number);
    const due = h * 60 + m;
    const RETIRED: Record<string, string> = { own: 'website and personal projects', job: 'your day job', second: 'your second job', family: 'family time', money: 'money matters' };
    const theme: Day = rhythms[s.user_id]?.[day] ?? (day === 'Fri' ? { key: 'custom', name: 'Website & Personal' } : { key: DEFAULT_RHYTHM[day] });
    const tookOff = (offs[s.user_id]?.[mondayOf(s.tz || 'America/New_York')] ?? []).includes(day);
    const on = theme.key !== 'off' && !tookOff;
    // Fire in the 15-minute window that starts at the chosen time (cron runs at :00, :15, :30, :45).
    if (!force && (!on || mins < due || mins >= due + 15)) continue;
    const phrase = theme.key === 'custom' ? (theme.name || '').toLowerCase() : PHRASE[theme.key] ?? RETIRED[theme.key];
    const payload = JSON.stringify({
      title: 'What do you want to tackle today?',
      body: on && phrase ? `Today is for ${phrase}.` : 'Today is a free day.',
      url: './#today',
    });
    try {
      await webpush.sendNotification(s.sub, payload, { TTL: 60 * 60 * 4 });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) { await sb.from('push_subscriptions').delete().eq('endpoint', s.endpoint); removed++; }
    }
  }
  return Response.json({ sent, removed });
});
