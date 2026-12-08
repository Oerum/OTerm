type RefreshIntent = { full: boolean; explicit: boolean; scope?: string };

export function createGitRefreshQueue(run: (intent: RefreshIntent) => Promise<void>) {
  let active: Promise<void> | null = null;
  let pending: Promise<void> | null = null;
  let pendingIntent: RefreshIntent | null = null;
  let disposed = false;

  function start(intent: RefreshIntent) {
    const request = Promise.resolve().then(() => {
      if (!disposed) return run(intent);
    });
    active = request;
    const clear = () => { active = null; };
    void request.then(clear, clear);
    return request;
  }

  function refresh(full = false, explicit = false, scope?: string): Promise<void> {
    if (disposed) return Promise.resolve();
    const intent = { full, explicit, scope };
    if (!active && !pending) return start(intent);
    if (pendingIntent && pendingIntent.scope === scope) {
      intent.full ||= pendingIntent.full;
      intent.explicit ||= pendingIntent.explicit;
    }
    pendingIntent = intent;
    if (pending) return pending;
    const next = () => {
      const request = pendingIntent!;
      pendingIntent = null;
      pending = null;
      if (!disposed) return start(request);
    };
    pending = active!.then(next, next);
    return pending;
  }

  return {
    refresh,
    busy: () => active !== null || pending !== null,
    dispose: () => { disposed = true; },
  };
}
