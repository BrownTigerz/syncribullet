import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadPairs, savePairs } from '../src/reconciler/pairs-store.mjs';
import {
  WatchTogetherToggleError,
  getWatchTogetherState,
  setWatchTogetherMode,
} from '../src/reconciler/watch-together-toggle.mjs';

const SECRET = 'test-secret-for-toggle-tests';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'simklstremio-toggle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseline(movies = [], shows = {}) {
  return {
    version: 1,
    capturedAt: '2026-11-01T12:00:00.000Z',
    movies,
    shows,
  };
}

function tkPair(overrides = {}) {
  return {
    name: 'TK',
    stremioAuthKey: 'stremio-key',
    simkl: { access_token: 'primary-token', client_id: 'primary-client' },
    watchTogether: true,
    mirrorSimkl: { access_token: 'mirror-token', client_id: 'mirror-client' },
    watchTogetherAppliedMode: 'on',
    watchTogetherBaseline: baseline(['tt0000001']),
    ...overrides,
  };
}

function angePair() {
  return {
    name: 'Ange',
    stremioAuthKey: 'ange-stremio-key',
    simkl: { access_token: 'ange-token', client_id: 'ange-client' },
    watchTogether: false,
    mirrorSimkl: null,
    watchTogetherBaseline: null,
  };
}

const capturedBaseline = {
  version: 1,
  capturedAt: '2026-12-24T21:00:00.000Z',
  movies: ['tt0000002'],
  shows: {},
};
const captureOk = async () => capturedBaseline;

test('state: no mirror pair means the toggle is unavailable', (t) => {
  const dataDir = tempDir(t);
  savePairs([angePair()], SECRET, dataDir);
  const state = getWatchTogetherState({ secret: SECRET, dataDir, env: {} });
  assert.equal(state.available, false);
  assert.equal(state.mode, null);
});

test('state: reports effective mode, pair flag, and starting point', (t) => {
  const dataDir = tempDir(t);
  savePairs([angePair(), tkPair()], SECRET, dataDir);
  const state = getWatchTogetherState({ secret: SECRET, dataDir, env: {} });
  assert.equal(state.available, true);
  assert.equal(state.pair, 'TK');
  assert.equal(state.mode, 'on');
  assert.equal(state.pairFlag, true);
  assert.equal(state.override, null);
  assert.equal(state.baselineCapturedAt, '2026-11-01T12:00:00.000Z');
});

test('state: the .env override wins over the pair flag', (t) => {
  const dataDir = tempDir(t);
  savePairs([tkPair()], SECRET, dataDir);
  const state = getWatchTogetherState({
    secret: SECRET,
    dataDir,
    env: { WATCH_TOGETHER: 'off' },
  });
  assert.equal(state.mode, 'off');
  assert.equal(state.pairFlag, true);
  assert.equal(state.override, 'off');
});

test('flip off drops the starting points and touches nothing else', async (t) => {
  const dataDir = tempDir(t);
  savePairs(
    [
      tkPair({
        watchTogetherSimklBaseline: {
          ...baseline([]),
          forBaselineCapturedAt: '2026-11-01T12:00:00.000Z',
        },
        watchTogetherSoloMarks: [
          { imdb: 'tt0000009', at: '2026-12-01T12:00:00.000Z' },
        ],
      }),
    ],
    SECRET,
    dataDir,
  );
  const result = await setWatchTogetherMode({
    mode: 'off',
    secret: SECRET,
    dataDir,
    env: {},
    captureBaselineFn: captureOk,
  });
  assert.equal(result.changed, true);
  assert.equal(result.mode, 'off');
  const stored = loadPairs(SECRET, dataDir)[0];
  assert.equal(stored.watchTogether, false);
  assert.equal(stored.watchTogetherBaseline, null);
  assert.equal(stored.watchTogetherSimklBaseline, null);
  assert.deepEqual(stored.watchTogetherSoloMarks, []);
  assert.equal(stored.watchTogetherAppliedMode, 'off');
  // Connections and tokens are exactly as saved.
  assert.equal(stored.stremioAuthKey, 'stremio-key');
  assert.equal(stored.simkl.access_token, 'primary-token');
  assert.equal(stored.mirrorSimkl.access_token, 'mirror-token');
});

