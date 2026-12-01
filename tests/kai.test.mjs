import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { debugLogPath } from '../src/reconciler/debug-log.mjs';
import { KaiError, kaiMark, sanitizeKaiMark } from '../src/reconciler/kai.mjs';
import { savePairs } from '../src/reconciler/pairs-store.mjs';

const SECRET = 'test-secret-for-kai-tests';
const FAR_FUTURE = Date.now() + 7 * 24 * 60 * 60 * 1000;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'simklstremio-kai-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tkPair(overrides = {}) {
  return {
    name: 'TK',
    stremioAuthKey: 'test-stremio-key',
    simkl: {
      access_token: 'tk-token',
      client_id: 'tk-client',
      refresh_token: 'tk-refresh',
      expires_at: FAR_FUTURE,
    },
    watchTogether: false,
    mirrorSimkl: null,
    watchTogetherBaseline: null,
    ...overrides,
  };
}

function readDebugLog(dataDir) {
  const file = debugLogPath(dataDir);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

const EMPTY_LIBRARY = () => ({ movies: new Set(), shows: new Map() });

test('validation: identity is required, shows need season and episode', () => {
  const is400 = (e) => e instanceof KaiError && e.status === 400;
  assert.throws(() => sanitizeKaiMark(null), is400);
  assert.throws(() => sanitizeKaiMark({ imdbId: 'tt0121955', type: 'movie' }), is400);
  assert.throws(
    () => sanitizeKaiMark({ pairName: 'TK', imdbId: 'south-park', type: 'movie' }),
    is400,
  );
  assert.throws(() => sanitizeKaiMark({ pairName: 'TK', imdbId: 'tt0121955' }), is400);
  assert.throws(
    () => sanitizeKaiMark({ pairName: 'TK', imdbId: 'tt0121955', type: 'book' }),
    is400,
  );
  assert.throws(
    () => sanitizeKaiMark({ pairName: 'TK', imdbId: 'tt0121955', type: 'show' }),
    is400,
  );
  assert.throws(
    () =>
      sanitizeKaiMark({ pairName: 'TK', imdbId: 'tt0121955', type: 'show', season: 29 }),
    is400,
  );
  assert.throws(
    () =>
      sanitizeKaiMark({
        pairName: 'TK',
        imdbId: 'tt0121955',
        type: 'show',
        season: -1,
        episode: 4,
      }),
    is400,
  );

  // Season 0 (specials) is a real season; movie marks drop SxE.
  assert.deepEqual(
    sanitizeKaiMark({
      pairName: ' TK ',
      imdbId: ' tt0121955 ',
      type: 'show',
      season: 0,
      episode: 1,
      percent: 63.4,
    }),
    {
      pairName: 'TK',
      imdbId: 'tt0121955',
      type: 'show',
      season: 0,
      episode: 1,
      percent: 63,
    },
  );
  assert.deepEqual(
    sanitizeKaiMark({
      pairName: 'TK',
      imdbId: 'tt11663228',
      type: 'movie',
      season: 9,
      episode: 9,
    }),
    {
      pairName: 'TK',
      imdbId: 'tt11663228',
      type: 'movie',
      season: null,
      episode: null,
      percent: null,
    },
  );
});

test('mark: movie not in the library — posts once, confirmed counts logged', async (t) => {
  const dir = tempDir(t);
  savePairs([tkPair()], SECRET, dir);
  const calls = [];
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt11663228',
    type: 'movie',
    percent: 60,
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => EMPTY_LIBRARY(),
    postHistoryFn: async (auth, payload, onPost) => {
      calls.push(payload);
      onPost({ movies: 1, shows: 0, status: 201, added: { movies: 1, shows: 0, episodes: 0 } });
      return { movies: 1, shows: 0 };
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { movies: [{ ids: { imdb: 'tt11663228' } }], shows: [] });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyWatched, false);
  assert.equal(result.posted, true);
  // No waitMirror asked: the mirror fires in the background and the
  // response says so.
  assert.deepEqual(result.mirror, { mirrored: false, reason: 'mirror-wait-off' });
  const log = readDebugLog(dir);
  assert.match(log, /\[kai\] marked tt11663228 \(HTTP 201\) — Simkl added 1 movie\(s\)/);
});

