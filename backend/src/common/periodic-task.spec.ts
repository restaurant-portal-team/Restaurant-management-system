import { errorCode } from './error-code.js';
import { PeriodicTask } from './periodic-task.js';

describe('PeriodicTask', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never overlaps, continues after an error and stops after the running job', async () => {
    const errors: unknown[] = [];
    const finishers: (() => void)[] = [];
    let runs = 0;
    const task = new PeriodicTask(
      () => {
        runs += 1;
        if (runs === 1) return Promise.reject(new Error('first'));
        return new Promise<void>((resolve) => finishers.push(resolve));
      },
      1_000,
      (e) => errors.push(e),
    );
    task.start(0);
    task.start(0); // ignored
    await vi.advanceTimersByTimeAsync(0);
    expect([runs, errors.length]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runs).toBe(2); // the second run is still busy

    let stopped = false;
    const stopping = task.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finishers[0]?.();
    await stopping;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runs).toBe(2);
  });
});

describe('errorCode', () => {
  it('returns codes and names, never messages', () => {
    expect(errorCode(Object.assign(new Error('to a@b.example'), { name: 'AccessDenied' }))).toBe('AccessDenied');
    expect(errorCode({ code: 'P2034' })).toBe('P2034');
    expect(errorCode(new Error('secret a@b.example'))).toBe('UNKNOWN');
    expect(errorCode({ name: 'x y z' })).toBe('UNKNOWN');
    expect(errorCode('text')).toBe('UNKNOWN');
  });
});
