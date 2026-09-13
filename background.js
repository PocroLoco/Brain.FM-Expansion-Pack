/* Brain.fm Expansion Pack — background worker
 *
 * Compacts raw heartbeats into daily records. A beat every 30s is roughly
 * 20KB/day of raw JSON, which would run into the storage quota within a year,
 * so anything older than 48h is collapsed into per-day totals and the raw
 * beats are dropped. Recent beats stay raw so today's numbers are live.
 */

importScripts('analysis.js');

const KEY_BEATS = 'bfm_beats';
const KEY_DAYS  = 'bfm_days';
const KEEP_RAW_MS = 48 * 3600 * 1000;

const get = (k) => new Promise(r => chrome.storage.local.get(k, o => r(o[k])));
const set = (obj) => new Promise(r => chrome.storage.local.set(obj, r));

function mergeTracks(a, b) {
  const out = Object.assign({}, a || {});
  Object.keys(b || {}).forEach(k => { out[k] = (out[k] || 0) + b[k]; });
  return out;
}

async function compact() {
  const beats = (await get(KEY_BEATS)) || [];
  if (!beats.length) return;

  const cutoff = Date.now() - KEEP_RAW_MS;
  const old = beats.filter(b => b.t < cutoff);
  const recent = beats.filter(b => b.t >= cutoff);
  if (!old.length) return;

  const days = (await get(KEY_DAYS)) || {};

  const byDay = {};
  old.forEach(b => { const k = bfmDayKey(b.t); (byDay[k] = byDay[k] || []).push(b); });

  Object.keys(byDay).forEach(k => {
    const a = bfmAnalyze(byDay[k]);
    const prev = days[k] || { at: new Date(k).getTime(), deepMs: 0, pausedMs: 0, sessions: [], tracks: {} };
    days[k] = {
      at: prev.at,
      deepMs: prev.deepMs + a.deepMs,
      pausedMs: prev.pausedMs + a.pausedMs,
      sessions: prev.sessions.concat(a.sessions),
      tracks: mergeTracks(prev.tracks, a.tracks)
    };
  });

  await set({ [KEY_BEATS]: recent, [KEY_DAYS]: days });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get('bfm_playlists', (o) => {
    if (!o.bfm_playlists) chrome.storage.local.set({ bfm_playlists: {} });
  });
  chrome.alarms.create('bfm-compact', { periodInMinutes: 60 });
  compact();
});

chrome.runtime.onStartup.addListener(compact);
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'bfm-compact') compact(); });

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg && msg.action === 'compactNow') { compact().then(() => respond({ ok: true })); return true; }
});
