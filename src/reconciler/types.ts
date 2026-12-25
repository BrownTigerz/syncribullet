/**
 * Shared types for the SimklStremio pair store.
 * The runtime implementation is pairs-store.mjs (plain ESM, shared with
 * the headless reconciler process); these interfaces describe its data.
 */
export interface SimklStremioPairAuth {
  access_token: string;
  client_id: string;
  refresh_token?: string;
  expires_at?: number;
}

export interface WatchTogetherBaseline {
  version: 1;
  capturedAt: string;
  movies: string[];
  shows: Record<string, string[]>;
}

export interface SimklStremioPair {
  name: string;
  stremioAuthKey: string;
  simkl: SimklStremioPairAuth;
  watchTogether?: boolean;
  mirrorSimkl?: SimklStremioPairAuth | null;
  /**
   * The effective Watch Together mode the reconciler last applied
   * ('on' | 'off'), maintained by the reconciler (pairs-store.mjs) so
   * a fresh baseline is captured only on a real off->on switch.
   * Absent until the reconciler first derives it; a configure-page
   * save rebuilds the record without it.
   */
  watchTogetherAppliedMode?: 'on' | 'off';
  watchTogetherBaseline?: WatchTogetherBaseline | null;
  /**
   * Manual-mark starting point: the pair's own Simkl watched set at
   * switch-on, tagged with the Stremio baseline it belongs to.
   * Maintained by the reconciler (see watch-together-baseline.mjs).
   */
  watchTogetherSimklBaseline?:
    | (WatchTogetherBaseline & { forBaselineCapturedAt: string })
    | null;
  /**
   * Marks this server made as solo (Einthusan solo); the reconciler
   * subtracts them from manual-mark mirror candidates.
   */
  watchTogetherSoloMarks?: Array<{
    imdb: string;
    season?: number;
    episode?: number;
    at: string;
  }>;
  updatedAt?: string;
}