test('flip on captures a fresh starting point at flip time', async (t) => {
  const dataDir = tempDir(t);
  savePairs(
    [
      tkPair({
        watchTogether: false,
        watchTogetherAppliedMode: 'off',
        watchTogetherBaseline: null,
      }),
    ],
    SECRET,
    dataDir,
  );
  const result = await setWatchTogetherMode({
    mode: 'on',
    secret: SECRET,
    dataDir,
    env: {},
    captureBaselineFn: captureOk,
  });
  assert.equal(result.changed, true);
  assert.equal(result.mode, 'on');
  assert.equal(result.baselineCapturedAt, capturedBaseline.capturedAt);
  const stored = loadPairs(SECRET, dataDir)[0];
  assert.equal(stored.watchTogether, true);
  assert.deepEqual(stored.watchTogetherBaseline, capturedBaseline);
  assert.equal(stored.watchTogetherSimklBaseline, null);
  assert.deepEqual(stored.watchTogetherSoloMarks, []);
  assert.equal(stored.watchTogetherAppliedMode, 'on');
});

test('flip on when already on is a no-op and never moves the starting point', async (t) => {
  const dataDir = tempDir(t);
  savePairs([tkPair()], SECRET, dataDir);
  let captures = 0;
  const result = await setWatchTogetherMode({
    mode: 'on',
    secret: SECRET,
    dataDir,
    env: {},
    captureBaselineFn: async () => {
      captures++;
      return capturedBaseline;
    },
  });
  assert.equal(result.changed, false);
  assert.equal(result.mode, 'on');
  assert.equal(captures, 0);
  const stored = loadPairs(SECRET, dataDir)[0];
  assert.equal(
    stored.watchTogetherBaseline.capturedAt,
    '2026-11-01T12:00:00.000Z',
  );
});

test('flip on with a missing starting point repairs it', async (t) => {
  const dataDir = tempDir(t);
  savePairs([tkPair({ watchTogetherBaseline: null })], SECRET, dataDir);
  const result = await setWatchTogetherMode({
    mode: 'on',
    secret: SECRET,
    dataDir,
    env: {},
    captureBaselineFn: captureOk,
  });
  assert.equal(result.changed, true);
  const stored = loadPairs(SECRET, dataDir)[0];
  assert.deepEqual(stored.watchTogetherBaseline, capturedBaseline);
});

test('flip is refused while the .env override is in charge', async (t) => {
  const dataDir = tempDir(t);
  savePairs([tkPair()], SECRET, dataDir);
  await assert.rejects(
    setWatchTogetherMode({
      mode: 'off',
      secret: SECRET,
      dataDir,
      env: { WATCH_TOGETHER: 'on' },
      captureBaselineFn: captureOk,
    }),
    (e) =>
      e instanceof WatchTogetherToggleError &&
      e.status === 409 &&
      /WATCH_TOGETHER/.test(e.message),
  );
  const stored = loadPairs(SECRET, dataDir)[0];
  assert.equal(stored.watchTogether, true);
  assert.equal(
    stored.watchTogetherBaseline.capturedAt,
    '2026-11-01T12:00:00.000Z',
  );
});

test('flip on fails closed when the starting point cannot be captured', async (t) => {
  const dataDir = tempDir(t);
  savePairs(
    [
      tkPair({
        watchTogether: false,
        watchTogetherAppliedMode: 'off',
        watchTogetherBaseline: null,
      }),
    ],
    SECRET,
    dataDir,
  );
  await assert.rejects(
    setWatchTogetherMode({
      mode: 'on',
      secret: SECRET,
      dataDir,
      env: {},
      captureBaselineFn: async () => {
        throw new Error('Stremio unreachable');
      },
    }),
    (e) => e instanceof WatchTogetherToggleError && e.status === 502,
  );
  const stored = loadPairs(SECRET, dataDir)[0];
  assert.equal(stored.watchTogether, false);
  assert.equal(stored.watchTogetherBaseline, null);
});

test('flip with no mirror pair is refused with setup guidance', async (t) => {
  const dataDir = tempDir(t);
  savePairs([angePair()], SECRET, dataDir);
  await assert.rejects(
    setWatchTogetherMode({
      mode: 'on',
      secret: SECRET,
      dataDir,
      env: {},
      captureBaselineFn: captureOk,
    }),
    (e) => e instanceof WatchTogetherToggleError && e.status === 409,
  );
});
