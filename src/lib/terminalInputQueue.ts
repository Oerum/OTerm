export interface GenerationInputSlot {
  readonly queueKey: string;
  readonly originSessionId: string | null;
  readonly originGeneration: number;
  /** Monotonic per-pane interactive-role incarnation captured synchronously at enqueue. */
  readonly originRoleIncarnation: number;
  readonly previous: Promise<void>;
  release(): void;
}

export interface GenerationInputQueue {
  reserve(originSessionId: string | null, originGeneration: number): GenerationInputSlot;
  /** Current monotonic per-pane interactive-role incarnation (bumped on observable role transitions). */
  roleIncarnation(): number;
  /** Advance the per-pane interactive-role incarnation on an observable role transition. */
  advanceRoleIncarnation(): number;
  /** Number of generation keys with an unsettled FIFO tail (for diagnostics/tests). */
  pendingCount(): number;
}

/**
 * Per-generation FIFO queue for terminal input producers (keyboard, clipboard, path insertion,
 * autocomplete, composer submit, and programmatic commands).
 *
 * Invariants:
 * - A pane generation shares one ordered FIFO chain across its initial `null -> first sessionId`
 *   bind so pre-bind deferred operations stay ordered ahead of post-bind inputs, while distinct
 *   generations remain isolated and never pin replacement sessions.
 * - Each slot retains `originSessionId`, `originGeneration`, and `originRoleIncarnation` so
 *   guarded callers reject stale operations on session replacement, generation retirement, or
 *   observable interactive-role retirement/re-promotion within the same PTY.
 * - A generation's tail mapping stays in the map until BOTH its full predecessor chain AND the
 *   tail operation itself have settled; short-circuiting a later slot can never drop an active tail.
 */
export function createGenerationInputQueue(): GenerationInputQueue {
  const tails = new Map<string, Promise<void>>();
  let currentRoleIncarnation = 0;

  return {
    reserve(originSessionId, originGeneration) {
      const queueKey = String(originGeneration);
      const originRoleIncarnation = currentRoleIncarnation;
      const previous = tails.get(queueKey);
      let previousSettled = previous === undefined;

      let resolveCurrent!: () => void;
      const currentDone = new Promise<void>((resolve) => {
        resolveCurrent = resolve;
      });

      const clearIfTail = () => {
        if (tails.get(queueKey) === nextChain) {
          tails.delete(queueKey);
        }
      };

      const previousPromise = previous ?? Promise.resolve();
      const nextChain =
        previous === undefined
          ? currentDone
          : previous.catch(() => {}).then(() => {
              previousSettled = true;
              return currentDone;
            });
      tails.set(queueKey, nextChain);
      void nextChain.finally(clearIfTail);

      let released = false;
      return {
        queueKey,
        originSessionId,
        originGeneration,
        originRoleIncarnation,
        previous: previousPromise,
        release() {
          if (released) return;
          released = true;
          resolveCurrent();
          if (previousSettled) {
            clearIfTail();
          }
        },
      };
    },

    roleIncarnation() {
      return currentRoleIncarnation;
    },

    advanceRoleIncarnation() {
      currentRoleIncarnation += 1;
      return currentRoleIncarnation;
    },

    pendingCount() {
      return tails.size;
    },
  };
}
