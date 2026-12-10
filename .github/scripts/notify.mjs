// Sends the current episode list to the backend /notify endpoint, one batch at a time.
import { readFileSync } from 'node:fs';
const url = (process.env.NOTIFY_URL || '').trim().replace(/\/+$/, '');
const token = (process.env.NOTIFY_TOKEN || '').trim();
if (!url || !token) { console.log('NOTIFY_URL / NOTIFY_TOKEN secrets are not set. Notifications are not configured, skipping.'); process.exit(0); }
const raw = JSON.parse(readFileSync('episodes.json', 'utf8'));
const episodes = (Array.isArray(raw) ? raw : raw.episodes || []).map((e) => ({ id: e.id, date: e.date }));
const force = process.env.FORCE === 'true';
let cursor = 0, sent = 0;
for (let i = 0; i < 1000; i++) {
  const res = await fetch(url + '/notify', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ episodes, cursor, force })
  });
  const text = await res.text();
  if (!res.ok) { console.error('Backend answered ' + res.status + ': ' + text); process.exit(1); }
  const j = JSON.parse(text);
  if (j.note) console.log(j.note);
  sent += j.sent || 0;
  console.log('batch ' + (i + 1) + ': sent ' + (j.sent || 0) + ', gone ' + (j.gone || 0) + ', failed ' + (j.failed || 0));
  if (j.next == null) break;
  cursor = j.next;
}
console.log('Done. Notifications delivered to the push services: ' + sent);
