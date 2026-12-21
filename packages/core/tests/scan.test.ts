import { abortReason, createScan, whenAborted } from "#core/scan";

function scan() {
  return createScan(1, 0, () => undefined);
}

describe("createScan", () => {
  test("starts unaborted and keeps the first reason it is aborted with", () => {
    const fresh = scan();
    expect(abortReason(fresh)).toBeUndefined();
    fresh.abort("blocked");
    fresh.abort("deadline");
    expect(fresh.signal.aborted).toBe(true);
    expect(abortReason(fresh)).toBe("blocked");
  });
});

describe("whenAborted", () => {
  test("runs the undo once, when the scan is aborted", () => {
    const running = scan();
    const undo = vi.fn();
    whenAborted(running, undo);
    expect(undo).not.toHaveBeenCalled();
    running.abort("blocked");
    running.abort("again");
    expect(undo).toHaveBeenCalledTimes(1);
  });

  test("runs the undo at once for a scan already aborted", () => {
    const aborted = scan();
    aborted.abort("blocked");
    const undo = vi.fn();
    whenAborted(aborted, undo);
    expect(undo).toHaveBeenCalledTimes(1);
  });
});
