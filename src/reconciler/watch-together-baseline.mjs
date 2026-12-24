// Watch Together starting-point snapshots.
//
// Watch Together is prospective only: when it is switched on, the server
// records the pair's current Stremio watched set as a baseline. The mirror
// pass later syncs (current watched set - baseline) to the mirror Simkl
// account, so nothing watched before the switch-on moment is copied.
//
// Manual marks mirror too: an item marked watched directly on the
// pair's own Simkl while Watch Together is on (for example from
// Umbrella's context menu in Kodi, which posts straight to Simkl and
// never reaches this server) is mirrored by the reconciler's next run.
// That needs a second starting point — a snapshot of the pair's own
// Simkl watched set, captured at the same switch-on moment and tagged
// with the Stremio baseline it belongs to — plus a solo-marks ledger:
// marks this server itself made as solo (Einthusan solo) land on the
// pair's Simkl after the starting point but must never mirror, so the
// reconciler subtracts the ledger from the manual-mark candidates.
//
// Both baselines use the reconciler's own watched-state scheme:
// - movies: IMDb ids, as in watched.movies Map keys
// - shows: IMDb id -> episode keys in watched.shows, each "season:episode"

import { extractWatched, fetchStremioLibrary } from './stremio.mjs';

export class WatchTogetherBaselineError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'WatchTogetherBaselineError';
    if (cause) {
      this.cause = cause;
    }
  }
}