test('mark: episode not in the library — posts with season and episode', async (t) => {
  const dir = tempDir(t);
  savePairs([tkPair()], SECRET, dir);
  const calls = [];
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt0121955',
    type: 'show',
    season: 29,
    episode: 4,
    percent: 61,
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => EMPTY_LIBRARY(),
    postHistoryFn: async (auth, payload, onPost) => {
      calls.push(payload);
      onPost({ movies: 0, shows: 1, status: 201, added: { movies: 0, shows: 1, episodes: 1 } });
      return { movies: 0, shows: 1 };
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    movies: [],
    shows: [
      {
        ids: { imdb: 'tt0121955' },
        seasons: [{ number: 29, episodes: [{ number: 4 }] }],
      },
    ],
  });
  assert.equal(result.alreadyWatched, false);
  assert.equal(result.posted, true);
  const log = readDebugLog(dir);
  assert.match(log, /\[kai\] marked tt0121955 S29E4 \(HTTP 201\) — Simkl added 1 episode\(s\)/);
});

test('mark: movie already in the library — no post, reported as watched', async (t) => {
  const dir = tempDir(t);
  savePairs([tkPair()], SECRET, dir);
  let posts = 0;
  const lines = [];
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt11663228',
    type: 'movie',
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => ({ movies: new Set(['tt11663228']), shows: new Map() }),
    postHistoryFn: async () => {
      posts += 1;
    },
    dbg: (m) => lines.push(m),
  });
  assert.equal(posts, 0);
  assert.equal(result.alreadyWatched, true);
  assert.equal(result.posted, false);
  assert.match(lines.join('\n'), /already on Simkl — tt11663228 not posted again/);
});

test('mark: episode already in the library — no post, reported as watched', async (t) => {
  const dir = tempDir(t);
  savePairs([tkPair()], SECRET, dir);
  let posts = 0;
  const showState = {
    episodes: new Set(['29:4']),
    fullyWatched: false,
    lastWatched: { season: 29, episode: 4 },
  };
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt0121955',
    type: 'show',
    season: 29,
    episode: 4,
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => ({
      movies: new Set(),
      shows: new Map([['tt0121955', showState]]),
    }),
    postHistoryFn: async () => {
      posts += 1;
    },
    dbg: () => {},
  });
  assert.equal(posts, 0);
  assert.equal(result.alreadyWatched, true);
  assert.equal(result.posted, false);
});

test('mark: a post Simkl confirms added 0 — reported as already watched', async (t) => {
  const dir = tempDir(t);
  savePairs([tkPair()], SECRET, dir);
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt0121955',
    type: 'show',
    season: 29,
    episode: 4,
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => EMPTY_LIBRARY(),
    postHistoryFn: async (auth, payload, onPost) => {
      onPost({ movies: 0, shows: 1, status: 201, added: { movies: 0, shows: 1, episodes: 0 } });
      return { movies: 0, shows: 1 };
    },
    dbg: () => {},
  });
  assert.equal(result.alreadyWatched, true);
  assert.equal(result.posted, true);
});

test('mark: unknown pair — 400, nothing posted', async (t) => {
  const dir = tempDir(t);
  savePairs([tkPair()], SECRET, dir);
  let posts = 0;
  await assert.rejects(
    () =>
      kaiMark({
        pairName: 'Nobody',
        imdbId: 'tt11663228',
        type: 'movie',
        secret: SECRET,
        dataDir: dir,
        fetchLibraryFn: async () => EMPTY_LIBRARY(),
        postHistoryFn: async () => {
          posts += 1;
        },
        dbg: () => {},
      }),
    (e) => e instanceof KaiError && e.status === 400 && /No saved pair named "Nobody"/.test(e.message),
  );
  assert.equal(posts, 0);
});

