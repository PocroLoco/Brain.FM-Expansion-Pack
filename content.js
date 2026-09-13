/* Playlists for Brain.fm — content script
 * Runs inside the Brain.fm tab. Owns all playback state, because the
 * popup closes the moment you click away and a playlist has to outlive that.
 *
 * Playback rule: never touch the <audio> element to change tracks. Brain.fm
 * is a React app whose now-playing bar and countdown read from its own store.
 * Driving the media element directly moves the audio without moving that
 * store, which desyncs the UI. Only ever trigger the app's own controls,
 * then verify the app agrees before continuing.
 */

(() => {
  if (window.__bfmPlaylistsLoaded) return;
  window.__bfmPlaylistsLoaded = true;

  // ---------------------------------------------------------------- state

  const STORE = {
    playlists: 'bfm_playlists',
    active:    'bfm_active',
    settings:  'bfm_settings',
    library:   'bfm_library'
  };

  const defaults = {
    advanceMode: 'ended',
    minutes: 45,
    panelOpen: true,
    panelPos: { right: 20, top: 90 }
  };

  let playlists = {};
  let active = null;
  let settings = { ...defaults };

  // 'idle' | 'loading' | 'playing' | 'desync'
  let syncState = 'idle';
  let syncNote = '';

  let isDragging = false;   // suppresses re-render mid-gesture
  let selectedPlaylistId = null;
  let panelView = 'playlist';   // 'playlist' | 'stats'
  let statsCache = null;

  // Rolling buffer of the app's own track-shaped API calls, fed by the
  // MAIN-world interceptor.
  const apiLog = [];
  const API_LOG_MAX = 60;

  // Whole track objects harvested from live serving responses, keyed by id.
  // A playlist is replayed from these, so they must be the app's own payloads
  // rather than anything we construct.
  let library = {};
  let trackShapeSample = null;

  const QUEUE_KEY = '__bfm_playlist_queue';

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d) return;

    if (d.__tag === 'BFM_API_LOG' && d.entry) {
      apiLog.push(d.entry);
      if (apiLog.length > API_LOG_MAX) apiLog.shift();
      return;
    }

    if (d.__tag === 'BFM_TRACKS' && Array.isArray(d.tracks)) {
      let added = 0;
      for (const t of d.tracks) {
        if (t && t.id && !library[t.id]) { library[t.id] = t.track; added++; }
      }
      if (d.fullShapeSample && d.fullShapeSample.length && !trackShapeSample) {
        trackShapeSample = d.fullShapeSample[0];
      }
      if (added) {
        save(STORE.library, library);
        render();
      }
      return;
    }

    if (d.__tag === 'BFM_REPLAY_DONE') {
      if (d.count) render();
      return;
    }

    if (d.__tag === 'BFM_REWROTE') {
      rewrites.push({ pool: d.pool, replaced: d.replaced, served: d.served, at: d.at });
      if (rewrites.length > 10) rewrites.shift();
      render();
      return;
    }

    if (d.__tag === 'BFM_SERVED_LIST') {
      servedLists.push({ url: d.url, names: d.names, ids: d.ids, at: d.at });
      if (servedLists.length > 20) servedLists.shift();
      render();
      return;
    }

    if (d.__tag === 'BFM_PLAYED') {
      playedList.push({ title: d.title, at: d.at });
      if (playedList.length > 40) playedList.shift();
      render();
      return;
    }

    if (d.__tag === 'BFM_SERVING_REQUESTED') {
      servedLists.push({ url: d.url, names: null, ids: null, at: d.at, requestOnly: true });
      if (servedLists.length > 20) servedLists.shift();
      return;
    }

    if (d.__tag === 'BFM_HANDLERS' && Array.isArray(d.actions)) {
      nativeActions = d.actions;
      return;
    }

    if (d.__tag === 'BFM_NOWPLAYING') render();
  });

  /* Match the app's current title back to a harvested payload. */
  function libraryMatch(title) {
    const n = norm(title);
    for (const id of Object.keys(library)) {
      if (norm(library[id] && library[id].name) === n) return library[id];
    }
    return null;
  }

  const load = (key) => new Promise(r => chrome.storage.local.get(key, o => r(o[key])));
  const save = (key, val) => chrome.storage.local.set({ [key]: val });
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

  // ------------------------------------------------------- track detection

  function fromMediaSession() {
    const m = navigator.mediaSession?.metadata;
    if (!m?.title) return null;
    return { title: m.title, subtitle: m.artist || m.album || '', source: 'mediaSession' };
  }

  function fromDocumentTitle() {
    const t = document.title || '';
    const cleaned = t.replace(/\s*[|\-\u2013\u2014]\s*Brain\.?fm\s*$/i, '')
                     .replace(/^\s*Brain\.?fm\s*[|\-\u2013\u2014]\s*/i, '')
                     .trim();
    if (!cleaned || /^brain\.?fm$/i.test(cleaned)) return null;
    return { title: cleaned, subtitle: '', source: 'documentTitle' };
  }

  const TITLE_SELECTORS = [
    '[data-testid*="track" i][data-testid*="title" i]',
    '[class*="NowPlaying" i] [class*="title" i]',
    '[class*="nowPlaying" i] [class*="title" i]',
    '[class*="player" i] [class*="trackTitle" i]',
    '[class*="player" i] [class*="track-title" i]',
    '[aria-label*="now playing" i]',
    '[class*="currentTrack" i]'
  ];

  function fromDom() {
    for (const sel of TITLE_SELECTORS) {
      const el = document.querySelector(sel);
      const text = el?.textContent?.trim();
      if (text && text.length < 120) return { title: text, subtitle: '', source: 'dom:' + sel };
    }
    return null;
  }

  function fromAudioSrc() {
    const a = getAudio();
    const src = a?.currentSrc || a?.src;
    if (!src || src.startsWith('blob:')) return null;
    try {
      const seg = new URL(src).pathname.split('/').filter(Boolean).pop() || '';
      const base = seg.replace(/\.(mp3|aac|ogg|wav|m3u8)$/i, '');
      if (!base || /^[a-f0-9]{8,}$/i.test(base)) return null;
      const title = base.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim();
      return { title, subtitle: '', source: 'audioSrc' };
    } catch { return null; }
  }

  /* Reads what the app itself believes is playing. Deliberately excludes
   * audioSrc: the stream can be the new track while the UI still shows the
   * old one, which is the exact desync we're trying to catch. */
  function appNowPlaying() {
    return fromMediaSession() || fromDom() || fromDocumentTitle();
  }

  function detectTrack() {
    const found = appNowPlaying() || fromAudioSrc();
    if (!found) return null;
    return { ...found, url: location.href, id: norm(found.title) + '::' + location.pathname };
  }

  /* Everything that might later serve as a stable handle on this track.
   * Artwork and stream URLs very often embed the track id, which is what a
   * deep link would need. */
  function captureIdentity() {
    const m = navigator.mediaSession && navigator.mediaSession.metadata;
    const a = getAudio();
    const idAttrs = [];
    document.querySelectorAll('[data-track-id],[data-trackid],[data-id],[data-testid]')
      .forEach(el => {
        if (idAttrs.length >= 12 || el.closest('#bfm-playlists-host')) return;
        for (const at of ['data-track-id', 'data-trackid', 'data-id', 'data-testid']) {
          const v = el.getAttribute(at);
          if (v) idAttrs.push({ attr: at, value: String(v).slice(0, 60) });
        }
      });

    return {
      capturedUrl: location.href,
      pathname: location.pathname,
      search: location.search,
      artwork: (m && m.artwork && m.artwork[0] && m.artwork[0].src) || null,
      audioSrc: ((a && (a.currentSrc || a.src)) || '').slice(0, 300) || null,
      idAttrs
    };
  }

  function getAudio() {
    const els = [...document.querySelectorAll('audio, video')];
    return els.find(e => !e.paused && e.currentTime > 0) || els[0] || null;
  }

  // ------------------------------------------------------------- playback

  // ------------------------------------------------- native transport bridge

  let nativeActions = [];
  let servedLists = [];   // what each serving offered
  let playedList = [];    // what actually played
  let rewrites = [];

  function invokeNative(action) {
    try { window.postMessage({ __tag: 'BFM_INVOKE', action }, '*'); } catch {}
  }

  /* Fallback for when the app never registered a media handler. Only ever
   * used to press play, and only while audio is actually paused, so it can't
   * accidentally toggle playback off. */
  function clickPlayButton() {
    const sels = [
      '[data-testid*="play" i]',
      'button[aria-label*="play" i]',
      'button[title*="play" i]',
      '[role="button"][aria-label*="play" i]'
    ];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.closest('#bfm-playlists-host')) continue;
        const label = norm(el.getAttribute('aria-label') || el.getAttribute('title') || '');
        if (/pause|playlist/.test(label)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue;
        const opts = { bubbles: true, cancelable: true, view: window, buttons: 1 };
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          const Ctor = type.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
          try { el.dispatchEvent(new Ctor(type, opts)); } catch {}
        }
        return true;
      }
    }
    return false;
  }

  function isPlaying() {
    const a = getAudio();
    return !!(a && !a.paused && a.currentTime > 0);
  }

  /* Press play after the arming reload. Retried because the app needs a
   * moment to mount its player and register handlers, and neither is ready
   * the instant the content script runs. */
  async function autostart() {
    for (let i = 0; i < 14; i++) {
      if (isPlaying()) return true;
      invokeNative('play');
      if (i > 1) clickPlayButton();
      await sleep(600);
    }
    return false;
  }

  /* Hand the playlist to the interceptor and force the app to ask for a new
   * serving. A reload is deliberate, not lazy: the app buffers a whole batch
   * of tracks from one /servings/new call and skipping between them makes no
   * further requests, so there is no in-page moment at which a swap would
   * take effect. Reloading guarantees a fresh fetch we can answer. */
  function armQueue(tracks) {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify({
        tracks,
        cursor: 0,
        armedAt: Date.now()
      }));
      return true;
    } catch {
      return false;
    }
  }

  function disarmQueue() {
    try {
      localStorage.removeItem(QUEUE_KEY);
      localStorage.removeItem('__bfm_autostart');
      localStorage.removeItem('__bfm_intercept_on');
    } catch {}
  }

  /* Resolve a playlist entry to a real payload from the library. */
  function payloadFor(entry) {
    if (entry.trackId && library[entry.trackId]) return library[entry.trackId];
    return libraryMatch(entry.title);
  }

  // -------------------------------------------------------- playlist engine

  function activePlaylist() {
    return active ? playlists[active.playlistId] : null;
  }

  /* Start a playlist.
   *
   * The pools that feed the player are fetched once at page load and then
   * live in memory — skipping fires no requests at all. So there is no way to
   * swap them in place: the page has to reload so the fetches happen again
   * with rewriting armed. The reload is inherent to how the app works, not a
   * shortcut. */
  async function startPlaylist(playlistId) {
    const pl = playlists[playlistId];
    if (!pl || !pl.tracks.length) return;

    const payloads = [];
    const missing = [];
    for (const entry of pl.tracks) {
      const p = payloadFor(entry);
      if (p) payloads.push(p); else missing.push(entry.title);
    }

    if (!payloads.length) {
      syncState = 'desync';
      syncNote = Object.keys(library).length === 0
        ? 'No tracks captured from Brain.fm yet. Refresh this page \u2014 the track pools only load on page load, so playing more songs will not help.'
        : 'Captured ' + Object.keys(library).length + ' tracks, but none match this playlist. Refresh, then re-add the tracks.';
      render();
      return;
    }

    if (!armQueue(payloads)) {
      syncState = 'desync';
      syncNote = 'Could not hand the playlist to the page.';
      render();
      return;
    }

    try {
      localStorage.setItem('__bfm_intercept_on', '1');
      localStorage.setItem('__bfm_autostart', '1');
    } catch {}

    active = { playlistId, index: 0, count: payloads.length };
    await save(STORE.active, active);

    if (missing.length) toast('Skipping ' + missing.length + ' without payloads');
    toast('Reloading to load playlist\u2026');
    setTimeout(() => location.reload(), 500);
  }

  async function stopPlaylist() {
    disarmQueue();
    active = null;
    syncState = 'idle';
    syncNote = '';
    await save(STORE.active, null);
    render();
    toast('Playlist stopped \u2014 refresh for normal mix');
  }

  // ------------------------------------------------------------- playlists

  async function addCurrentTrack(playlistId) {
    const track = detectTrack();
    if (!track) { toast('Can\u2019t read the current track \u2014 try Diagnostics'); return; }
    const pl = playlists[playlistId];
    if (!pl) return;
    if (pl.tracks.some(t => t.id === track.id)) { toast('Already in this playlist'); return; }
    const payload = libraryMatch(track.title);
    track.trackId = payload ? payload.id : null;
    track.identity = captureIdentity();
    pl.tracks.push(track);
    if (!payload) toast('Added, but no payload captured yet');
    await save(STORE.playlists, playlists);
    toast('Added ' + track.title);
    render();
  }

  async function createPlaylist(name) {
    const id = 'pl_' + Date.now().toString(36);
    playlists[id] = { id, name: name || 'New playlist', tracks: [] };
    await save(STORE.playlists, playlists);
    render();
    return id;
  }

  async function removeTrack(playlistId, index) {
    playlists[playlistId].tracks.splice(index, 1);
    if (active && active.playlistId === playlistId && index < active.index) {
      active.index--;
      await save(STORE.active, active);
    }
    await save(STORE.playlists, playlists);
    render();
  }

  async function deletePlaylist(playlistId) {
    delete playlists[playlistId];
    if (active && active.playlistId === playlistId) await stopPlaylist();
    await save(STORE.playlists, playlists);
    render();
  }

  /* Move a track to a new position, keeping the active index pointing at the
   * same song rather than the same slot. */
  async function reorderTrack(playlistId, from, to) {
    const t = playlists[playlistId] && playlists[playlistId].tracks;
    if (!t) return;
    if (from === to || from < 0 || to < 0 || from >= t.length || to >= t.length) { render(); return; }

    const playingTrack = (active && active.playlistId === playlistId) ? t[active.index] : null;
    const moved = t.splice(from, 1)[0];
    t.splice(to, 0, moved);

    if (playingTrack) {
      const newIndex = t.indexOf(playingTrack);
      if (newIndex !== -1 && newIndex !== active.index) {
        active.index = newIndex;
        await save(STORE.active, active);
      }
    }
    await save(STORE.playlists, playlists);
    render();
  }

  /* The one question that matters: when the player changes track, was that
   * track ever offered by a serving response? If not, servings do not drive
   * playback and nothing built on rewriting them can work. */
  function buildTrace() {
    // Which pool offered each track matters as much as whether one did: if
    // every matched play comes from a single endpoint, that endpoint is the
    // one the player actually draws from.
    const offeredBy = new Map();
    servedLists.forEach(s => {
      if (!s.names) return;
      const label = poolLabel(s.url);
      s.names.forEach(n => {
        const k = norm(n);
        if (!offeredBy.has(k)) offeredBy.set(k, new Set());
        offeredBy.get(k).add(label);
      });
    });

    const timeline = []
      .concat(servedLists.map(s => ({
        kind: s.requestOnly ? 'serving-requested' : 'serving-response',
        at: s.at,
        pool: poolLabel(s.url),
        url: s.url,
        count: s.names ? s.names.length : null
      })))
      .concat(playedList.map(p => {
        const pools = offeredBy.get(norm(p.title));
        return {
          kind: 'played',
          at: p.at,
          title: p.title,
          offeredBy: pools ? [...pools] : []
        };
      }))
      // Every network call in the window, not just servings. If a skip fires
      // no request at all, the queue is entirely in memory and no amount of
      // response rewriting will reach it.
      .concat(apiLog
        .filter(e => e.via === 'fetch' || e.via === 'xhr')
        .map(e => ({ kind: 'request', at: e.at, method: e.method, url: e.url, status: e.status })))
      .sort((a, b) => a.at - b.at);

    const plays = timeline.filter(t => t.kind === 'played');
    const matched = plays.filter(t => t.offeredBy.length).length;

    // How many network calls happened between the first and last track change?
    const firstPlay = plays.length ? plays[0].at : 0;
    const lastPlay = plays.length ? plays[plays.length - 1].at : 0;
    const callsDuringPlayback = timeline.filter(t =>
      t.kind === 'request' && t.at > firstPlay && t.at <= lastPlay).length;

    const poolTally = {};
    plays.forEach(p => p.offeredBy.forEach(pool => {
      poolTally[pool] = (poolTally[pool] || 0) + 1;
    }));

    return {
      capturedAt: new Date().toISOString(),
      url: location.href,
      verdict: !plays.length
        ? 'No track changes recorded yet.'
        : matched + ' of ' + plays.length + ' played tracks appeared in a pool.',
      whichPoolsSuppliedPlays: poolTally,
      networkCallsBetweenFirstAndLastTrackChange: callsDuringPlayback,
      readIfZeroCalls: callsDuringPlayback === 0
        ? 'No requests fired while skipping — the queue lives entirely in memory.'
        : 'Requests did fire while skipping; inspect them below.',
      playsRecorded: plays.length,
      pools: servedLists.filter(s => !s.requestOnly)
        .map(s => ({ pool: poolLabel(s.url), count: s.names.length, url: s.url })),
      unmatchedPlays: plays.filter(p => !p.offeredBy.length).map(p => p.title),
      timeline
    };
  }

  function poolLabel(url) {
    const u = String(url || '');
    if (/servings\/favorites/i.test(u)) return 'favorites';
    if (/servings\/recent/i.test(u)) return 'recent';
    if (/servings\/new/i.test(u)) return 'new';
    return u.slice(0, 60);
  }

  /* Today's deep work, read straight from the beat log so the panel and the
   * dashboard can never disagree. */
  async function refreshToday(panel) {
    const node = panel.querySelector('#todayDeep');
    if (!node) return;
    try {
      const beats = (await load('bfm_beats')) || [];
      const start = new Date(); start.setHours(0, 0, 0, 0);
      const today = beats.filter(b => b.t >= start.getTime()).sort((a, b) => a.t - b.t);

      let deep = 0;
      for (let i = 0; i < today.length - 1; i++) {
        const d = today[i + 1].t - today[i].t;
        if (d > 0 && d <= 90000 && today[i].p && today[i + 1].p) deep += d;
      }

      const mins = Math.round(deep / 60000);
      node.textContent = mins < 60 ? mins + 'm'
        : Math.floor(mins / 60) + 'h' + (mins % 60 ? ' ' + (mins % 60) + 'm' : '');
    } catch {
      node.textContent = '\u2014';
    }
  }

  /* Compact history for the in-page panel. Same beat log the popup reads, so
   * the two can never disagree. */
  async function computeStats() {
    const beats = (await load('bfm_beats')) || [];
    const days = (await load('bfm_days')) || {};

    const windowStart = (kind) => {
      const d = new Date(); d.setHours(0, 0, 0, 0);
      if (kind === 'day') return d.getTime();
      if (kind === 'week') { d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); }
      d.setDate(1); return d.getTime();
    };

    const sum = (from) => {
      let deep = 0, paused = 0;
      Object.keys(days).forEach(k => {
        if (days[k].at >= from) { deep += days[k].deepMs; paused += days[k].pausedMs; }
      });
      const recent = beats.filter(b => b.t >= from).sort((a, b) => a.t - b.t);
      for (let i = 0; i < recent.length - 1; i++) {
        const d = recent[i + 1].t - recent[i].t;
        if (d <= 0 || d > 90000) continue;
        if (recent[i].p && recent[i + 1].p) deep += d; else paused += d;
      }
      return { deep, paused };
    };

    // Sessions and tracks from the raw tail, which covers the last 48h.
    const tail = beats.slice().sort((a, b) => a.t - b.t);
    const sessions = [];
    const tracks = {};
    let cur = null;
    for (let i = 0; i < tail.length - 1; i++) {
      const a = tail[i], b = tail[i + 1];
      const d = b.t - a.t;
      if (d <= 0 || d > 90000) { if (cur) { sessions.push(cur); cur = null; } continue; }
      if (a.p && b.p) {
        if (a.k) tracks[a.k] = (tracks[a.k] || 0) + d;
        if (!cur) cur = { start: a.t, end: b.t, deepMs: 0 };
        cur.deepMs += d; cur.end = b.t;
      } else if (cur && b.t - cur.end > 20 * 60000) { sessions.push(cur); cur = null; }
    }
    if (cur) sessions.push(cur);

    Object.keys(days).forEach(k => {
      Object.keys(days[k].tracks || {}).forEach(n => {
        tracks[n] = (tracks[n] || 0) + days[k].tracks[n];
      });
    });

    return {
      day: sum(windowStart('day')),
      week: sum(windowStart('week')),
      month: sum(windowStart('month')),
      sessions: sessions.filter(s => s.deepMs >= 60000).sort((a, b) => b.start - a.start).slice(0, 6),
      tracks: Object.entries(tracks).sort((a, b) => b[1] - a[1]).slice(0, 5)
    };
  }

  function fmtMs(ms) {
    if (!ms || ms < 60000) return Math.max(0, Math.round(ms / 60000)) + 'm';
    const mins = Math.round(ms / 60000);
    if (mins < 60) return mins + 'm';
    const h = Math.floor(mins / 60), m = mins % 60;
    return m ? h + 'h ' + m + 'm' : h + 'h';
  }

  function statsMarkup(s) {
    if (!s) return '<div class="empty">Loading\u2026</div>';
    const row = (label, v) =>
      '<div class="srow"><span class="sk">' + label + '</span>' +
      '<span class="sv">' + fmtMs(v.deep) + '</span>' +
      '<span class="sp">' + fmtMs(v.paused) + '</span></div>';

    return '<div class="statsbox">' +
      '<div class="shead"><span class="sk"></span><span class="sv">Deep</span><span class="sp">Paused</span></div>' +
      row('Today', s.day) + row('This week', s.week) + row('This month', s.month) +
      (s.sessions.length
        ? '<div class="ssub">Recent sessions</div>' +
          s.sessions.map(x => {
            const d = new Date(x.start);
            return '<div class="srow"><span class="sk">' +
              d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' +
              d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) +
              '</span><span class="sv">' + fmtMs(x.deepMs) + '</span><span class="sp"></span></div>';
          }).join('')
        : '') +
      (s.tracks.length
        ? '<div class="ssub">Most played</div>' +
          s.tracks.map(([n, ms]) =>
            '<div class="srow"><span class="sk trunc">' + esc(n) + '</span>' +
            '<span class="sv">' + fmtMs(ms) + '</span><span class="sp"></span></div>').join('')
        : '') +
      '<div class="sfoot">Full history: click the extension icon</div>' +
    '</div>';
  }

  // ----------------------------------------------------------- diagnostics

  function diagnostics() {
    const audio = getAudio();
    const textNodes = [...document.querySelectorAll('div,span,h1,h2,h3,h4,p')]
      .filter(el => {
        const t = el.textContent && el.textContent.trim();
        return t && t.length > 2 && t.length < 60 && el.children.length === 0
               && !el.closest('#bfm-playlists-host');
      })
      .slice(0, 400)
      .map(el => ({
        text: el.textContent.trim(),
        tag: el.tagName.toLowerCase(),
        cls: (el.className || '').toString().slice(0, 80),
        testid: el.getAttribute('data-testid') || ''
      }));

    const m = navigator.mediaSession && navigator.mediaSession.metadata;

    return {
      url: location.href,
      pathname: location.pathname,
      documentTitle: document.title,
      mediaSession: m ? { title: m.title, artist: m.artist, album: m.album } : null,
      audioElement: audio ? {
        currentSrc: (audio.currentSrc || '').slice(0, 200),
        paused: audio.paused,
        duration: audio.duration,
        currentTime: audio.currentTime
      } : null,
      mediaElementCount: document.querySelectorAll('audio, video').length,
      detected: detectTrack(),
      appNowPlaying: appNowPlaying(),
      capturedIdentity: captureIdentity(),
      apiCallSummary: apiLog.map(e => ({ via: e.via, method: e.method, url: e.url, status: e.status })),
      librarySize: Object.keys(library).length,
      libraryNames: Object.keys(library).map(id => ({ id, name: library[id] && library[id].name })),
      trackShapeSample,
      syncState,
      selectorHits: TITLE_SELECTORS.map(s => {
        const el = document.querySelector(s);
        return { selector: s, hit: el && el.textContent ? el.textContent.trim().slice(0, 60) : null };
      }),
      candidateTextNodes: textNodes
    };
  }

  // ------------------------------------------------------------- the panel

  let host, root;

  const GRIP_SVG = '<svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true">' +
    '<circle cx="2.5" cy="3" r="1.25"/><circle cx="7.5" cy="3" r="1.25"/>' +
    '<circle cx="2.5" cy="8" r="1.25"/><circle cx="7.5" cy="8" r="1.25"/>' +
    '<circle cx="2.5" cy="13" r="1.25"/><circle cx="7.5" cy="13" r="1.25"/></svg>';

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; padding: 0; }

    .panel {
      position: fixed; width: 300px;
      background: #10131c; border: 1px solid #232838; border-radius: 14px;
      box-shadow: 0 18px 50px rgba(0,0,0,.55);
      color: #e6e8ef;
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      font-size: 13px; line-height: 1.45; overflow: hidden;
    }
    .panel.collapsed .body { display: none; }

    .bar {
      display: flex; align-items: center; gap: 8px;
      padding: 10px 12px; background: #161b27;
      border-bottom: 1px solid #232838; cursor: grab; user-select: none;
    }
    .bar:active { cursor: grabbing; }
    .mark { width: 8px; height: 8px; border-radius: 50%; background: #3a4152; flex: none; }
    .mark.playing { background: #f0a13c; }
    .mark.loading { background: #f0a13c; animation: blink 1s infinite; }
    .mark.desync  { background: #e0768c; }
    @keyframes blink { 50% { opacity: .3; } }
    .bar h1 { font-size: 12px; font-weight: 600; flex: 1; }
    .iconbtn {
      background: none; border: none; color: #79819a; cursor: pointer;
      font-size: 14px; line-height: 1; padding: 3px 5px; border-radius: 5px;
    }
    .iconbtn:hover { background: #232838; color: #e6e8ef; }
    .iconbtn:focus-visible { outline: 2px solid #f0a13c; outline-offset: 1px; }

    .body { max-height: 60vh; overflow-y: auto; }

    .now { padding: 11px 12px; border-bottom: 1px solid #232838; background: #0c0f16; }
    .label {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 9.5px; letter-spacing: .1em; text-transform: uppercase;
      color: #667; margin-bottom: 4px;
    }
    .now .title { font-size: 13px; font-weight: 600; color: #f0a13c; }
    .now .title.none { color: #566; font-weight: 400; font-style: italic; }
    .now .sub { font-size: 11px; color: #79819a; margin-top: 1px; }

    .statsbox { padding: 4px 12px 10px; }
    .shead, .srow {
      display: flex; align-items: center; gap: 8px;
      padding: 5px 0; border-bottom: 1px solid #1a1f2b;
    }
    .shead {
      border-bottom: 1px solid #232838;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 9px; letter-spacing: .08em; text-transform: uppercase; color: #4d5568;
    }
    .srow:last-child { border-bottom: none; }
    .sk { flex: 1; font-size: 12px; color: #c8ccd6; min-width: 0; }
    .sk.trunc { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sv {
      width: 62px; text-align: right; font-size: 12px; font-weight: 600; color: #f0a13c;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }
    .sp {
      width: 52px; text-align: right; font-size: 11px; color: #5b7c99;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }
    .ssub {
      margin-top: 11px; margin-bottom: 2px; padding-top: 8px;
      border-top: 1px solid #232838;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 9px; letter-spacing: .1em; text-transform: uppercase; color: #4d5568;
    }
    .sfoot { margin-top: 10px; font-size: 10.5px; color: #4d5568; text-align: center; }

    .today {
      display: flex; align-items: center; gap: 8px;
      margin-bottom: 10px; padding: 8px 10px;
      background: #0c0f16; border: 1px solid #232838; border-radius: 8px;
    }
    .today .tl {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 9.5px; letter-spacing: .1em; text-transform: uppercase; color: #667;
    }
    .today .tv {
      flex: 1; font-size: 15px; font-weight: 600; color: #f0a13c;
      font-variant-numeric: tabular-nums;
    }
    .today .tb {
      background: none; border: none; color: #79819a; cursor: pointer;
      font-family: inherit; font-size: 11px; padding: 2px 4px; border-radius: 4px;
    }
    .today .tb:hover { color: #f0a13c; background: #161b27; }

    .notice {
      margin-bottom: 9px; padding: 7px 9px; border-radius: 7px;
      background: rgba(240,161,60,.09); border: 1px solid rgba(240,161,60,.22);
      color: #f0a13c; font-size: 11px; line-height: 1.45;
    }
    .warn {
      margin-top: 8px; padding: 7px 9px; border-radius: 7px;
      background: rgba(224,118,140,.1); border: 1px solid rgba(224,118,140,.25);
      color: #e0768c; font-size: 11px; line-height: 1.45;
    }
    .warn button {
      margin-top: 5px; background: rgba(224,118,140,.15); color: #e0768c;
      border: 1px solid rgba(224,118,140,.3); border-radius: 5px;
      padding: 3px 8px; font-size: 10.5px; font-weight: 600;
      font-family: inherit; cursor: pointer;
    }

    .add {
      width: 100%; margin-top: 9px; padding: 7px;
      background: #f0a13c; color: #10131c; border: none; border-radius: 7px;
      font-family: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .add:hover:not(:disabled) { background: #f5b25c; }
    .add:disabled { background: #2a3040; color: #667; cursor: default; }

    .plhead { display: flex; align-items: center; gap: 6px; padding: 9px 12px 6px; }
    .plhead select {
      flex: 1; background: #161b27; color: #e6e8ef;
      border: 1px solid #232838; border-radius: 6px;
      padding: 5px 7px; font-family: inherit; font-size: 12px;
    }

    .rail { padding: 2px 8px 10px; position: relative; }

    .row {
      display: flex; align-items: center; gap: 7px;
      padding: 5px 4px; border-radius: 6px; position: relative;
    }
    .row.dragging { opacity: .35; }

    .grip {
      flex: none; width: 14px; height: 16px;
      display: flex; align-items: center; justify-content: center;
      cursor: grab; color: #3a4152; touch-action: none;
    }
    .grip:hover { color: #79819a; }
    .grip:active { cursor: grabbing; }
    .grip svg { fill: currentColor; display: block; }

    .pos {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px; color: #4d5568; width: 15px; flex: none; text-align: right;
    }
    .row.playing .pos { color: #f0a13c; }
    .row.done .name { color: #4d5568; }
    .name {
      flex: 1; font-size: 12px; color: #c8ccd6; cursor: pointer;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .row .name:hover { color: #f0a13c; }
    .row.playing .name { color: #f0a13c; font-weight: 600; }
    .rm {
      flex: none; opacity: 0; background: none; border: none; color: #667;
      cursor: pointer; font-size: 10px; padding: 2px 4px; border-radius: 4px;
    }
    .row:hover .rm { opacity: 1; }
    .rm:hover { background: #232838; color: #e0768c; }

    .dropline {
      position: absolute; left: 8px; right: 8px; height: 2px;
      background: #f0a13c; border-radius: 2px; display: none;
      pointer-events: none; box-shadow: 0 0 6px rgba(240,161,60,.6);
    }
    .dropline.show { display: block; }

    .empty { padding: 16px 12px; text-align: center; font-size: 11.5px; color: #667; line-height: 1.5; }

    .transport {
      display: flex; gap: 4px; justify-content: center;
      padding: 8px 12px; border-top: 1px solid #232838;
    }
    .transport button {
      flex: 1; padding: 6px; border-radius: 7px;
      background: #161b27; border: 1px solid #232838; color: #c8ccd6;
      font-size: 13px; cursor: pointer; line-height: 1;
    }
    .transport button:hover { background: #232838; color: #f0a13c; }
    .transport button:focus-visible { outline: 2px solid #f0a13c; outline-offset: 1px; }

    .foot { display: flex; gap: 6px; padding: 9px 12px; border-top: 1px solid #232838; background: #0c0f16; }
    .foot button {
      flex: 1; padding: 6px; border-radius: 7px; font-family: inherit;
      font-size: 11.5px; font-weight: 600; cursor: pointer; border: 1px solid transparent;
    }
    .play { background: #f0a13c; color: #10131c; }
    .play:hover:not(:disabled) { background: #f5b25c; }
    .stop { background: none; border-color: #3d2530; color: #e0768c; }
    .stop:hover:not(:disabled) { background: #1e1419; }
    .foot button:disabled { background: #1a1f2b; color: #4d5568; border-color: transparent; cursor: default; }

    .opts {
      display: flex; align-items: center; gap: 6px;
      padding: 7px 12px; border-top: 1px solid #232838;
      font-size: 11px; color: #79819a;
    }
    .opts select, .opts input {
      background: #161b27; color: #e6e8ef; border: 1px solid #232838;
      border-radius: 5px; padding: 3px 5px; font-family: inherit; font-size: 11px;
    }
    .opts input { width: 42px; }

    .toast {
      position: fixed; bottom: 22px; left: 50%;
      transform: translateX(-50%) translateY(8px);
      background: #f0a13c; color: #10131c;
      font-family: ui-sans-serif, system-ui, sans-serif;
      font-size: 12px; font-weight: 600; padding: 7px 15px; border-radius: 20px;
      opacity: 0; transition: all .18s ease; pointer-events: none; white-space: nowrap;
    }
    .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

    ::-webkit-scrollbar { width: 5px; }
    ::-webkit-scrollbar-thumb { background: #232838; border-radius: 3px; }

    @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
  `;

  function buildPanel() {
    host = document.createElement('div');
    host.id = 'bfm-playlists-host';
    host.style.cssText = 'position:fixed;z-index:2147483647;top:0;left:0;width:0;height:0;';
    document.documentElement.appendChild(host);
    root = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    root.appendChild(style);

    const wrap = document.createElement('div');
    wrap.className = 'panel';
    wrap.id = 'panel';
    root.appendChild(wrap);

    render();
  }

  function render() {
    if (!root || isDragging) return;   // never rebuild mid-drag
    const panel = root.getElementById('panel');
    if (!panel) return;

    const pos = settings.panelPos || defaults.panelPos;
    panel.style.right = pos.right + 'px';
    panel.style.top = pos.top + 'px';
    panel.classList.toggle('collapsed', !settings.panelOpen);

    const ids = Object.keys(playlists);
    if (!selectedPlaylistId || !playlists[selectedPlaylistId]) {
      selectedPlaylistId = (active && active.playlistId) || ids[0] || null;
    }
    const pl = selectedPlaylistId ? playlists[selectedPlaylistId] : null;
    const current = detectTrack();
    const isActive = !!active;

    const rows = (pl && pl.tracks.length)
      ? pl.tracks.map((t, i) => {
          const playing = isActive && active.playlistId === pl.id && active.index === i;
          const done = isActive && active.playlistId === pl.id && i < active.index;
          return '<div class="row ' + (playing ? 'playing ' : '') + (done ? 'done' : '') + '" data-index="' + i + '">' +
                 '<span class="grip" data-grip="' + i + '" title="Drag to reorder">' + GRIP_SVG + '</span>' +
                 '<span class="pos">' + (playing ? '\u25B8' : String(i + 1).padStart(2, '0')) + '</span>' +
                 '<span class="name" data-jump="' + i + '" title="Play ' + esc(t.title) + '">' + esc(t.title) + '</span>' +
                 '<button class="rm" data-find="' + i + '" title="Can this track be found right now?">\u25CE</button>' +
                 '<button class="rm" data-rm="' + i + '" title="Remove">\u2715</button>' +
                 '</div>';
        }).join('')
      : '<div class="empty">' + (pl ? 'Empty playlist.<br>Play a track, then hit Add.'
                                    : 'Make a playlist to get started.') + '</div>';

    panel.innerHTML =
      '<div class="bar" id="bar">' +
        '<span class="mark ' + (isActive ? syncState : '') + '"></span>' +
        '<h1>Playlists</h1>' +
        '<button class="iconbtn" id="api" title="Copy API log (' + apiLog.length + ' calls, ' + Object.keys(library).length + ' tracks captured)">\u21C5</button>' +
        '<button class="iconbtn" id="diag" title="Copy diagnostics">\u2317</button>' +
        '<button class="iconbtn" id="toggle" title="' + (settings.panelOpen ? 'Collapse' : 'Expand') + '">' +
          (settings.panelOpen ? '\u2013' : '+') + '</button>' +
      '</div>' +
      '<div class="body">' +
        '<div class="now">' +
          (isActive
            ? '<div class="notice">Playlist mode on. Brain.fm\u2019s own next/back walk your tracks. Favorites are untouched.</div>'
            : '') +
          '<div class="today" id="today">' +
            '<span class="tl">Today</span>' +
            '<span class="tv" id="todayDeep">\u2014</span>' +
            '<button class="tb" id="openStats">' + (panelView === 'stats' ? '\u2190 Back' : 'History') + '</button>' +
          '</div>' +
          '<div class="label">Now playing \u00B7 ' + Object.keys(library).length + ' tracks captured</div>' +
          '<div class="title ' + (current ? '' : 'none') + '">' +
            (current ? esc(current.title) : 'Nothing detected') + '</div>' +
          (current && current.subtitle ? '<div class="sub">' + esc(current.subtitle) + '</div>' : '') +
          (syncState === 'desync'
            ? '<div class="warn">' + esc(syncNote || 'Brain.fm is showing a different track.') +
              '<br><button id="retry">Try again</button></div>'
            : '') +
          '<button class="add" id="add" ' + (current && pl ? '' : 'disabled') + '>' +
            (pl ? 'Add to ' + esc(pl.name) : 'Create a playlist first') + '</button>' +
        '</div>' +

        (panelView === 'stats' ? statsMarkup(statsCache) :
                  '<div class="plhead">' +
          '<select id="plsel">' +
            ids.map(id => '<option value="' + id + '"' + (id === selectedPlaylistId ? ' selected' : '') + '>' +
                          esc(playlists[id].name) + ' (' + playlists[id].tracks.length + ')</option>').join('') +
            (ids.length ? '' : '<option value="">No playlists yet</option>') +
          '</select>' +
          '<button class="iconbtn" id="newpl" title="New playlist">+</button>' +
          (pl ? '<button class="iconbtn" id="delpl" title="Delete playlist">\uD83D\uDDD1</button>' : '') +
        '</div>' +

        '<div class="rail" id="rail"><div class="dropline" id="dropline"></div>' + rows + '</div>' +

        (isActive
          ? '<div class="transport">' +
              '<button id="prev" title="Previous track">\u23EE</button>' +
              '<button id="next" title="Next track">\u23ED</button>' +
            '</div>'
          : '') +
        '<div class="transport">' +
          '<button id="trace" title="Copy the served-vs-played trace">Copy trace</button>' +
          '<button id="reset" title="Clear all extension state">Reset</button>' +
        '</div>' +
        '<div class="foot">' +
          '<button class="play" id="play" ' + (pl && pl.tracks.length ? '' : 'disabled') + '>' +
            (isActive ? 'Reload playlist' : 'Play all') + '</button>' +
          '<button class="stop" id="stop" ' + (isActive ? '' : 'disabled') + '>Stop</button>' +
        '</div>' +
      '</div>'
        ) +
      '<div class="toast" id="toast"></div>';

    wire(panel);
    makePanelDraggable(panel);
    wireRowDrag(panel);
  }

  function wire(panel) {
    const $ = (id) => panel.querySelector('#' + id);

    const toggleBtn = $('toggle');
    if (toggleBtn) toggleBtn.addEventListener('click', async () => {
      settings.panelOpen = !settings.panelOpen;
      await save(STORE.settings, settings);
      render();
    });

    const diagBtn = $('diag');
    if (diagBtn) diagBtn.addEventListener('click', async () => {
      const text = JSON.stringify(diagnostics(), null, 2);
      try {
        await navigator.clipboard.writeText(text);
        toast('Diagnostics copied');
      } catch {
        console.log('[Playlists for Brain.fm] diagnostics:', text);
        toast('Printed to console (F12)');
      }
    });

    const apiBtn = $('api');
    if (apiBtn) apiBtn.addEventListener('click', async () => {
      if (!apiLog.length) { toast('No API calls captured yet'); return; }
      const text = JSON.stringify({
        capturedAt: new Date().toISOString(),
        url: location.href,
        nowPlaying: appNowPlaying(),
        calls: apiLog
      }, null, 2);
      try {
        await navigator.clipboard.writeText(text);
        toast('Copied ' + apiLog.length + ' API calls');
      } catch {
        console.log('[Playlists for Brain.fm] api log:', text);
        toast('Printed to console (F12)');
      }
    });

    const addBtn = $('add');
    if (addBtn) addBtn.addEventListener('click', () => {
      if (selectedPlaylistId) addCurrentTrack(selectedPlaylistId);
    });

    const retryBtn = $('retry');
    if (retryBtn) retryBtn.addEventListener('click', () => {
      if (selectedPlaylistId) startPlaylist(selectedPlaylistId);
    });

    const sel = $('plsel');
    if (sel) sel.addEventListener('change', (e) => {
      selectedPlaylistId = e.target.value || null;
      render();
    });

    const newBtn = $('newpl');
    if (newBtn) newBtn.addEventListener('click', async () => {
      const name = prompt('Name this playlist:', 'Deep work');
      if (name === null) return;
      selectedPlaylistId = await createPlaylist(name.trim());
      render();
    });

    const delBtn = $('delpl');
    if (delBtn) delBtn.addEventListener('click', async () => {
      if (!confirm('Delete "' + playlists[selectedPlaylistId].name + '"?')) return;
      await deletePlaylist(selectedPlaylistId);
      selectedPlaylistId = null;
      render();
    });

    const statsBtn = $('openStats');
    if (statsBtn) statsBtn.addEventListener('click', async () => {
      panelView = panelView === 'stats' ? 'playlist' : 'stats';
      if (panelView === 'stats') statsCache = await computeStats();
      render();
    });

    refreshToday(panel);

    const traceBtn = $('trace');
    if (traceBtn) traceBtn.addEventListener('click', async () => {
      const text = JSON.stringify(buildTrace(), null, 2);
      try {
        await navigator.clipboard.writeText(text);
        toast('Trace copied');
      } catch {
        console.log('[Playlists for Brain.fm] trace:', text);
        toast('Printed to console (F12)');
      }
    });

    const resetBtn = $('reset');
    if (resetBtn) resetBtn.addEventListener('click', async () => {
      disarmQueue();
      servedLists = [];
      playedList = [];
      apiLog.length = 0;
      active = null;
      await save(STORE.active, null);
      syncState = 'idle';
      syncNote = '';
      render();
      toast('Cleared \u2014 refresh for a clean Brain.fm');
    });

    const playBtn = $('play');
    if (playBtn) playBtn.addEventListener('click', () => startPlaylist(selectedPlaylistId));

    const transportPrev = $('prev');
    if (transportPrev) transportPrev.addEventListener('click', () => invokeNative('previoustrack'));
    const transportNext = $('next');
    if (transportNext) transportNext.addEventListener('click', () => invokeNative('nexttrack'));

    const stopBtn = $('stop');
    if (stopBtn) stopBtn.addEventListener('click', async () => {
      disarmQueue();
      active = null;
      await save(STORE.active, null);
      syncState = 'idle';
      render();
      toast('Stopped \u2014 refresh for the normal mix');
    });

    panel.querySelectorAll('[data-jump]').forEach(el =>
      el.addEventListener('click', () => {
        if (!active || active.playlistId !== selectedPlaylistId) {
          startPlaylist(selectedPlaylistId);
          return;
        }
        toast('Use Brain.fm\u2019s next/back to move through the playlist');
      }));

    panel.querySelectorAll('[data-rm]').forEach(b =>
      b.addEventListener('click', () => removeTrack(selectedPlaylistId, +b.dataset.rm)));

    // Probe: report whether a track is reachable, without changing playback.
    panel.querySelectorAll('[data-find]').forEach(b =>
      b.addEventListener('click', () => {
        const t = playlists[selectedPlaylistId].tracks[+b.dataset.find];
        toast(payloadFor(t) ? 'Payload stored \u2014 ready to play'
                            : 'No payload yet \u2014 play this track once');
      }));
  }

  /* Pointer-based reordering with a drop indicator line. Deliberately not
   * live-reshuffling the rows: moving nodes under the cursor changes which
   * row you're pointing at while you're pointing at it. */
  function wireRowDrag(panel) {
    const rail = panel.querySelector('#rail');
    const dropline = panel.querySelector('#dropline');
    if (!rail || !dropline) return;

    const rows = () => [...rail.querySelectorAll('.row')];

    rail.querySelectorAll('[data-grip]').forEach(grip => {
      grip.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const fromIndex = +grip.dataset.grip;
        const rowEl = grip.closest('.row');
        let toIndex = fromIndex;

        isDragging = true;
        rowEl.classList.add('dragging');
        try { grip.setPointerCapture(e.pointerId); } catch {}

        const positionLine = (index) => {
          const all = rows();
          if (!all.length) return;
          const railRect = rail.getBoundingClientRect();
          let y;
          if (index >= all.length) {
            y = all[all.length - 1].getBoundingClientRect().bottom - railRect.top;
          } else {
            y = all[index].getBoundingClientRect().top - railRect.top;
          }
          dropline.style.top = (y - 1) + 'px';
          dropline.classList.add('show');
        };

        const computeTarget = (clientY) => {
          const all = rows();
          for (let i = 0; i < all.length; i++) {
            const r = all[i].getBoundingClientRect();
            if (clientY < r.top + r.height / 2) return i;
          }
          return all.length;
        };

        const onMove = (ev) => {
          toIndex = computeTarget(ev.clientY);
          positionLine(toIndex);
        };

        const onUp = async () => {
          grip.removeEventListener('pointermove', onMove);
          grip.removeEventListener('pointerup', onUp);
          grip.removeEventListener('pointercancel', onUp);
          dropline.classList.remove('show');
          rowEl.classList.remove('dragging');
          isDragging = false;

          // Dropping below your own slot shifts the destination up by one
          // once your row is spliced out of the array.
          const dest = toIndex > fromIndex ? toIndex - 1 : toIndex;
          if (dest !== fromIndex) await reorderTrack(selectedPlaylistId, fromIndex, dest);
          else render();
        };

        grip.addEventListener('pointermove', onMove);
        grip.addEventListener('pointerup', onUp);
        grip.addEventListener('pointercancel', onUp);
      });
    });
  }

  function makePanelDraggable(panel) {
    const bar = panel.querySelector('#bar');
    if (!bar) return;
    let sx, sy, sr, st, dragging = false;

    bar.addEventListener('mousedown', (e) => {
      if (e.target.closest('.iconbtn')) return;
      dragging = true;
      sx = e.clientX; sy = e.clientY;
      const r = panel.getBoundingClientRect();
      sr = window.innerWidth - r.right;
      st = r.top;
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      panel.style.right = Math.max(0, sr - (e.clientX - sx)) + 'px';
      panel.style.top = Math.max(0, st + (e.clientY - sy)) + 'px';
    });

    window.addEventListener('mouseup', async () => {
      if (!dragging) return;
      dragging = false;
      const r = panel.getBoundingClientRect();
      settings.panelPos = { right: Math.round(window.innerWidth - r.right), top: Math.round(r.top) };
      await save(STORE.settings, settings);
    });
  }

  function toast(msg) {
    const t = root && root.getElementById('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    setTimeout(() => t.classList.remove('show'), 1900);
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------------------------------------------------------------- wiring

  chrome.runtime.onMessage.addListener((msg, _s, respond) => {
    if (msg.action === 'getState') respond({ playlists, active, settings, syncState, current: detectTrack() });
    if (msg.action === 'getDiagnostics') respond({ diagnostics: diagnostics() });
    if (msg.action === 'addCurrent') { addCurrentTrack(msg.playlistId); respond({ ok: true }); }
    if (msg.action === 'startPlaylist') { startPlaylist(msg.playlistId, 0); respond({ ok: true }); }
    if (msg.action === 'stopPlaylist') { stopPlaylist(); respond({ ok: true }); }
    if (msg.action === 'togglePanel') {
      settings.panelOpen = !settings.panelOpen;
      save(STORE.settings, settings);
      render();
      respond({ ok: true });
    }
    return true;
  });

  async function init() {
    playlists = (await load(STORE.playlists)) || {};
    active    = (await load(STORE.active)) || null;
    settings  = Object.assign({}, defaults, (await load(STORE.settings)) || {});
    library   = (await load(STORE.library)) || {};

    buildPanel();

    // A playlist survives the reload through localStorage, so on load just
    // reflect whether the handoff is still armed.
    if (active) {
      let armed = false;
      try { armed = !!localStorage.getItem(QUEUE_KEY); } catch {}
      syncState = armed ? 'playing' : 'idle';
      if (!armed) { active = null; await save(STORE.active, null); }
      render();
    }

    // The pools may already have been fetched before this listener existed,
    // so ask the interceptor for anything it caught in that window.
    const requestReplay = () => {
      try { window.postMessage({ __tag: 'BFM_REQUEST_TRACKS' }, '*'); } catch {}
    };
    requestReplay();
    [800, 2000, 4000, 8000].forEach(ms => setTimeout(requestReplay, ms));

    let armed = false, wantsAutostart = false;
    try {
      armed = localStorage.getItem('__bfm_intercept_on') === '1' && !!localStorage.getItem(QUEUE_KEY);
      wantsAutostart = localStorage.getItem('__bfm_autostart') === '1';
      localStorage.removeItem('__bfm_autostart');
    } catch {}

    if (!armed && active) { active = null; await save(STORE.active, null); }
    syncState = armed ? 'playing' : 'idle';
    render();

    if (armed && wantsAutostart) {
      syncState = 'loading';
      render();
      const started = await autostart();
      syncState = started ? 'playing' : 'desync';
      syncNote = started ? '' : 'Playlist is loaded \u2014 press play once (Chrome blocked autoplay).';
      render();
    }

    // Brain.fm is a SPA — re-read the track and re-bind on any change.
    let lastId = null;
    setInterval(() => {
      if (isDragging) return;
        const t = detectTrack();
      const id = t ? t.id : null;
      if (id !== lastId) { lastId = id; render(); }
    }, 1500);
  }

  init();
})();
