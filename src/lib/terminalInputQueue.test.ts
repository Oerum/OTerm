import { describe, expect, it } from "vitest";
import { createGenerationInputQueue } from "./terminalInputQueue";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("createGenerationInputQueue", () => {
  it("retains the FIFO tail when a later slot settles early before an unsettled predecessor", async () => {
    const queue = createGenerationInputQueue();
    const order: string[] = [];

    const first = queue.reserve("s1", 1);
    const second = queue.reserve("s1", 1);

    // Second slot short-circuits (empty/rejected/canceled) while first is still pending.
    second.release();
    await tick();
    expect(queue.pendingCount()).toBe(1);

    // Third slot reserved AFTER second released must still wait behind first!
    const third = queue.reserve("s1", 1);
    const thirdRun = third.previous.then(() => {
      order.push("third");
      third.release();
    });

    await tick();
    expect(order).toEqual([]);

    order.push("first");
    first.release();
    await thirdRun;
    await tick();

    expect(order).toEqual(["first", "third"]);
    expect(queue.pendingCount()).toBe(0);
  });

  it("isolates retired generations and distinct sessions while cleaning up settled tails", async () => {
    const queue = createGenerationInputQueue();
    const events: string[] = [];

    const oldGen = queue.reserve("s1", 1);
    const newGen = queue.reserve("s2", 2);
    expect(queue.pendingCount()).toBe(2);

    // Replacement generation proceeds immediately even while old generation is blocked.
    await newGen.previous;
    events.push("newGen");
    newGen.release();
    await tick();
    expect(events).toEqual(["newGen"]);
    expect(queue.pendingCount()).toBe(1);

    // Idempotent release on old generation drains cleanly with zero leak.
    oldGen.release();
    oldGen.release();
    await tick();
    expect(queue.pendingCount()).toBe(0);
  });

  it("keeps one ordered chain across null -> first sessionId bind within the same generation without pinning a new generation (P6 §2)", async () => {
    const queue = createGenerationInputQueue();
    const order: string[] = [];

    const preBind = queue.reserve(null, 10);
    const postBind = queue.reserve("session-b", 10);
    const nextGen = queue.reserve("session-c", 11);

    expect(preBind.queueKey).toBe(postBind.queueKey);
    expect(preBind.originSessionId).toBeNull();
    expect(postBind.originSessionId).toBe("session-b");
    expect(queue.pendingCount()).toBe(2);

    // Distinct replacement generation is never blocked by generation 10.
    await nextGen.previous;
    order.push("nextGen");
    nextGen.release();

    const postBindRun = postBind.previous.then(() => {
      order.push("postBind");
      postBind.release();
    });
    await tick();
    expect(order).toEqual(["nextGen"]);

    order.push("preBind");
    preBind.release();
    await postBindRun;
    await tick();

    expect(order).toEqual(["nextGen", "preBind", "postBind"]);
    expect(queue.pendingCount()).toBe(0);
  });

  it("snapshots monotonic per-pane role incarnations on reserved slots across same-PTY role restarts (P12)", async () => {
    const queue = createGenerationInputQueue();
    expect(queue.roleIncarnation()).toBe(0);

    const slotBefore = queue.reserve("s1", 10);
    expect(slotBefore.originRoleIncarnation).toBe(0);

    // Observable exit -> re-promotion advances role incarnation twice (0 -> 1 -> 2).
    expect(queue.advanceRoleIncarnation()).toBe(1);
    const slotShell = queue.reserve("s1", 10);
    expect(slotShell.originRoleIncarnation).toBe(1);

    expect(queue.advanceRoleIncarnation()).toBe(2);
    const slotAfter = queue.reserve("s1", 10);
    expect(slotAfter.originRoleIncarnation).toBe(2);

    expect(slotBefore.originRoleIncarnation).not.toBe(queue.roleIncarnation());
    expect(slotAfter.originRoleIncarnation).toBe(queue.roleIncarnation());

    slotBefore.release();
    slotShell.release();
    slotAfter.release();
    await tick();
    expect(queue.pendingCount()).toBe(0);
  });
});
