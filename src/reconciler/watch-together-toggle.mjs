// Dedicated Watch Together toggle — flip Solo/Together without
// re-saving the pair.
//
// The configure page's Save Pair flow rebuilds the whole pair record
// from whatever connections the browser currently holds, which makes
// a simple mode flip look (and be) dangerous: the page can show
// "Not Connected" while the server pair is fine. This module is the
// safe path: it touches only the Watch Together fields of the stored
// pair that carries a mirror account, and nothing else — no tokens,
// no connections, no re-auth.
//
// Starting-point rule, identical to every other switch path:
// - off -> on captures a fresh starting point at flip time, so solo
//   watches from before the flip never mirror later. If the capture
//   fails, the mode stays off — fail closed.
// - on -> on changes nothing; the starting point never moves on a
//   re-flip or a restart. (On with a missing/invalid starting point
//   is the one repair case: flipping on again captures one.)
// - on -> off drops the starting points and the solo-marks ledger,
//   matching the save flow's off semantics.
//
// The WATCH_TOGETHER .env override still wins over the pair flag
// (effectiveWatchTogether), and the reconciler is a separate process
// reading the same container env — this toggle cannot unset it. So
// while the override is set, flipping is refused with a clear error
// instead of silently changing a flag that has no effect. Blank
// WATCH_TOGETHER in .env once, restart, and the toggle is in charge.

import { getDataDir, loadPairs, updatePairWatchTogether } from './pairs-store.mjs';
import {
  captureWatchTogetherBaseline,
  effectiveWatchTogether,
  isWatchTogetherBaseline,
  watchTogetherOverride,
} from './watch-together-baseline.mjs';

export class WatchTogetherToggleError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'WatchTogetherToggleError';
    this.status = status;
  }
}

/** The pair the toggle controls: the one carrying a mirror account. */
function findTogglePair(pairs) {
  return (pairs || []).find(
    (pair) => pair?.mirrorSimkl?.access_token && pair?.mirrorSimkl?.client_id,
  );
}

function stateFor(pair, env) {
  const override = watchTogetherOverride(env);
  return {
    ok: true,
    available: !!pair,
    pair: pair ? pair.name : null,
    // The mode actually in effect right now (override wins).
    mode: pair ? (effectiveWatchTogether(pair, env) ? 'on' : 'off') : null,
    pairFlag: pair ? !!pair.watchTogether : null,
    override: override === null ? null : override ? 'on' : 'off',
    baselineCapturedAt:
      pair && isWatchTogetherBaseline(pair.watchTogetherBaseline)
        ? pair.watchTogetherBaseline.capturedAt
        : null,
  };
}

/**
 * Current toggle state for the configure-page button and any
 * dashboard tile: { ok, available, pair, mode, pairFlag, override,
 * baselineCapturedAt }. No tokens, ever.
 */
export function getWatchTogetherState({
  secret,
  dataDir = getDataDir(),
  env = process.env,
  loadPairsFn = loadPairs,
} = {}) {
  const pairs = loadPairsFn(secret, dataDir);
  return stateFor(findTogglePair(pairs), env);
}

/**
 * Flip the mode. `mode` is 'on' (Together) or 'off' (Solo).
 * Returns the new state plus `changed` — false when the pair was
 * already in the requested mode (starting point untouched).
 * Throws WatchTogetherToggleError (with HTTP status) when there is
 * no mirror pair, the .env override is in charge, or the starting
 * point cannot be captured on an off -> on flip.
 */
export async function setWatchTogetherMode({
  mode,
  secret,
  dataDir = getDataDir(),
  env = process.env,
  loadPairsFn = loadPairs,
  updatePairFn = updatePairWatchTogether,
  captureBaselineFn = captureWatchTogetherBaseline,
} = {}) {
  if (mode !== 'on' && mode !== 'off') {
    throw new WatchTogetherToggleError(
      400,
      "Mode must be 'on' (Together) or 'off' (Solo)",
    );
  }
  const pairs = loadPairsFn(secret, dataDir);
  const pair = findTogglePair(pairs);
  if (!pair) {
    throw new WatchTogetherToggleError(
      409,
      'No pair with a mirror Simkl account is saved on this server yet. Set Watch Together up once under Save Pair To Server, then this toggle can flip it.',
    );
  }
  const override = watchTogetherOverride(env);
  if (override !== null) {
    throw new WatchTogetherToggleError(
      409,
      `Watch Together is currently forced ${override ? 'on' : 'off'} by WATCH_TOGETHER in the server .env file, so this toggle cannot change it. Blank WATCH_TOGETHER in .env, restart the container once, and the toggle takes over.`,
    );
  }

  const wantOn = mode === 'on';
  const isOn = !!pair.watchTogether;
  const hasBaseline = isWatchTogetherBaseline(pair.watchTogetherBaseline);

  if (wantOn === isOn && (!wantOn || hasBaseline)) {
    // Already in the requested mode. The starting point never moves
    // on a re-flip — this is a pure no-op.
    return { ...stateFor(pair, env), changed: false };
  }

  if (!wantOn) {
    updatePairFn(
      pair.name,
      {
        watchTogether: false,
        baseline: null,
        simklBaseline: null,
        soloMarks: [],
        appliedMode: 'off',
      },
      secret,
      dataDir,
    );
    return {
      ...stateFor({ ...pair, watchTogether: false, watchTogetherBaseline: null }, env),
      changed: true,
    };
  }

  // off -> on (or on with a missing starting point — the repair
  // case): capture the starting point first. Nothing is written
  // until the capture succeeds, so a failure leaves the mode off.
  let baseline;
  try {
    baseline = await captureBaselineFn(pair.stremioAuthKey);
  } catch (e) {
    throw new WatchTogetherToggleError(
      502,
      `Watch Together was not switched on because its starting point could not be captured. ${e.message}`,
    );
  }
  updatePairFn(
    pair.name,
    {
      watchTogether: true,
      baseline,
      // The Simkl (manual-mark) starting point is recaptured by the
      // reconciler on its next run, tagged to this baseline; manual
      // marks mirror from the run after. Solo marks from before the
      // flip are inside the new starting point, so the ledger resets.
      simklBaseline: null,
      soloMarks: [],
      appliedMode: 'on',
    },
    secret,
    dataDir,
  );
  return {
    ...stateFor(
      { ...pair, watchTogether: true, watchTogetherBaseline: baseline },
      env,
    ),
    changed: true,
  };
}
