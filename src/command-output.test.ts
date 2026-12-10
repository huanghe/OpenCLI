import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureCommandOutput, type CommandOutputCapture, emitFailure, emitResult } from './command-output.js';
import { withSearchResultMetadata } from './search-result.js';
import { CliError, RateLimitError, WriteOutcomeUnknownError } from './errors.js';
let output: ReturnType<typeof vi.spyOn>;
beforeEach(() => { output = vi.spyOn(console, 'log').mockImplementation(() => {}); process.exitCode = undefined; });
afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });
const result = () => JSON.parse(output.mock.calls.at(-1)![0]);
describe('CLI result contract', () => {
  it.each([null, undefined, [], { nested: { ok: false } }, 'text'])('wraps success without interpreting business data: %s', data => {
    emitResult(data); expect(result()).toEqual({ ok: true, data: data ?? null });
    expect(output).toHaveBeenCalledTimes(1);
  });
  it('adds search completion information without changing the data array', () => {
    const rows = [{ title: 'first' }];
    emitResult(withSearchResultMetadata(rows, 10, 'page-cap', 'partial'));
    expect(result()).toEqual({
      ok: true,
      data: rows,
      meta: { search: { status: 'partial', stopReason: 'page-cap', requested: 10, returned: 1 } },
    });
  });
  it('emits a known rate limit deadline and an unknown write outcome', () => {
    emitFailure(new RateLimitError('Slow down', { retryAfterSeconds: 12 }));
    expect(result().error).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 12, exitCode: 75 });
    emitFailure(new WriteOutcomeUnknownError('Could not confirm', 'Check the target first'));
    expect(result().error).toMatchObject({ code: 'outcome_unknown', outcome: 'unknown', exitCode: 1 });
  });
  it('preserves recovery fields on target and network errors', () => {
    emitFailure({ code: 'option_not_found', message: 'Choose an option', available: ['A'], available_keys: ['key'], candidates: ['#a'], matches_n: 2 });
    expect(result()).toMatchObject({ ok: false, error: { code: 'option_not_found', available: ['A'], available_keys: ['key'], candidates: ['#a'], matches_n: 2 } });
    expect(process.exitCode).toBe(1);
  });
  it('preserves typed exit codes and emits hint once', () => {
    emitFailure(new CliError('ARGUMENT', 'Invalid argument', 'Read help', 2));
    expect(result().error).toMatchObject({ code: 'ARGUMENT', hint: 'Read help', exitCode: 2 });
    expect(result().error).not.toHaveProperty('help');
    expect(process.exitCode).toBe(2);
  });
  it('preserves trace locations when forwarding a child CLI failure', () => {
    const trace = { traceId: 'test', dir: '/tmp/test', summaryPath: '/tmp/test/summary.md', receiptPath: '/tmp/test/receipt.json', status: 'failed' };
    emitFailure({ ok: false, error: { code: 'ARGUMENT', message: 'Invalid input', hint: 'Use --help', exitCode: 2 }, trace });
    expect(result()).toMatchObject({ ok: false, error: { code: 'ARGUMENT', hint: 'Use --help', exitCode: 2 }, trace });
  });
  it('keeps malformed error codes from breaking serialization', () => {
    emitFailure({ code: 42, message: 'External adapter failure' });
    expect(result().error).toMatchObject({ code: 'UNKNOWN', message: 'External adapter failure' });
  });
  it('matches explicitly selected exit codes in the envelope', () => {
    emitFailure('Missing value', 2);
    expect(result().error).toMatchObject({ code: 'usage_error', exitCode: 2 });
    expect(process.exitCode).toBe(2);
  });
  it.each(['command_result_unknown', 'command_lost', 'result_evicted', 'outcome_unknown', 'detached_mid_command', 'cdp_timeout'])('marks unknown write outcomes: %s', code => {
    emitFailure({ code, message: 'Inspect state before retrying' });
    expect(result().error.outcome).toBe('unknown');
  });
});

it('isolates concurrent output captures and does not retain unrelated output', async () => {
  const first: CommandOutputCapture = {}, second: CommandOutputCapture = {};
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = captureCommandOutput(first, async () => { emitResult('first'); await gate; emitResult('last'); });
  await captureCommandOutput(second, async () => { emitFailure(new CliError('TEST', 'failure')); release(); });
  await pending;
  emitResult('outside');
  expect(first).toEqual({ result: 'last' });
  expect(second).toMatchObject({ error: { code: 'TEST', message: 'failure' } });
  expect(second.result).toBeUndefined();
});
