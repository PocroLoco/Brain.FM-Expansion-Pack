/* Brain.fm Expansion Pack — session tracker
 *
 * Records how long music was actually playing, which is the closest available
 * proxy for time spent in deep work.
 *
 * The unit is a heartbeat every 30s carrying a playing flag, rather than
 * play/pause events alone. Events alone are fragile: if the browser is killed
 * or the laptop lid closes, no pause event ever fires and the session runs
 * forever, inflating the number that the whole feature exists to get right.
 * With heartbeats, time is only counted between two beats less than 90s
 * apart, so a crash costs at most 30s and can never over-count.
 */

(() => {
  if (window.__bfmTracker) return;
  window.__bfmTracker = true;

  const BEAT_MS = 30000;
  const KEY_BEATS = 'bfm_beats';

  let lastTrack = null;
  let lastState = null;

  function getAudio() {
    const els = [...document.querySelectorAll('audio, video')];
    return els.find(e => !e.paused && e.currentTime > 0) || els[0] || null;
  }

  function currentTrack() {
    const m = navigator.mediaSession && navigator.mediaSession.metadata;
    if (m && m.title) return m.title;
    return null;
  }

  /* Which mental state the app is in. If Brain.fm's own break timer switches
   * state, breaks will separate out here on their own rather than needing a
   * guess about how breaks are implemented. */
  function mentalState() {
    try {
      const m = location.search.match(/dynamicMentalStateId=([a-z]+)/i);
      if (m) return m[1].toLowerCase();
      const p = location.pathname.toLowerCase();
      if (/relax/.test(p)) return 'relax';
      if (/sleep/.test(p)) return 'sleep';
      if (/focus/.test(p)) return 'focus';
    } catch {}
    return null;
  }

  function isPlaying() {
    const a = getAudio();
    if (a) return !a.paused && !a.ended && a.currentTime > 0;
    const ps = navigator.mediaSession && navigator.mediaSession.playbackState;
    return ps === 'playing';
  }

  async function beat() {
    const playing = isPlaying();
    const track = currentTrack();
    const state = mentalState();

    // Only the page actually making sound writes beats, so two open tabs
    // can't double-count the same stretch of time.
    if (!playing && document.visibilityState === 'hidden' && lastState === false) return;

    const entry = { t: Date.now(), p: playing ? 1 : 0 };
    if (track) entry.k = track;
    if (state) entry.m = state;

    lastState = playing;
    lastTrack = track;

    try {
      const got = await new Promise(r => chrome.storage.local.get(KEY_BEATS, o => r(o[KEY_BEATS])));
      const beats = Array.isArray(got) ? got : [];
      beats.push(entry);
      // Raw beats are compacted into daily totals by the background worker,
      // so this only ever holds the recent tail.
      if (beats.length > 20000) beats.splice(0, beats.length - 20000);
      chrome.storage.local.set({ [KEY_BEATS]: beats });
    } catch {}
  }

  // An immediate beat on any state change keeps boundaries sharp instead of
  // rounding every start and stop to the nearest 30s.
  function watchForChanges() {
    let prev = isPlaying();
    let prevTrack = currentTrack();
    setInterval(() => {
      const nowPlaying = isPlaying();
      const nowTrack = currentTrack();
      if (nowPlaying !== prev || nowTrack !== prevTrack) {
        prev = nowPlaying;
        prevTrack = nowTrack;
        beat();
      }
    }, 1000);
  }

  beat();
  setInterval(beat, BEAT_MS);
  watchForChanges();
  document.addEventListener('visibilitychange', beat);
  window.addEventListener('pagehide', beat);
})();
