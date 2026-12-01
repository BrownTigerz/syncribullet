// Stremio Kai → Simkl percentage marking — the server side of the
// drop-in MPV Lua script in ~/workspace/kai-simkl-mark (delivered as
// its own zip; this module ships with the SimklStremio server build
// like every other reconciler module).
//
// Why this exists: Stremio addons only ever hear "a stream was
// picked" — no addon or server path can see playback position, so a
// percentage threshold is impossible from the server side alone.
// Kai's player is MPV, and a Lua script inside it CAN see position
// and duration (Kai's own notify_skip script proves the pattern: it
// observes time-pos/duration and receives the playing item's
// identity from the web UI as a "content-metadata" script message).
// The simkl-mark script watches position ÷ duration and, the first
// time the configured threshold is crossed, POSTs one mark request
// here. This module is the receiving end, and nothing more:
//
// - Resolves the named pair (default TK) and marks on the pair's
//   OWN Simkl only, through POST /sync/history.
// - Dedupes against the pair's Simkl library first: an
//   already-watched movie or episode is reported back as
//   alreadyWatched and never posted again. A post Simkl confirms
//   added nothing is reported the same way.
// - No mirroring of its own. When the own mark posts something
//   fresh and the pair has Watch Together on, the same item is also
//   fired at the live instant mirror (mirrorLivePick, the path the
//   addon picks use) — same gates inside it: effective Watch
//   Together, the applied-mode switch, the MIRROR_LIVE_MARK mode,
//   and the Watch Together baseline, so a Kai mark mirrors only
//   what the addon mirror would mirror. Whether the Kai response
//   waits for the mirror is the script's choice (TK's Dec 1, 2026
//   decision): the script sends waitMirror with the mark, and the
//   settings editor flips it. waitMirror on → the response waits
//   for the mirror and carries mirror: { mirrored, reason },
//   mirrored true only when the mirror posted, so the Kai toast can
//   say who it marked for (TK, or TK + Ange). waitMirror off (and
//   for scripts that never send it) → fire-and-forget exactly as
//   before: the mirror fires in the background and the response
//   carries mirrored: false. Either way a mirror failure or a wait
//   past MIRROR_WAIT_MS never breaks the own mark — it reports
//   mirrored: false and the reconciler's mirror pass remains the
//   safety net. (The addon live path still fires its mirror
//   without waiting; only Kai marks can wait.) Already-watched
//   marks mirror nothing here; the reconciler's mirror pass
//   already covers them.
//
// Driven only by POST /api/kai (see src/routes/api/kai) from the
// Lua script on TK's own PC. Like /api/pairs, /api/einthusan and
// /api/remove-history the route has no login of its own — LAN /
// loopback only, never expose this server publicly.
//
// Token lifecycle matches the other writers (einthusan.mjs,
// remove-history.mjs): proactive refresh inside the token's last
// day, one refresh-and-retry on a 401, refreshed tokens persisted
// through updatePairAuth.
//
// Secrecy: no tokens or credentials are logged — pair names, IMDb
// ids, HTTP status codes and Simkl's confirmed counts only, through
// the debug log under scope `kai`.

import { writeDebugLog } from './debug-log.mjs';
import { mirrorLivePick } from './live-mirror.mjs';
import { getDataDir, loadPairs, updatePairAuth } from './pairs-store.mjs';
import {
  fetchSimklLibrary,
  formatAddedCounts,
  postHistory,
  refreshSimklAuth,
  simklHasEpisode,
} from './simkl.mjs';
import { HttpError } from './stremio.mjs';

const REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;
const IMDB_ID = /^tt\d+$/;

/** A client/upstream failure with the HTTP status the route returns. */
export class KaiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'KaiError';
    this.status = status;
  }
}

function badRequest(message) {
  return new KaiError(400, message);
}

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

function validCount(value, { min, label }) {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? parseInt(value.trim(), 10)
        : NaN;
  if (!Number.isInteger(num) || num < min) {
    throw badRequest(`${label} must be an integer of ${min} or more`);
  }
  return num;
}