function compareEpisodeKeys(a, b) {
  const [aSeason, aEpisode] = String(a).split(':').map((n) => parseInt(n, 10));
  const [bSeason, bEpisode] = String(b).split(':').map((n) => parseInt(n, 10));
  if (Number.isFinite(aSeason) && Number.isFinite(bSeason) && aSeason !== bSeason) {
    return aSeason - bSeason;
  }
  if (Number.isFinite(aEpisode) && Number.isFinite(bEpisode)) {
    return aEpisode - bEpisode;
  }
  return String(a).localeCompare(String(b));
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isWatchTogetherBaseline(value) {
  if (!isPlainObject(value)) {
    return false;
  }
  if (typeof value.capturedAt !== 'string' || !value.capturedAt) {
    return false;
  }
  if (!Array.isArray(value.movies)) {
    return false;
  }
  if (!isPlainObject(value.shows)) {
    return false;
  }
  return Object.values(value.shows).every((episodes) => Array.isArray(episodes));
}

/** Convert an extractWatched() result into the stored baseline shape. */
export function createWatchTogetherBaseline(
  watched,
  capturedAt = new Date().toISOString(),
) {
  const shows = {};
  for (const imdb of [...watched.shows.keys()].sort()) {
    shows[imdb] = [...watched.shows.get(imdb).episodes].sort(compareEpisodeKeys);
  }
  return {
    version: 1,
    capturedAt,
    movies: [...watched.movies.keys()].sort(),
    shows,
  };
}

/**
 * Return the subset of `watched` that is not in `baseline`.
 * Throws when the baseline is missing or malformed: callers must treat
 * that as "mirror nothing", never as "mirror everything".
 */
export function subtractWatchTogetherBaseline(watched, baseline) {
  if (!isWatchTogetherBaseline(baseline)) {
    throw new WatchTogetherBaselineError(
      'Watch Together is on but no valid starting-point baseline is stored',
    );
  }

  const baselineMovies = new Set(baseline.movies);
  const baselineShows = new Map(
    Object.entries(baseline.shows).map(([imdb, episodes]) => [
      imdb,
      new Set(episodes),
    ]),
  );

  const movies = new Map();
  for (const [imdb, movie] of watched.movies.entries()) {
    if (!baselineMovies.has(imdb)) {
      movies.set(imdb, movie);
    }
  }

  const shows = new Map();
  for (const [imdb, show] of watched.shows.entries()) {
    const baselineEpisodes = baselineShows.get(imdb);
    const episodes = new Set(
      [...show.episodes].filter(
        (episode) => !baselineEpisodes || !baselineEpisodes.has(episode),
      ),
    );
    if (episodes.size > 0) {
      shows.set(imdb, { ...show, episodes });
    }
  }

  return { movies, shows, skipped: watched.skipped || 0 };
}

/**
 * Return a NEW baseline with one item added (the input is not
 * mutated): a movie by IMDb id, an episode by "season:episode" key
 * under the show's IMDb id — the same scheme as the rest of this
 * module. Duplicates are kept out and both lists stay sorted, so the
 * result keeps the stored baseline's canonical shape.
 *
 * Used by the manual undo (remove-history.mjs): when an item is
 * removed from the MIRROR account by hand, adding it to the starting
 * point is what stops the reconciler from copying it across again on
 * its next run.
 */
export function addToWatchTogetherBaseline(baseline, item) {
  const movies = [...baseline.movies];
  const shows = {};
  for (const [imdb, episodes] of Object.entries(baseline.shows)) {
    shows[imdb] = [...episodes];
  }
  if (Number.isFinite(item?.season) && Number.isFinite(item?.episode)) {
    const key = `${item.season}:${item.episode}`;
    const episodes = shows[item.imdb] || [];
    if (!episodes.includes(key)) {
      episodes.push(key);
      episodes.sort(compareEpisodeKeys);
    }
    shows[item.imdb] = episodes;
  } else if (item?.imdb && !movies.includes(item.imdb)) {
    movies.push(item.imdb);
    movies.sort();
  }
  return { ...baseline, movies, shows };
}

/**
 * Fetch the pair's full current watched set and snapshot it.
 * A partial snapshot is treated as failure: if any watched item is
 * unresolved (it might become resolvable later), storing the baseline
 * could cause that old item to be mirrored once it resolves. Permanently
 * out-of-scope items (non-IMDb ids) are skipped by extraction and do not
 * block the snapshot — they can never enter the mirror diff.
 */
export async function captureWatchTogetherBaseline(
  stremioAuthKey,
  {
    fetchLibrary = fetchStremioLibrary,
    extract = extractWatched,
    log = console,
    capturedAt = new Date().toISOString(),
  } = {},
) {
  let watched;
  try {
    const libraryItems = await fetchLibrary(stremioAuthKey);
    watched = await extract(libraryItems, log);
  } catch (e) {
    throw new WatchTogetherBaselineError(
      `Could not read the current Stremio watched list to set the Watch Together starting point: ${e.message}`,
      e,
    );
  }

  if (!watched || !watched.movies || !watched.shows) {
    throw new WatchTogetherBaselineError(
      'Could not read the current Stremio watched list to set the Watch Together starting point: unexpected watched-state shape',
    );
  }
  const incompleteCount =
    typeof watched.unresolved === 'number'
      ? watched.unresolved
      : watched.skipped || 0;
  if (incompleteCount) {
    throw new WatchTogetherBaselineError(
      `Could not set the Watch Together starting point: ${incompleteCount} watched item(s) could not be resolved, so the starting point would be incomplete`,
    );
  }

  return createWatchTogetherBaseline(watched, capturedAt);
}

/**
 * Convert a parsed Simkl library (simkl.mjs parseSimklLibrary:
 * { movies: Set<imdb>, shows: Map<imdb, {episodes: Set}> }) into the
 * watched-set shape the rest of this module and the reconciler use
 * ({ movies: Map, shows: Map<imdb, {episodes: Set}>, skipped }).
 * Only watched state carries over: completed movies and watched
 * episode rows. A completed show with no episode rows contributes
 * nothing — with extended=full the rows are present, and inventing
 * episode numbers for it would mirror guesses.
 */
export function simklLibraryToWatched(simklLibrary) {
  const movies = new Map();
  for (const imdb of simklLibrary?.movies || []) {
    movies.set(imdb, {});
  }
  const shows = new Map();
  for (const [imdb, show] of simklLibrary?.shows || []) {
    if (show?.episodes?.size > 0) {
      shows.set(imdb, { episodes: new Set(show.episodes) });
    }
  }
  return { movies, shows, skipped: 0 };
}

/**
 * Snapshot the pair's own Simkl watched set as the manual-mark
 * starting point. Same stored shape as the Stremio baseline, plus
 * forBaselineCapturedAt: the capturedAt of the Stremio baseline this
 * snapshot belongs to. The tag is what ties the two starting points
 * together — a Simkl baseline captured for an older switch-on (or
 * left over from before a configure-page save rebuilt the record)
 * never matches the current Stremio baseline and is recaptured
 * instead of mirrored against.
 */
export function createWatchTogetherSimklBaseline(
  simklLibrary,
  forBaselineCapturedAt,
  capturedAt = new Date().toISOString(),
) {
  return {
    ...createWatchTogetherBaseline(simklLibraryToWatched(simklLibrary), capturedAt),
    forBaselineCapturedAt,
  };
}

/** A stored Simkl baseline is usable only for its own switch-on. */
export function isWatchTogetherSimklBaseline(value, forBaselineCapturedAt) {
  return (
    isWatchTogetherBaseline(value) &&
    typeof forBaselineCapturedAt === 'string' &&
    !!forBaselineCapturedAt &&
    value.forBaselineCapturedAt === forBaselineCapturedAt
  );
}

/**
 * Return a copy of `watched` with the solo-marks ledger removed.
 * Ledger entries are { imdb, season?, episode? } — a movie entry
 * removes the movie, an episode entry removes that one episode.
 * Anything malformed in the ledger is ignored, never guessed at.
 */
export function subtractSoloMarks(watched, soloMarks) {
  const movies = new Map(watched.movies);
  const shows = new Map(
    [...watched.shows.entries()].map(([imdb, show]) => [
      imdb,
      { ...show, episodes: new Set(show.episodes) },
    ]),
  );
  for (const mark of soloMarks || []) {
    if (!mark?.imdb) {
      continue;
    }
    if (Number.isFinite(mark.season) && Number.isFinite(mark.episode)) {
      const show = shows.get(mark.imdb);
      if (show) {
        show.episodes.delete(`${mark.season}:${mark.episode}`);
        if (show.episodes.size === 0) {
          shows.delete(mark.imdb);
        }
      }
    } else {
      movies.delete(mark.imdb);
    }
  }
  return { movies, shows, skipped: watched.skipped || 0 };
}

/** Merge two watched sets into one (movies and episodes unioned). */
export function unionWatched(a, b) {
  const movies = new Map([...a.movies, ...b.movies]);
  const shows = new Map();
  for (const source of [a, b]) {
    for (const [imdb, show] of source.shows.entries()) {
      const existing = shows.get(imdb);
      if (existing) {
        for (const episode of show.episodes) {
          existing.episodes.add(episode);
        }
      } else {
        shows.set(imdb, { ...show, episodes: new Set(show.episodes) });
      }
    }
  }
  return { movies, shows, skipped: (a.skipped || 0) + (b.skipped || 0) };
}

/**
 * Parse the WATCH_TOGETHER environment override — the solo/together
 * switch TK flips by editing one line in .env and restarting.
 * Returns true (together), false (solo), or null (no override: the
 * pair's stored watchTogether flag decides, exactly as before this
 * switch existed). Accepts on/off and true/false, case-insensitive,
 * surrounding whitespace ignored. Anything else — unset, empty,
 * misspelled — is no override, never a guess.
 */
export function parseWatchTogetherOverride(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'on' || normalized === 'true') {
    return true;
  }
  if (normalized === 'off' || normalized === 'false') {
    return false;
  }
  return null;
}

