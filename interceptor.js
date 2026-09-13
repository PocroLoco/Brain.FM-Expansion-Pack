/* Playlists for Brain.fm — serving interceptor (MAIN world, document_start)
 *
 * REWRITING IS OFF BY DEFAULT in this build.
 *
 * Two assumptions turned out to be wrong, and both broke playback:
 *   1. That the /v3/servings/new `result` array is what the player plays.
 *      The evidence says otherwise — a serving returned "Trisquares" while
 *      the player played three entirely different tracks.
 *   2. That serving a single track would force the app to come back for more.
 *      Instead it starved the player and produced unrelated tracks and reload
 *      loops.
 *
 * So this build only watches. It records what was served and what actually
 * played, with timestamps, so the two can be compared directly. Until a
 * served track can be shown to be the played track, nothing here should be
 * touching responses.
 */

(() => {
  if (window.__bfmInterceptor) return;
  window.__bfmInterceptor = true;

  const TAG_OUT   = 'BFM_API_LOG';
  const TAG_TRACK = 'BFM_TRACKS';
  const QUEUE_KEY = '__bfm_playlist_queue';
  const ON_KEY    = '__bfm_intercept_on';   // must be '1' to allow rewriting

  const MAX_BODY = 4000;
  const MAX_BODY_SERVING = 24000;  // servings were truncated before, hiding the answer

  const SERVINGS = /\/servings\//i;

  /* Which pools may be rewritten.
   *
   * The trace settled this: /servings/recent supplied 8 of 9 plays, /new
   * supplied none, and both are algorithmic pools that cost nothing to
   * replace. favorites is the user's own saved library — rewriting it was the
   * bug that made unrelated tracks play, so it is excluded by a hard guard
   * rather than by ordering, and the guard is checked first. */
  const NEVER_REWRITE = /servings\/favorites/i;
  const MAY_REWRITE   = /servings\/(recent|new)/i;

  function rewritable(url) {
    const u = String(url || '');
    if (NEVER_REWRITE.test(u)) return false;
    return MAY_REWRITE.test(u);
  }

  const INTERESTING = /(track|session|audio|play|stream|activit|mental|queue|next|current|serving)/i;
  const BORING = /(analytics|segment|sentry|datadog|mixpanel|amplitude|intercom|stripe|gtag|google|facebook|hotjar|launchdarkly|\.(js|css|png|jpe?g|svg|woff2?|ico)(\?|$))/i;
  const PRIVATE = /(user|profile|account|billing|payment|subscription|membership|plan|card|invoice|receipt|coupon|promo|auth|token|login|signup|password|email|address|device|referral)/i;

  function relevant(url) {
    try {
      if (!url) return false;
      if (BORING.test(url) || PRIVATE.test(url)) return false;
      if (INTERESTING.test(url)) return true;
      return /(^|\/\/)([a-z0-9-]+\.)*brain\.fm\//i.test(url) && /\/(api|v\d)/i.test(url);
    } catch { return false; }
  }

  const post = (tag, payload) => {
    try { window.postMessage({ __tag: tag, ...payload }, '*'); } catch {}
  };
  const report = (entry) => post(TAG_OUT, { entry });

  function trim(s, max) {
    if (typeof s !== 'string') return null;
    const cap = max || MAX_BODY;
    return s.length > cap ? s.slice(0, cap) + '\n…[truncated]' : s;
  }

  function rewritingAllowed() {
    try { return localStorage.getItem(ON_KEY) === '1'; } catch { return false; }
  }

  function readQueue() {
    try {
      const raw = localStorage.getItem(QUEUE_KEY);
      if (!raw) return null;
      const q = JSON.parse(raw);
      if (!q || !Array.isArray(q.tracks) || !q.tracks.length) return null;
      if (typeof q.cursor !== 'number') q.cursor = 0;
      return q;
    } catch { return null; }
  }

  // ---------------------------------------------------------------- harvest

  let shapeReported = 0;

  /* Captured tracks are buffered here, not just broadcast.
   *
   * This script starts at document_start but the extension's listener starts
   * at document_idle, and the pool responses land in between — so a plain
   * broadcast is sent into a void and the library ends up empty. Since the
   * pools are fetched exactly once per page load, there is no second chance
   * to catch them. Buffering plus a replay on request closes that window. */
  const captured = new Map();   // id -> track

  function tracksIn(data) {
    if (!data || !Array.isArray(data.result)) return [];
    return data.result
      .map(e => (e && e.track) ? e.track : null)
      .filter(t => t && t.id);
  }

  function harvest(data, url) {
    try {
      const tracks = tracksIn(data);
      if (!tracks.length) return;

      const full = shapeReported < 2 ? tracks.slice(0, 2) : [];
      shapeReported += full.length;

      tracks.forEach(t => { if (!captured.has(t.id)) captured.set(t.id, t); });

      post(TAG_TRACK, {
        tracks: tracks.map(t => ({ id: t.id, name: t.name, track: t })),
        fullShapeSample: full
      });

      // The decisive record: everything this endpoint offered, and when.
      post('BFM_SERVED_LIST', {
        url: String(url || '').slice(0, 200),
        names: tracks.map(t => t.name),
        ids: tracks.map(t => t.id),
        at: Date.now()
      });
    } catch {}
  }

  // ------------------------------------------------------------------ fetch

  const origFetch = window.fetch;

  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      let url = '', method = 'GET';
      try {
        url = typeof input === 'string' ? input : (input && input.url) || '';
        method = (init && init.method) || (input && input.method) || 'GET';
      } catch {}

      const isServing = SERVINGS.test(url);
      if (isServing) post('BFM_SERVING_REQUESTED', { url: String(url).slice(0, 200), at: Date.now() });

      // Rewritable pools resolve here so the body can be replaced before the
      // app sees it. Everything else is observed from the side, untouched.
      if (isServing && rewritingAllowed() && rewritable(url)) {
        const args = arguments, self = this;
        return (async () => {
          const res = await origFetch.apply(self, args);
          try {
            const text = await res.clone().text();
            const data = JSON.parse(text);
            harvest(data, url);

            const queue = readQueue();
            if (queue && Array.isArray(data.result) && data.result.length) {
              const template = data.result[0];
              const result = queue.tracks.map(t => Object.assign({}, template, { track: t }));
              post('BFM_REWROTE', {
                pool: String(url).slice(0, 120),
                replaced: data.result.length,
                served: result.length,
                at: Date.now()
              });
              report({
                via: 'extension', method: 'GET', url: String(url).slice(0, 400), status: res.status,
                responseBody: '[REWRITTEN] ' + data.result.length + ' pool tracks -> ' +
                              result.length + ' playlist tracks',
                at: Date.now()
              });
              return new Response(JSON.stringify(Object.assign({}, data, { result })), {
                status: res.status,
                statusText: res.statusText,
                headers: { 'Content-Type': 'application/json' }
              });
            }
          } catch {}
          return res;
        })();
      }

      const promise = origFetch.apply(this, arguments);

      if (isServing || relevant(url)) {
        promise.then(res => {
          try {
            res.clone().text().then(body => {
              if (isServing) {
                try { harvest(JSON.parse(body), url); } catch {}
              }
              report({
                via: 'fetch',
                method: String(method).toUpperCase(),
                url: String(url).slice(0, 400),
                status: res.status,
                requestBody: trim(init && typeof init.body === 'string' ? init.body : null),
                responseBody: trim(body, isServing ? MAX_BODY_SERVING : MAX_BODY),
                at: Date.now()
              });
            }).catch(() => {});
          } catch {}
        }).catch(() => {});
      }

      return promise;
    };
  }

  // -------------------------------------------------------------------- XHR

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    try { this.__bfmMethod = method; this.__bfmUrl = String(url || ''); } catch {}
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    try {
      const isServing = SERVINGS.test(this.__bfmUrl || '');
      if (isServing) post('BFM_SERVING_REQUESTED', { url: (this.__bfmUrl || '').slice(0, 200), at: Date.now() });

      if (isServing || relevant(this.__bfmUrl)) {
        this.addEventListener('load', () => {
          try {
            let raw = null;
            if (this.responseType === '' || this.responseType === 'text') {
              raw = this.responseText;
              if (isServing) { try { harvest(JSON.parse(raw), this.__bfmUrl); } catch {} }
            }
            report({
              via: 'xhr',
              method: String(this.__bfmMethod || 'GET').toUpperCase(),
              url: (this.__bfmUrl || '').slice(0, 400),
              status: this.status,
              requestBody: trim(typeof body === 'string' ? body : null),
              responseBody: trim(raw, isServing ? MAX_BODY_SERVING : MAX_BODY),
              at: Date.now()
            });
          } catch {}
        });
      }
    } catch {}
    return origSend.apply(this, arguments);
  };

  // -------------------------------------------------- media action handlers

  const handlers = {};

  try {
    const ms = navigator.mediaSession;
    if (ms && typeof ms.setActionHandler === 'function') {
      const origSet = ms.setActionHandler.bind(ms);
      ms.setActionHandler = function (action, fn) {
        try {
          handlers[action] = fn;
          post('BFM_HANDLERS', { actions: Object.keys(handlers) });
        } catch {}
        return origSet(action, fn);
      };
    }
  } catch {}

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d) return;

    // Late listener asking for anything captured before it attached.
    if (d.__tag === 'BFM_REQUEST_TRACKS') {
      try {
        const tracks = [...captured.values()];
        post(TAG_TRACK, {
          tracks: tracks.map(t => ({ id: t.id, name: t.name, track: t })),
          fullShapeSample: tracks.slice(0, 1),
          replay: true
        });
        post('BFM_REPLAY_DONE', { count: tracks.length });
      } catch {}
      return;
    }

    if (d.__tag !== 'BFM_INVOKE' || !d.action) return;
    try {
      const fn = handlers[d.action];
      if (typeof fn === 'function') fn({ action: d.action });
      post('BFM_INVOKED', { action: d.action, ok: typeof fn === 'function' });
    } catch {
      post('BFM_INVOKED', { action: d.action, ok: false });
    }
  });

  // ------------------------------------------------------ what actually played

  try {
    const ms = navigator.mediaSession;
    if (ms) {
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ms), 'metadata')
                || Object.getOwnPropertyDescriptor(ms, 'metadata');
      if (desc && desc.set) {
        Object.defineProperty(ms, 'metadata', {
          configurable: true,
          get() { return desc.get.call(ms); },
          set(v) {
            try {
              post('BFM_PLAYED', { title: v && v.title, at: Date.now() });
              report({
                via: 'mediaSession', url: '(now playing)', method: 'SET', status: 200,
                responseBody: JSON.stringify({ title: v && v.title }),
                at: Date.now()
              });
            } catch {}
            return desc.set.call(ms, v);
          }
        });
      }
    }
  } catch {}

  // Announce the safe default loudly enough to be visible in the log.
  report({
    via: 'extension', url: '(interceptor loaded)', method: 'INFO', status: 200,
    responseBody: 'Observation only. Rewriting ' +
                  (rewritingAllowed() ? 'ARMED' : 'disabled') +
                  '; queue ' + (readQueue() ? 'present' : 'clear') + '.',
    at: Date.now()
  });
})();
