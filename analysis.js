/* Brain.fm Expansion Pack — beat analysis
 *
 * Shared by the background compactor and the stats page so both derive
 * numbers the same way.
 */

const BFM_MAX_GAP = 90000;          // beats further apart than this count as nothing
const BFM_SESSION_GAP = 20 * 60000; // non-playing longer than this splits sessions

/* Turn a run of heartbeats into totals, sessions and per-track time.
 * Deliberately conservative: any gap wider than MAX_GAP is discarded rather
 * than interpolated, because the number this produces is the whole point of
 * the feature and over-reporting would make it worthless. */
function bfmAnalyze(beats) {
  const out = {
    deepMs: 0,
    pausedMs: 0,
    sessions: [],
    tracks: {},
    states: {}
  };
  if (!Array.isArray(beats) || beats.length < 2) return out;

  const sorted = beats.slice().sort((a, b) => a.t - b.t);
  let cur = null;

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i], b = sorted[i + 1];
    const d = b.t - a.t;
    if (d <= 0 || d > BFM_MAX_GAP) {
      if (cur) { out.sessions.push(cur); cur = null; }
      continue;
    }

    if (a.p && b.p) {
      out.deepMs += d;
      if (a.k) out.tracks[a.k] = (out.tracks[a.k] || 0) + d;
      if (a.m) out.states[a.m] = (out.states[a.m] || 0) + d;

      if (!cur) cur = { start: a.t, end: b.t, deepMs: 0, pausedMs: 0, tracks: {} };
      cur.deepMs += d;
      cur.end = b.t;
      if (a.k) cur.tracks[a.k] = (cur.tracks[a.k] || 0) + d;
    } else {
      out.pausedMs += d;
      if (cur) {
        // Paused time inside a session counts toward that session, but a long
        // enough pause ends it.
        if (b.t - cur.end > BFM_SESSION_GAP) { out.sessions.push(cur); cur = null; }
        else cur.pausedMs += d;
      }
    }
  }
  if (cur) out.sessions.push(cur);

  // A "session" of a few seconds is noise from a stray click, not work.
  out.sessions = out.sessions.filter(s => s.deepMs >= 60000);
  return out;
}

function bfmDayKey(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function bfmFmt(ms) {
  if (!ms || ms < 1000) return '0m';
  const mins = Math.round(ms / 60000);
  if (mins < 60) return mins + 'm';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? h + 'h ' + m + 'm' : h + 'h';
}

if (typeof module !== 'undefined') {
  module.exports = { bfmAnalyze, bfmDayKey, bfmFmt, BFM_MAX_GAP, BFM_SESSION_GAP };
}
