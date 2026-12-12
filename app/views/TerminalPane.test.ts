// The pane's tests that need the core run in renders.test.tsx: one native app per process.
import { expect, jest, test } from "bun:test";
import { endPress, holdKey, releaseKey } from "./TerminalPane";

// Android repeats a held key every 50 ms (ViewConfiguration.getKeyRepeatDelay).
test("a held key of the extra row goes again every 50 ms until the finger lifts", () => {
  jest.useFakeTimers();
  try {
    let sent = 0;
    holdKey(() => sent++);
    expect(sent).toBe(1);
    jest.advanceTimersByTime(500);
    expect(sent).toBe(11);
    releaseKey();
    jest.advanceTimersByTime(500);
    expect(sent).toBe(11);
  } finally {
    jest.useRealTimers();
  }
});

// No release comes once the window lost the focus or went to the background.
test("a held key stops when the window loses the focus", () => {
  jest.useFakeTimers();
  try {
    let sent = 0;
    holdKey(() => sent++);
    endPress();
    jest.advanceTimersByTime(500);
    expect(sent).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});