/**
 * Validate and normalize one mark request from the Lua script. The
 * script sends identity only — { pairName, imdbId, type, season,
 * episode, percent } — where type is 'movie' or 'show'. A show mark
 * needs a season and an episode (season 0 is a real season —
 * specials); a movie mark carries neither. `percent` is the
 * position the script fired at, kept for the log/response only —
 * the threshold decision is the script's, never re-judged here.
 */
export function sanitizeKaiMark(input) {
  if (!input || typeof input !== 'object') {
    throw badRequest('A mark request object is required');
  }
  const pairName = typeof input.pairName === 'string' ? input.pairName.trim() : '';
  if (!pairName) {
    throw badRequest('A pair name is required');
  }
  const imdbId =
    typeof input.imdbId === 'string' && IMDB_ID.test(input.imdbId.trim())
      ? input.imdbId.trim()
      : null;
  if (!imdbId) {
    throw badRequest('An IMDb id (tt…) is required');
  }
  const type = typeof input.type === 'string' ? input.type.trim().toLowerCase() : '';
  if (type !== 'movie' && type !== 'show') {
    throw badRequest('Type must be "movie" or "show"');
  }
  let season = null;
  let episode = null;
  if (type === 'show') {
    season = validCount(input.season, { min: 0, label: 'Season' });
    episode = validCount(input.episode, { min: 0, label: 'Episode' });
  }
  const percent =
    typeof input.percent === 'number' && Number.isFinite(input.percent)
      ? Math.min(100, Math.max(0, Math.round(input.percent)))
      : null;
  return { pairName, imdbId, type, season, episode, percent };
}

// ---------------------------------------------------------------------------
// Pair resolution + token lifecycle (same rules as einthusan.mjs)
// ---------------------------------------------------------------------------

function resolvePair({ pairName, secret, dataDir, loadPairsFn }) {
  if (!secret) {
    throw new KaiError(500, 'PRIVATE_ENCRYPTION_KEY is not set on the server');
  }
  const pairs = loadPairsFn(secret, dataDir);
  const pair = (pairs || []).find((entry) => entry.name === pairName);
  if (!pair) {
    throw badRequest(`No saved pair named "${pairName}"`);
  }
  const auth = pair.simkl;
  if (!auth?.access_token || !auth?.client_id) {
    throw badRequest(`Pair "${pairName}" has no Simkl account connected`);
  }
  return { pair, auth };
}

/**
 * Run `operation(auth)` with the pair's own Simkl account: proactive
 * refresh inside the last day, one refresh-and-retry on a 401,
 * refreshed tokens persisted through updatePairAuth. Mirrors the
 * lifecycle in einthusan.mjs / remove-history.mjs exactly.
 */
async function withPairAuth({
  pairName,
  secret,
  dataDir,
  loadPairsFn = loadPairs,
  refreshAuthFn = refreshSimklAuth,
  persistAuthFn = updatePairAuth,
  dbg,
  operation,
}) {
  let { auth } = resolvePair({ pairName, secret, dataDir, loadPairsFn });

  const persist = (newAuth) => {
    auth = newAuth;
    try {
      persistAuthFn(pairName, 'simkl', newAuth, secret, dataDir);
    } catch (e) {
      dbg(`token refresh could not be saved for pair ${pairName} — ${e.message}`);
    }
  };

  if (
    auth.refresh_token &&
    auth.expires_at &&
    auth.expires_at - Date.now() < REFRESH_WINDOW_MS
  ) {
    try {
      persist(await refreshAuthFn(auth));
    } catch (e) {
      dbg(`token refresh failed for pair ${pairName} — ${e.message}; trying the current token`);
    }
  }

  try {
    return await operation(auth);
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 401) {
      throw e;
    }
    if (!auth.refresh_token) {
      throw new KaiError(
        502,
        'Simkl returned 401 and no refresh token is stored. Reconnect Simkl for this pair.',
      );
    }
    try {
      persist(await refreshAuthFn(auth));
    } catch (refreshError) {
      throw new KaiError(
        502,
        `Simkl token refresh failed: ${refreshError.message}. Reconnect Simkl for this pair.`,
      );
    }
    try {
      return await operation(auth);
    } catch (retryError) {
      if (retryError instanceof HttpError && retryError.status === 401) {
        throw new KaiError(
          502,
          'Simkl still returned 401 after a token refresh. Reconnect Simkl for this pair.',
        );
      }
      throw retryError;
    }
  }
}