test('mark: missing metadata — 400 before any pair or Simkl work', async (t) => {
  const dir = tempDir(t);
  savePairs([tkPair()], SECRET, dir);
  let libraryReads = 0;
  const base = {
    pairName: 'TK',
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => {
      libraryReads += 1;
      return EMPTY_LIBRARY();
    },
    postHistoryFn: async () => {},
    dbg: () => {},
  };
  const is400 = (e) => e instanceof KaiError && e.status === 400;
  await assert.rejects(() => kaiMark({ ...base, type: 'movie' }), is400);
  await assert.rejects(() => kaiMark({ ...base, imdbId: 'nope', type: 'movie' }), is400);
  await assert.rejects(
    () => kaiMark({ ...base, imdbId: 'tt0121955', type: 'show', season: 29 }),
    is400,
  );
  assert.equal(libraryReads, 0);
});

test('mark: fresh post with Watch Together on — the instant mirror fires', async (t) => {
  const dir = tempDir(t);
  // Watch Together on and a mirror sign-in saved — a fresh Kai mark
  // fires the same live instant mirror the addon picks use, matched
  // by the pair's own Simkl client_id. The own mark still uses
  // TK's account only; the mirror is a separate, fire-and-forget
  // call (stubbed here — the decision gates inside the real mirror
  // are covered by live-mirror.test.mjs).
  savePairs(
    [
      tkPair({
        watchTogether: true,
        mirrorSimkl: {
          access_token: 'ange-token',
          client_id: 'ange-client',
          refresh_token: 'ange-refresh',
          expires_at: FAR_FUTURE,
        },
      }),
    ],
    SECRET,
    dir,
  );
  const tokens = [];
  const mirrorCalls = [];
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt11663228',
    type: 'movie',
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async (auth) => {
      tokens.push(auth.access_token);
      return EMPTY_LIBRARY();
    },
    postHistoryFn: async (auth, payload, onPost) => {
      tokens.push(auth.access_token);
      onPost({ movies: 1, shows: 0, status: 201, added: { movies: 1 } });
      return { movies: 1, shows: 0 };
    },
    mirrorFn: async (call) => {
      mirrorCalls.push(call);
      return { action: 'posted' };
    },
    dbg: () => {},
  });
  assert.equal(result.posted, true);
  assert.deepEqual(tokens, ['tk-token', 'tk-token']);
  assert.equal(mirrorCalls.length, 1);
  assert.equal(mirrorCalls[0].clientId, 'tk-client');
  assert.equal(mirrorCalls[0].item.imdb, 'tt11663228');
  assert.equal(mirrorCalls[0].item.season, undefined);
  assert.equal(mirrorCalls[0].item.episode, undefined);
  // No waitMirror asked: fired in the background, response says so.
  assert.deepEqual(result.mirror, { mirrored: false, reason: 'mirror-wait-off' });
});

test('mark: already-watched mark — the instant mirror does not fire', async (t) => {
  const dir = tempDir(t);
  // Watch Together on, but the movie is already on TK's Simkl —
  // the reconciler's mirror pass already covers it, so the Kai
  // path mirrors nothing.
  savePairs(
    [
      tkPair({
        watchTogether: true,
        mirrorSimkl: {
          access_token: 'ange-token',
          client_id: 'ange-client',
          refresh_token: 'ange-refresh',
          expires_at: FAR_FUTURE,
        },
      }),
    ],
    SECRET,
    dir,
  );
  const mirrorCalls = [];
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt11663228',
    type: 'movie',
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => ({ movies: new Set(['tt11663228']), shows: new Map() }),
    postHistoryFn: async () => {
      throw new Error('should not post');
    },
    mirrorFn: async (call) => {
      mirrorCalls.push(call);
      return { action: 'posted' };
    },
    dbg: () => {},
  });
  assert.equal(result.alreadyWatched, true);
  assert.equal(result.posted, false);
  assert.equal(mirrorCalls.length, 0);
  assert.deepEqual(result.mirror, { mirrored: false, reason: 'already-watched' });
});

