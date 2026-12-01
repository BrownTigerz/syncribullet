import type { RequestHandler } from '@builder.io/qwik-city';

import { KaiError, kaiMark } from '~/reconciler/kai.mjs';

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
    if (e instanceof KaiError) {
      json(e.status, { ok: false, error: e.message });
    } else {
      json(500, { ok: false, error: (e as Error).message });
    }
  }
};

/**
 * Stremio Kai percentage-marking API, driven by the simkl-mark Lua
 * script inside Kai's MPV player (Kai Simkl Mark zip).
 *
 * POST { action: 'mark', pairName, imdbId, type: 'movie' | 'show',
 *        season, episode, percent, waitMirror }
 *
 * The script — not this server — decides when the mark fires: it
 * watches playback position ÷ duration in the player and posts once
 * when TK's threshold is crossed. The mark lands on the named
 * pair's own Simkl only, deduped against that pair's library first;
 * on a fresh post the instant Watch Together mirror also fires
 * (same live mirror the addon picks use), so a Kai mark mirrors to
 * the pair's mirror account at the Kai threshold instead of waiting
 * for the reconciler. `waitMirror` (set in the script's conf via
 * its settings editor) asks the server to wait for the mirror and
 * report mirror: { mirrored, reason } in the response, so the
 * script's toast can name who the mark reached; without it the
 * mirror fires in the background exactly as before. Like /api/pairs
 * and /api/einthusan this route has no login of its own — LAN /
 * loopback only, never expose this server publicly.
 */
export const onPost: RequestHandler = async ({ json, env, parseBody }) => {
  const body = (await parseBody()) as {
    action?: string;
    pairName?: string;
    imdbId?: string;
    type?: string;
    season?: number;
    episode?: number;
    percent?: number;
    waitMirror?: boolean;
  } | null;
  if (!body || typeof body !== 'object' || !body.action) {
    json(400, { ok: false, error: 'Missing request body or action' });
    return;
  }

  if (body.action === 'mark') {
    let secret: string;
    try {
      secret = getSecret(env);
    } catch (e) {
      json(500, { ok: false, error: (e as Error).message });
      return;
    }
    await respond(json, () =>
      kaiMark({
        pairName: body.pairName || '',
        imdbId: body.imdbId || '',
        type: body.type || '',
        season: body.season,
        episode: body.episode,
        percent: body.percent,
        waitMirror: body.waitMirror === true,
        secret,
      }),
    );
    return;
  }
  json(400, { ok: false, error: 'Unknown action — use mark' });
};
