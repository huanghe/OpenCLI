import { DAEMON_HOST, DEFAULT_DAEMON_PORT, isIgnorableDaemonPortEnv, unsupportedDaemonPortEnvMessage } from '../constants.js';
import type { SessionLeaseHolder } from '../session-lease.js';

export interface DaemonSessionActivity {
  key: string;
  pid: number | null;
  command: string;
  lastActivityAt: number;
  inFlight: boolean;
}

const DAEMON_PORT = DEFAULT_DAEMON_PORT;
const DAEMON_URL = `http://${DAEMON_HOST}:${DAEMON_PORT}`;
const OPENCLI_HEADERS = { 'X-OpenCLI': '1' };

class UnsupportedDaemonPortEnvError extends Error {
  constructor(value: string) {
    super(unsupportedDaemonPortEnvMessage(value));
    this.name = 'UnsupportedDaemonPortEnvError';
  }
}

function assertSupportedDaemonPortEnv(): void {
  const value = process.env.OPENCLI_DAEMON_PORT;
  if (!isIgnorableDaemonPortEnv(value)) throw new UnsupportedDaemonPortEnvError(value!);
}

export interface DaemonStatus {
  ok: boolean;
  pid: number;
  uptime: number;
  daemonVersion?: string;
  extensionConnected: boolean;
  extensionVersion?: string;
  extensionCompatRange?: string;
  contextId?: string;
  profileRequired?: boolean;
  profileDisconnected?: boolean;
  profiles?: BrowserProfileStatus[];
  pending: number;
  sessionLeases?: Array<{ key: string } & SessionLeaseHolder>;
  sessionActivity?: DaemonSessionActivity[];
  commandResultUnknown?: number;
  staleLeasesReclaimed?: number;
  staleSlotsReclaimed?: number;
  memoryMB: number;
  port: number;
}

export interface BrowserProfileStatus {
  contextId: string;
  extensionConnected: boolean;
  extensionVersion?: string;
  extensionCompatRange?: string;
  pending: number;
  lastSeenAt?: number;
}

export interface DaemonProbeFailure {
  reason: 'timeout' | 'unexpected-response' | 'permission-denied' | 'connection-failed';
  message: string;
}

export type DaemonHealth =
  | { state: 'stopped'; status: null }
  | { state: 'probe-failed'; status: null; failure: DaemonProbeFailure }
  | { state: 'no-extension'; status: DaemonStatus }
  | { state: 'profile-required'; status: DaemonStatus }
  | { state: 'profile-disconnected'; status: DaemonStatus }
  | { state: 'ready'; status: DaemonStatus };

export async function requestDaemon(pathname: string, init?: RequestInit & { timeout?: number }): Promise<Response> {
  assertSupportedDaemonPortEnv();
  const { timeout = 2000, headers, signal, ...rest } = init ?? {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(`${DAEMON_URL}${pathname}`, {
      ...rest,
      headers: { ...OPENCLI_HEADERS, ...headers },
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

type StatusOptions = { timeout?: number; contextId?: string; preferredContextId?: string };

function probeFailure(err: unknown, readingBody: boolean): DaemonHealth & { status: null } {
  const error = err as (Error & { code?: string; cause?: { code?: string } }) | null;
  const code = error?.cause?.code ?? error?.code;
  if (code === 'ECONNREFUSED') return { state: 'stopped', status: null };

  let failure: DaemonProbeFailure;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    failure = { reason: 'timeout', message: 'Timed out while checking the OpenCLI daemon.' };
  } else if (code === 'EPERM' || code === 'EACCES') {
    failure = { reason: 'permission-denied', message: 'Permission denied while connecting to the OpenCLI daemon.' };
  } else if (readingBody || code === 'HPE_INVALID_CONSTANT' || code === 'UND_ERR_SOCKET') {
    failure = { reason: 'unexpected-response', message: 'The daemon port did not return a valid OpenCLI status response.' };
  } else {
    failure = { reason: 'connection-failed', message: 'Could not connect to the OpenCLI daemon port.' };
  }
  return { state: 'probe-failed', status: null, failure };
}

export async function getDaemonHealth(opts?: StatusOptions): Promise<DaemonHealth> {
  let readingBody = false;
  try {
    const query = new URLSearchParams({
      ...(opts?.contextId ? { contextId: opts.contextId } : {}),
      ...(opts?.preferredContextId ? { preferredContextId: opts.preferredContextId } : {}),
    }).toString();
    const timeout = opts?.timeout ?? 2000;
    const res = await requestDaemon(`/status${query ? `?${query}` : ''}`, {
      timeout,
      // Keep the deadline active while reading the body, beyond the fetch response headers.
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) {
      return {
        state: 'probe-failed',
        status: null,
        failure: {
          reason: 'unexpected-response',
          message: `The daemon port returned HTTP ${res.status} for /status.`,
        },
      };
    }
    readingBody = true;
    const status = await res.json() as DaemonStatus | null;
    if (status?.ok !== true || !Number.isInteger(status.pid) || status.pid <= 0 || typeof status.extensionConnected !== 'boolean') {
      return probeFailure(null, readingBody);
    }
    if (status.profileRequired) return { state: 'profile-required', status };
    if (status.profileDisconnected) return { state: 'profile-disconnected', status };
    if (!status.extensionConnected) return { state: 'no-extension', status };
    return { state: 'ready', status };
  } catch (err) {
    if (err instanceof UnsupportedDaemonPortEnvError) throw err;
    return probeFailure(err, readingBody);
  }
}

export async function fetchDaemonStatus(opts?: StatusOptions): Promise<DaemonStatus | null> {
  return (await getDaemonHealth(opts)).status;
}

export async function requestDaemonShutdown(opts?: { timeout?: number }): Promise<boolean> {
  try {
    const res = await requestDaemon('/shutdown', { method: 'POST', timeout: opts?.timeout ?? 5000 });
    return res.ok;
  } catch (err) {
    if (err instanceof UnsupportedDaemonPortEnvError) throw err;
    return false;
  }
}
