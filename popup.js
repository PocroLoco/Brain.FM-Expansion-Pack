/* Brain.fm Expansion Pack — popup dashboard */

const KEY_BEATS = 'bfm_beats';
const KEY_DAYS  = 'bfm_days';

let currentRange = 'day';
let rawBeats = [];
let dayRecords = {};

const el = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const get = (k) => new Promise(r => chrome.storage.local.get(k, o => r(o[k])));

function rangeStart(range) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  if (range === 'day') return d.getTime();
  if (range === 'week') { d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); }
  if (range === 'month') { d.setDate(1); return d.getTime(); }
  if (range === 'year') { d.setMonth(0, 1); return d.getTime(); }
  return 0;
}

function mergeTracks(a, b) {
  const out = Object.assign({}, a || {});
  Object.keys(b || {}).forEach(k => { out[k] = (out[k] || 0) + b[k]; });
  return out;
}

/* Compacted day records plus the still-raw recent beats, so today is live
 * rather than waiting for the hourly compaction to run. */
function collect(range) {
  const from = rangeStart(range);
  const days = {};

  Object.keys(dayRecords).forEach(k => {
    const rec = dayRecords[k];
    if (rec.at >= from) days[k] = JSON.parse(JSON.stringify(rec));
  });

  const byDay = {};
  rawBeats.filter(b => b.t >= from).forEach(b => {
    const k = bfmDayKey(b.t);
    (byDay[k] = byDay[k] || []).push(b);
  });

  Object.keys(byDay).forEach(k => {
    const a = bfmAnalyze(byDay[k]);
    const base = days[k] || { at: new Date(k).getTime(), deepMs: 0, pausedMs: 0, sessions: [], tracks: {} };
    days[k] = {
      at: base.at,
      deepMs: base.deepMs + a.deepMs,
      pausedMs: base.pausedMs + a.pausedMs,
      sessions: base.sessions.concat(a.sessions),
      tracks: mergeTracks(base.tracks, a.tracks)
    };
  });

  const totals = { deepMs: 0, pausedMs: 0, sessions: [], tracks: {} };
  Object.keys(days).forEach(k => {
    totals.deepMs += days[k].deepMs;
    totals.pausedMs += days[k].pausedMs;
    totals.sessions = totals.sessions.concat(days[k].sessions);
    totals.tracks = mergeTracks(totals.tracks, days[k].tracks);
  });
  totals.sessions.sort((a, b) => b.start - a.start);

  return { days, totals };
}

function buildChart(days) {
  const keys = [];
  if (currentRange === 'year') {
    for (let m = 0; m <= new Date().getMonth(); m++) {
      keys.push({ label: new Date(2000, m, 1).toLocaleString(undefined, { month: 'narrow' }), month: m });
    }
  } else if (currentRange === 'all') {
    const all = Object.keys(days).sort();
    if (all.length < 2) return '';
    all.forEach(k => keys.push({ label: '', key: k }));
  } else {
    const span = currentRange === 'week' ? 7 : new Date().getDate();
    const start = rangeStart(currentRange);
    for (let i = 0; i < span; i++) {
      const d = new Date(start); d.setDate(d.getDate() + i);
      if (d.getTime() > Date.now()) break;
      keys.push({
        label: currentRange === 'week'
          ? d.toLocaleString(undefined, { weekday: 'narrow' })
          : String(d.getDate()),
        key: bfmDayKey(d.getTime())
      });
    }
  }
  if (!keys.length) return '';

  const vals = keys.map(k => {
    if (k.month !== undefined) {
      let deep = 0, paused = 0;
      Object.keys(days).forEach(dk => {
        if (new Date(dk).getMonth() === k.month) { deep += days[dk].deepMs; paused += days[dk].pausedMs; }
      });
      return { deep, paused };
    }
    const rec = days[k.key];
    return { deep: rec ? rec.deepMs : 0, paused: rec ? rec.pausedMs : 0 };
  });

  const max = Math.max(1, ...vals.map(v => v.deep + v.paused));
  return `<section>
    <h2>${currentRange === 'year' ? 'By month' : 'By day'}</h2>
    <div class="chart">
      ${vals.map(v => {
        if (!v.deep && !v.paused) return '<div class="col"><div class="bar empty"></div></div>';
        return `<div class="col" title="${bfmFmt(v.deep)} deep · ${bfmFmt(v.paused)} paused">
          ${v.paused ? `<div class="bar pause" style="height:${Math.round(100 * v.paused / max)}%"></div>` : ''}
          <div class="bar" style="height:${Math.round(100 * v.deep / max)}%"></div>
        </div>`;
      }).join('')}
    </div>
    <div class="axis">${keys.map(k => `<span>${esc(k.label)}</span>`).join('')}</div>
  </section>`;
}

