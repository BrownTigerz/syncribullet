import { $, component$, useSignal, useVisibleTask$ } from '@builder.io/qwik';

interface WatchTogetherState {
  ok: boolean;
  available: boolean;
  pair: string | null;
  mode: 'on' | 'off' | null;
  pairFlag: boolean | null;
  override: 'on' | 'off' | null;
  baselineCapturedAt: string | null;
  changed?: boolean;
  error?: string;
}

/**
 * Big Solo / Together toggle at the top of the configure page.
 * Flipping Watch Together used to mean re-saving the pair under
 * "Save Pair To Server" — which rebuilds the record from whatever
 * connections this browser holds and looks dangerous when they show
 * "Not Connected". This button only flips the mode on the server
 * (POST /api/watch-together): no re-auth, no re-save, nothing else
 * touched. It renders only when a pair with a mirror account is
 * saved; first-time setup still happens under Save Pair below.
 */
export default component$(() => {
  const state = useSignal<WatchTogetherState | null>(null);
  const busy = useSignal(false);
  const message = useSignal('');

  const refresh = $(async () => {
    try {
      const response = await fetch('/api/watch-together');
      const data = (await response.json()) as WatchTogetherState;
      if (data?.ok) {
        state.value = data;
      }
    } catch {
      /**/
    }
  });

  useVisibleTask$(async () => {
    await refresh();
  });

  const flip = $(async () => {
    if (!state.value?.available || busy.value) {
      return;
    }
    busy.value = true;
    message.value = '';
    try {
      const response = await fetch('/api/watch-together', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: state.value.mode === 'on' ? 'off' : 'on',
        }),
      });
      const data = (await response.json().catch(() => ({}))) as WatchTogetherState;
      if (response.ok && data.ok) {
        state.value = data;
        message.value =
          data.mode === 'on'
            ? 'Watch Together is on. Things watched from now on also land on the mirror Simkl.'
            : 'Solo. Watches stay on your Simkl only.';
      } else {
        message.value = data.error || `Flip failed: ${response.status}`;
        await refresh();
      }
    } catch (e) {
      message.value = `Flip failed: ${(e as Error).message}`;
    } finally {
      busy.value = false;
    }
  });

  if (!state.value?.available) {
    return null;
  }

  const together = state.value.mode === 'on';

  return (
    <div class="flex flex-col gap-3 items-center px-4 sm:px-6 lg:px-[10%]">
      <h2 class="font-bold text-3xl">Watch Together</h2>
      <button
        type="button"
        disabled={busy.value}
        onClick$={flip}
        class={
          'inline-flex items-center py-4 px-10 text-2xl font-bold text-center rounded-full border border-outline ' +
          (together ? 'bg-primary/60' : 'bg-primary/20')
        }
      >
        {busy.value
          ? 'Switching…'
          : together
            ? 'Together — Tap For Solo'
            : 'Solo — Tap For Together'}
      </button>
      <span class="text-on-surface-variant text-center max-w-full">
        {together
          ? `Things ${state.value.pair || 'TK'} watches also land on the mirror Simkl.`
          : 'Watches stay on your Simkl only.'}
        {together && state.value.baselineCapturedAt
          ? ` Starting point saved ${state.value.baselineCapturedAt}.`
          : ''}
        {state.value.override
          ? ` Forced ${state.value.override} by WATCH_TOGETHER in the server .env file.`
          : ''}
      </span>
      {message.value && <p class="text-center">{message.value}</p>}
    </div>
  );
});
