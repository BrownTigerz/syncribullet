import type { RequestHandler } from '@builder.io/qwik-city';

import {
  WatchTogetherToggleError,
  getWatchTogetherState,
  setWatchTogetherMode,
} from '~/reconciler/watch-together-toggle.mjs';

const getSecret = (env: { get: (key: string) => string | undefined }) => {
  const secret = env.get('PRIVATE_ENCRYPTION_KEY');
  if (!secret) {
    // Same rule as /api/pairs: pair tokens must never be touched
    // without the server's real encryption key.
    throw new Error('PRIVATE_ENCRYPTION_KEY is not set on the server');
  }
  return secret;
};

type JsonFn = (status: number, data: unknown) => void;

const respond = async (json: JsonFn, run: () => Promise<unknown>) => {
  try {
    json(200, await run());
  } catch (e) {
    if (e instanceof WatchTogetherToggleError) {
      json(e.status, { ok: false, error: e.message });
    } else {
      json(500, { ok: false, error: (e as Error).message });
    }
  }
};

/**
 * Dedicated Watch Together toggle — flip Solo/Together without
 * re-saving the pair or reconnecting anything. Only the Watch
 * Together fields of the stored mirror pair are touched.
 *
 * GET  -> { ok, available, pair, mode, pairFlag, override,
 *           baselineCapturedAt }
 *         mode is the mode actually in effect ('on' | 'off');
 *         override is 'on' | 'off' | null (the WATCH_TOGETHER .env
 *         switch). A dashboard tile can read this live and link to
 *         /configure for the button.
 * POST { mode: 'on' | 'off' } -> the new state plus `changed`.
 *         off -> on captures a fresh starting point first and fails
 *         closed (mode stays off) if it cannot. While the .env
 *         override is set, flipping is refused with an explanation
 *         instead of silently doing nothing.
 *
 * Like /api/pairs and /api/kai this route has no login of its own —
 * LAN / loopback only, never expose this server publicly.
 */
export const onGet: RequestHandler = async ({ json, env }) => {
  await respond(json, async () =>
    getWatchTogetherState({
      secret: getSecret(env),
      env: { WATCH_TOGETHER: env.get('WATCH_TOGETHER') },
    }),
  );
};

export const onPost: RequestHandler = async ({ json, env, parseBody }) => {
  const body = (await parseBody()) as { mode?: string } | null;
  if (!body || typeof body !== 'object' || !body.mode) {
    json(400, { ok: false, error: "Missing mode — use 'on' or 'off'" });
    return;
  }
  await respond(json, () =>
    setWatchTogetherMode({
      mode: body.mode,
      secret: getSecret(env),
      env: { WATCH_TOGETHER: env.get('WATCH_TOGETHER') },
    }),
  );
};