function togetherPair() {
  return tkPair({
    watchTogether: true,
    mirrorSimkl: {
      access_token: 'ange-token',
      client_id: 'ange-client',
      refresh_token: 'ange-refresh',
      expires_at: FAR_FUTURE,
    },
  });
}

async function freshMark(t, { mirrorFn, waitMirror = true } = {}) {
  const dir = tempDir(t);
  savePairs([togetherPair()], SECRET, dir);
  const mirrorCalls = [];
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt11663228',
    type: 'movie',
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => EMPTY_LIBRARY(),
    postHistoryFn: async (auth, payload, onPost) => {
      onPost({ movies: 1, shows: 0, status: 201, added: { movies: 1 } });
      return { movies: 1, shows: 0 };
    },
    mirrorFn: async (call) => {
      mirrorCalls.push(call);
      return mirrorFn(call);
    },
    waitMirror,
    dbg: () => {},
  });
  return { result, mirrorCalls };
}

test('mark: waitMirror on, mirror posted — response says who it reached', async (t) => {
  const { result, mirrorCalls } = await freshMark(t, {
    mirrorFn: async () => ({ action: 'posted' }),
  });
  assert.equal(result.posted, true);
  assert.equal(result.alreadyWatched, false);
  assert.equal(mirrorCalls.length, 1);
  assert.deepEqual(result.mirror, { mirrored: true, reason: 'posted' });
});

test('mark: waitMirror on, mirror skipped — reported, own mark still ok', async (t) => {
  const { result, mirrorCalls } = await freshMark(t, {
    mirrorFn: async () => ({ action: 'none', reason: 'watch-together-off' }),
  });
  assert.equal(result.posted, true);
  assert.equal(mirrorCalls.length, 1);
  assert.deepEqual(result.mirror, { mirrored: false, reason: 'none:watch-together-off' });
});

test('mark: waitMirror on, mirror failed — reported, own mark still ok', async (t) => {
  const { result, mirrorCalls } = await freshMark(t, {
    mirrorFn: async () => ({ action: 'failed', reason: 'post-failed' }),
  });
  assert.equal(result.posted, true);
  assert.equal(mirrorCalls.length, 1);
  assert.deepEqual(result.mirror, { mirrored: false, reason: 'failed:post-failed' });
});

test('mark: waitMirror on, mirror throws — reported as failed, own mark still ok', async (t) => {
  const { result, mirrorCalls } = await freshMark(t, {
    mirrorFn: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(result.posted, true);
  assert.equal(mirrorCalls.length, 1);
  assert.deepEqual(result.mirror, { mirrored: false, reason: 'failed' });
});

test('mark: waitMirror on, already-watched — no mirror call, reported already-watched', async (t) => {
  const dir = tempDir(t);
  savePairs([togetherPair()], SECRET, dir);
  const mirrorCalls = [];
  const result = await kaiMark({
    pairName: 'TK',
    imdbId: 'tt11663228',
    type: 'movie',
    secret: SECRET,
    dataDir: dir,
    fetchLibraryFn: async () => ({ movies: new Set(['tt11663228']), shows: new Map() }),
    postHistoryFn: async () => {
      throw new Error('should not post');
    },
    mirrorFn: async (call) => {
      mirrorCalls.push(call);
      return { action: 'posted' };
    },
    waitMirror: true,
    dbg: () => {},
  });
  assert.equal(result.alreadyWatched, true);
  assert.equal(result.posted, false);
  assert.equal(mirrorCalls.length, 0);
  assert.deepEqual(result.mirror, { mirrored: false, reason: 'already-watched' });
});