// ---------------------------------------------------------------------------
// Route-level operation (injection seams are for tests)
// ---------------------------------------------------------------------------

function itemLabel(mark) {
  return mark.type === 'show'
    ? `${mark.imdbId} S${mark.season}E${mark.episode}`
    : mark.imdbId;
}

function buildPayload(mark) {
  if (mark.type === 'show') {
    return {
      movies: [],
      shows: [
        {
          ids: { imdb: mark.imdbId },
          seasons: [
            { number: mark.season, episodes: [{ number: mark.episode }] },
          ],
        },
      ],
    };
  }
  return { movies: [{ ids: { imdb: mark.imdbId } }], shows: [] };
}

function alreadyInLibrary(mark, library) {
  if (!library) {
    return false;
  }
  if (mark.type === 'show') {
    return simklHasEpisode(
      library.shows?.get(mark.imdbId),
      mark.season,
      mark.episode,
    );
  }
  return library.movies?.has(mark.imdbId) === true;
}

function confirmedZero(mark, added) {
  if (!added) {
    return false;
  }
  return mark.type === 'show'
    ? added.episodes === 0
    : added.movies === 0;
}

// How long a waited mirror may hold a Kai response. Past this the
// mark reports mirrored: false and the reconciler retries — a slow
// mirror must never hang the script past its own request timeout.
const MIRROR_WAIT_MS = 10000;

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('mirror wait timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The pair's own Simkl client_id is how the mirror finds it — the
// same match the addon live path uses. Null when the pair cannot
// be read (then no mirror fires either way).
function mirrorClientId({ mark, secret, dataDir, loadPairsFn }) {
  try {
    const pairs = loadPairsFn(secret, dataDir);
    const pair = (pairs || []).find((entry) => entry.name === mark.pairName);
    return pair?.simkl?.client_id || null;
  } catch {
    return null;
  }
}

/**
 * Fire the instant Watch Together mirror for one fresh Kai mark,
 * without waiting — the pre-Dec-2026 behaviour, kept for marks
 * whose script did not ask to wait. mirrorLivePick itself decides
 * whether the mirror applies (Watch Together effective mode,
 * applied-mode switch, MIRROR_LIVE_MARK, baseline). Never throws
 * and never blocks the caller: fired without awaiting, so the Kai
 * response is never delayed by a mirror problem; anything missed
 * here is still picked up by the next reconciler run.
 */
function fireKaiMirror({ mark, secret, dataDir, loadPairsFn, mirrorFn, dbg }) {
  const clientId = mirrorClientId({ mark, secret, dataDir, loadPairsFn });
  if (!clientId) {
    return;
  }
  const item = {
    imdb: mark.imdbId,
    season: mark.season ?? undefined,
    episode: mark.episode ?? undefined,
  };
  try {
    void Promise.resolve(mirrorFn({ clientId, item })).catch(() => {
      // mirrorLivePick never throws by contract; this is a last
      // guard so a mirror problem can never surface in a Kai mark.
    });
  } catch (e) {
    dbg(
      `mirror failed for ${itemLabel(mark)} — ${e.message}; the reconciler will retry`,
    );
  }
}

/**
 * Same mirror, awaited: resolves { mirrored, reason } once the
 * live mirror answers (or the wait times out), so the Kai response
 * can say who the mark reached. mirrored is true only when the
 * mirror posted to the mirror account. Anything else — Watch
 * Together off, no mirror account, a failed post, a timeout —
 * reports mirrored: false with the reason, and the reconciler
 * still retries later. Never throws; never breaks the own mark.
 */
async function awaitKaiMirror({ mark, secret, dataDir, loadPairsFn, mirrorFn, dbg }) {
  const clientId = mirrorClientId({ mark, secret, dataDir, loadPairsFn });
  if (!clientId) {
    return { mirrored: false, reason: 'no-pair' };
  }
  const item = {
    imdb: mark.imdbId,
    season: mark.season ?? undefined,
    episode: mark.episode ?? undefined,
  };
  let outcome = null;
  try {
    outcome = await withTimeout(
      Promise.resolve(mirrorFn({ clientId, item })),
      MIRROR_WAIT_MS,
    );
  } catch (e) {
    dbg(
      `mirror wait failed for ${itemLabel(mark)} — ${e.message}; the reconciler will retry`,
    );
    return { mirrored: false, reason: 'failed' };
  }
  if (outcome && outcome.action === 'posted') {
    return { mirrored: true, reason: 'posted' };
  }
  const reason =
    outcome && outcome.action
      ? `${outcome.action}${outcome.reason ? `:${outcome.reason}` : ''}`
      : 'unknown';
  return { mirrored: false, reason };
}

/**
 * Mark one movie or episode watched on the named pair's own Simkl,
 * at the Kai script's say-so. Dedupes against the pair's Simkl
 * library first: already watched is reported back as
 * alreadyWatched and never posted again. A post Simkl confirms
 * added nothing (its library state raced ours) is reported the
 * same way. On a fresh post, the instant Watch Together mirror is
 * fired (fireKaiMirror / awaitKaiMirror) — same live mirror the
 * addon picks use, so a Kai mark mirrors to the pair's mirror
 * account at the Kai threshold instead of waiting for the
 * reconciler. `waitMirror` (from the script's conf, flipped in
 * its settings editor) decides whether the response waits for the
 * mirror and reports mirror: { mirrored, reason }: on, the toast
 * can name who the mark reached; off, the mirror fires in the
 * background exactly as before. Already-watched marks report
 * mirror: { mirrored: false, reason: 'already-watched' } and
 * mirror nothing here.
 */
export async function kaiMark({
  pairName,
  imdbId,
  type,
  season,
  episode,
  percent,
  waitMirror = false,
  secret,
  dataDir = getDataDir(),
  loadPairsFn = loadPairs,
  fetchLibraryFn = fetchSimklLibrary,
  postHistoryFn = postHistory,
  refreshAuthFn = refreshSimklAuth,
  persistAuthFn = updatePairAuth,
  mirrorFn = mirrorLivePick,
  dbg = (message) => writeDebugLog('kai', message, dataDir),
} = {}) {
  const mark = sanitizeKaiMark({ pairName, imdbId, type, season, episode, percent });
  const label = itemLabel(mark);

  const result = await withPairAuth({
    pairName: mark.pairName,
    secret,
    dataDir,
    loadPairsFn,
    refreshAuthFn,
    persistAuthFn,
    dbg,
    operation: async (auth) => {
      const library = await fetchLibraryFn(auth);
      if (alreadyInLibrary(mark, library)) {
        dbg(`already on Simkl — ${label} not posted again`);
        return { alreadyWatched: true, posted: false, status: null, added: null };
      }
      let status = null;
      let added = null;
      await postHistoryFn(auth, buildPayload(mark), (info) => {
        status = info.status;
        if (info.added) {
          added = info.added;
        }
      });
      if (confirmedZero(mark, added)) {
        dbg(
          `already on Simkl — ${label} (HTTP ${status}) — Simkl added 0 ${mark.type === 'show' ? 'episode(s)' : 'movie(s)'}`,
        );
        return { alreadyWatched: true, posted: true, status, added };
      }
      const confirmed = formatAddedCounts(added);
      dbg(`marked ${label} (HTTP ${status})${confirmed ? ` — ${confirmed}` : ''}`);
      return { alreadyWatched: false, posted: true, status, added };
    },
  }).catch((e) => {
    if (e instanceof KaiError) {
      throw e;
    }
    throw new KaiError(502, `Simkl mark failed: ${e.message}`);
  });

  // A fresh post fires the instant mirror; already-watched marks
  // (including Simkl-confirmed-zero posts) mirror nothing here —
  // the reconciler's mirror pass already covers them. When the
  // script asked to wait (waitMirror), the response waits for the
  // mirror and reports its outcome; otherwise it fires and
  // forgets, exactly as before.
  let mirror = { mirrored: false, reason: 'already-watched' };
  if (result.posted && !result.alreadyWatched) {
    if (waitMirror) {
      mirror = await awaitKaiMirror({ mark, secret, dataDir, loadPairsFn, mirrorFn, dbg });
    } else {
      fireKaiMirror({ mark, secret, dataDir, loadPairsFn, mirrorFn, dbg });
      mirror = { mirrored: false, reason: 'mirror-wait-off' };
    }
  }

  return { ok: true, ...mark, ...result, mirror };
}