/** The WATCH_TOGETHER override from an env bag (default process.env). */
export function watchTogetherOverride(env = process.env) {
  return parseWatchTogetherOverride(env?.WATCH_TOGETHER);
}

/**
 * Whether Watch Together mirroring is in effect for this pair right
 * now: the .env override when set, otherwise the pair's stored flag.
 * This is the ONE gate both mirroring paths (the reconciler's mirror
 * pass in reconcile.mjs and the instant mirror in live-mirror.mjs)
 * consult, so the switch can never be half-applied.
 */
export function effectiveWatchTogether(pair, env = process.env) {
  const override = watchTogetherOverride(env);
  return override !== null ? override : !!pair?.watchTogether;
}

/**
 * Save-flow rule:
 * - Watch Together off: no baseline (any old baseline is dropped).
 * - Already on with a valid baseline: keep that baseline exactly; a plain
 *   re-save must never move the starting point forward.
 * - Turning on, or on without a valid baseline: capture a new baseline.
 */
export async function resolveWatchTogetherBaseline({
  existingPair,
  watchTogether,
  stremioAuthKey,
  captureBaseline = captureWatchTogetherBaseline,
}) {
  if (!watchTogether) {
    return null;
  }
  if (
    existingPair?.watchTogether &&
    isWatchTogetherBaseline(existingPair.watchTogetherBaseline)
  ) {
    return existingPair.watchTogetherBaseline;
  }
  return captureBaseline(stremioAuthKey);
}