function render() {
  const { days, totals } = collect(currentRange);
  const sessions = totals.sessions;

  if (!sessions.length && !totals.deepMs) {
    el('content').innerHTML = `
      <div class="empty-state">
        <strong>Nothing recorded in this range yet.</strong>
        Open Brain.fm and press play — tracking starts on its own.
      </div>`;
    return;
  }

  const longest = sessions.reduce((m, s) => Math.max(m, s.deepMs), 0);
  const avg = sessions.length ? totals.deepMs / sessions.length : 0;
  const span = totals.deepMs + totals.pausedMs;
  const ratio = span ? Math.round(100 * totals.deepMs / span) : 0;

  let html = `
    <div class="headline">
      <div class="stat primary">
        <div class="k">Deep work</div><div class="v">${bfmFmt(totals.deepMs)}</div>
        <div class="sub">music playing</div>
      </div>
      <div class="stat secondary">
        <div class="k">Paused</div><div class="v">${bfmFmt(totals.pausedMs)}</div>
        <div class="sub">tab open, stopped</div>
      </div>
      <div class="stat">
        <div class="k">Sessions</div><div class="v">${sessions.length}</div>
        <div class="sub">avg ${bfmFmt(avg)} · best ${bfmFmt(longest)}</div>
      </div>
      <div class="stat">
        <div class="k">Focus ratio</div><div class="v">${ratio}%</div>
        <div class="sub">playing vs. paused</div>
      </div>
    </div>`;

  html += buildChart(days);

  const ranked = Object.entries(totals.tracks).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const top = ranked.length ? ranked[0][1] : 1;

  html += `<div class="cols">
    <section>
      <h2>Sessions</h2>
      <table>
        <thead><tr><th>Started</th><th>Deep</th><th>Paused</th><th>Tracks</th></tr></thead>
        <tbody>
          ${sessions.slice(0, 40).map(s => {
            const d = new Date(s.start);
            const when = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' +
                         d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
            const names = Object.keys(s.tracks || {});
            return `<tr>
              <td class="num">${esc(when)}</td>
              <td class="num deep">${bfmFmt(s.deepMs)}</td>
              <td class="num pause">${s.pausedMs ? bfmFmt(s.pausedMs) : '—'}</td>
              <td class="trunc">${names.length ? esc(names.slice(0, 2).join(', ')) + (names.length > 2 ? ` +${names.length - 2}` : '') : '—'}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </section>
    <section>
      <h2>Most played</h2>
      ${ranked.length ? ranked.map(([name, ms], i) => `
        <div class="rank">
          <span class="n">${String(i + 1).padStart(2, '0')}</span>
          <span class="name" title="${esc(name)}">${esc(name)}</span>
          <span class="meter"><span class="fill" style="width:${Math.round(100 * ms / top)}%"></span></span>
          <span class="t">${bfmFmt(ms)}</span>
        </div>`).join('') : '<div class="note">No track data in this range.</div>'}
    </section>
  </div>`;

  html += `<section><div class="note">
    <strong>Paused vs. break.</strong> Anything with the tab open and music stopped counts as paused.
    Brain.fm's break timer isn't split out yet — each heartbeat records the mental state, so if a break
    switches state it will separate out on its own once there's data to confirm it.
  </div></section>`;

  el('content').innerHTML = html;
}

function download(name, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

el('export').addEventListener('click', () => {
  const { days, totals } = collect(currentRange);
  download('brainfm-deepwork-' + currentRange + '.json',
    JSON.stringify({ range: currentRange, exportedAt: new Date().toISOString(), totals, days }, null, 2),
    'application/json');
});

el('csv').addEventListener('click', () => {
  const { totals } = collect(currentRange);
  const rows = [['started', 'ended', 'deep_minutes', 'paused_minutes', 'tracks']];
  totals.sessions.forEach(s => rows.push([
    new Date(s.start).toISOString(), new Date(s.end).toISOString(),
    Math.round(s.deepMs / 60000), Math.round(s.pausedMs / 60000),
    Object.keys(s.tracks || {}).join(' | ')
  ]));
  download('brainfm-sessions-' + currentRange + '.csv',
    rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n'), 'text/csv');
});

el('clear').addEventListener('click', () => {
  if (!confirm('Delete all recorded session history? This cannot be undone.')) return;
  chrome.storage.local.remove([KEY_BEATS, KEY_DAYS], () => {
    rawBeats = []; dayRecords = {};
    render();
  });
});

el('ranges').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-range]');
  if (!btn) return;
  currentRange = btn.dataset.range;
  [...el('ranges').querySelectorAll('button')].forEach(b =>
    b.setAttribute('aria-pressed', String(b === btn)));
  render();
});

(async function init() {
  rawBeats = (await get(KEY_BEATS)) || [];
  dayRecords = (await get(KEY_DAYS)) || {};
  render();

  // Show whether a session is being recorded right now.
  const last = rawBeats.length ? rawBeats[rawBeats.length - 1] : null;
  if (last && Date.now() - last.t < 90000) {
    el('live').textContent = last.p ? '● recording' : '○ paused';
    el('live').style.color = last.p ? '#f0a13c' : '#5b7c99';
  }
})();
