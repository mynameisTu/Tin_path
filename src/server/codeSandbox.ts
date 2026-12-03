export type SandboxLanguage = 'cpp' | 'python';

export interface SandboxRun {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  timeMs: number;
  status: string;
  compileError?: string;
}

export interface CodeExecutionLimits {
  sourceBytes: number;
  inputBytes: number;
  totalInputBytes: number;
  maxInputs: number;
  outputBytes: number;
  cpuSeconds: number;
  wallSeconds: number;
  memoryKb: number;
  requestTimeoutMs: number;
  pollingTimeoutMs: number;
  pollingIntervalMs: number;
  providerResponseBytes: number;
}

interface Judge0Submission {
  token?: string;
  stdout?: string | null;
  stderr?: string | null;
  compile_output?: string | null;
  message?: string | null;
  time?: string | null;
  status?: { id?: number; description?: string };
  exit_code?: number | null;
}

type FetchLike = typeof fetch;

export const CODE_EXECUTION_LIMITS: CodeExecutionLimits = {
  sourceBytes: 32 * 1024,
  inputBytes: 16 * 1024,
  totalInputBytes: 64 * 1024,
  maxInputs: 12,
  outputBytes: 8 * 1024,
  cpuSeconds: 2,
  wallSeconds: 5,
  memoryKb: 128 * 1024,
  requestTimeoutMs: 4000,
  pollingTimeoutMs: 8000,
  pollingIntervalMs: 250,
  providerResponseBytes: 256 * 1024,
};

export class SandboxProviderError extends Error {
  constructor(
    message: string,
    readonly statusCode = 502,
    readonly kind: 'provider' | 'request-timeout' | 'poll-timeout' = 'provider',
  ) {
    super(message);
    this.name = 'SandboxProviderError';
  }
}

export class SandboxClientAbortedError extends Error {
  constructor() {
    super('Client disconnected before sandbox execution completed.');
    this.name = 'SandboxClientAbortedError';
  }
}

class SandboxJobPool {
  private active = 0;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(private readonly maxActive: number, private readonly maxQueued: number) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new SandboxClientAbortedError());
    if (this.active < this.maxActive) {
      this.active += 1;
      return Promise.resolve(this.createRelease());
    }
    if (this.queue.length >= this.maxQueued) {
      return Promise.reject(new SandboxProviderError('Sandbox đang quá tải. Vui lòng thử lại sau.', 503));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: () => resolve(this.createRelease()),
        reject,
        signal,
        onAbort: undefined as (() => void) | undefined,
        timeout: setTimeout(() => {
          const index = this.queue.indexOf(entry);
          if (index >= 0) {
            this.queue.splice(index, 1);
            signal?.removeEventListener('abort', entry.onAbort!);
            entry.reject(new SandboxProviderError('Sandbox queue timeout. Vui lòng thử lại.', 503));
          }
        }, 10_000),
      };
      entry.onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        clearTimeout(entry.timeout);
        signal?.removeEventListener('abort', entry.onAbort!);
        entry.reject(new SandboxClientAbortedError());
      };
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        clearTimeout(next.timeout);
        next.signal?.removeEventListener('abort', next.onAbort!);
        next.resolve();
      }
      else this.active = Math.max(0, this.active - 1);
    };
  }
}

const sandboxJobPool = new SandboxJobPool(20, 40);

function getJudge0Url(env: NodeJS.ProcessEnv): string | null {
  const rawUrl = env.JUDGE0_API_URL?.trim();
  if (!rawUrl) return null;

  try {
    const url = new URL(rawUrl);
    const isLocalHttp = url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    if (
      (url.protocol !== 'https:' && !isLocalHttp) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function isJudge0Configured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    getJudge0Url(env) &&
    env.JUDGE0_API_KEY?.trim() &&
    env.JUDGE0_NETWORK_ISOLATION_CONFIRMED === 'true'
  );
}

function providerHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const apiKey = env.JUDGE0_API_KEY?.trim();
  if (apiKey) headers['X-Auth-Token'] = apiKey;
  return headers;
}

async function readJsonBounded(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) {
    throw new SandboxProviderError('Sandbox provider trả về response không có body.', 502);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  const abortRead = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abortRead, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > CODE_EXECUTION_LIMITS.providerResponseBytes) {
        void reader.cancel().catch(() => undefined);
        throw new SandboxProviderError('Phản hồi Sandbox vượt giới hạn kích thước.', 502);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SandboxProviderError) throw error;
    throw new SandboxProviderError('Sandbox provider trả về JSON không hợp lệ.', 502);
  } finally {
    signal.removeEventListener('abort', abortRead);
    reader.releaseLock();
  }
}

async function providerJson(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  env: NodeJS.ProcessEnv,
  upstreamSignal?: AbortSignal,
  deadlineSignal?: AbortSignal,
  requestTimeoutMs = CODE_EXECUTION_LIMITS.requestTimeoutMs,
): Promise<unknown> {
  const controller = new AbortController();
  const abortUpstream = () => controller.abort();
  const abortDeadline = () => controller.abort();
  if (upstreamSignal?.aborted) throw new SandboxClientAbortedError();
  if (deadlineSignal?.aborted) {
    throw new SandboxProviderError('TinPath polling deadline expired.', 504, 'poll-timeout');
  }
  upstreamSignal?.addEventListener('abort', abortUpstream, { once: true });
  deadlineSignal?.addEventListener('abort', abortDeadline, { once: true });
  const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        headers: { ...providerHeaders(env), ...init.headers },
        signal: controller.signal,
      });
    } catch {
      if (upstreamSignal?.aborted) throw new SandboxClientAbortedError();
      if (deadlineSignal?.aborted) {
        throw new SandboxProviderError('TinPath polling deadline expired.', 504, 'poll-timeout');
      }
      if (controller.signal.aborted) {
        throw new SandboxProviderError(
          init.method === 'POST'
            ? 'TinPath timeout khi chờ kết quả gửi submission; provider có thể đã nhận job nhưng token chưa được xác nhận.'
            : 'TinPath timeout khi chờ request provider hoàn tất.',
          504,
          'request-timeout',
        );
      }
      throw new SandboxProviderError('Không thể kết nối Sandbox provider.', 503);
    }

    let payload: unknown;
    try {
      payload = response.status === 204 ? null : await readJsonBounded(response, controller.signal);
    } catch (error) {
      if (upstreamSignal?.aborted) throw new SandboxClientAbortedError();
      if (deadlineSignal?.aborted) {
        throw new SandboxProviderError('TinPath polling deadline expired.', 504, 'poll-timeout');
      }
      if (controller.signal.aborted) {
        throw new SandboxProviderError(
          'TinPath timeout khi đọc response provider.',
          504,
          'request-timeout',
        );
      }
      throw error;
    }
    if (!response.ok) {
      throw new SandboxProviderError(
        `Sandbox provider từ chối request (HTTP ${response.status}).`,
        502,
      );
    }
    return payload;
  } finally {
    clearTimeout(timeout);
    upstreamSignal?.removeEventListener('abort', abortUpstream);
    deadlineSignal?.removeEventListener('abort', abortDeadline);
  }
}

function statusIsTerminal(statusId: number | undefined): boolean {
  return typeof statusId === 'number' && statusId >= 3;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function normalizeRun(result: Judge0Submission): SandboxRun {
  const statusId = result.status?.id;
  const status = result.status?.description || 'Unknown';
  const timedOut = statusId === 5;
  const compileError = statusId === 6
    ? truncateUtf8(result.compile_output || result.message || 'Compilation Error', CODE_EXECUTION_LIMITS.outputBytes)
    : undefined;
  const stderr = truncateUtf8(result.stderr || result.message || '', CODE_EXECUTION_LIMITS.outputBytes);
  return {
    stdout: truncateUtf8(result.stdout || '', CODE_EXECUTION_LIMITS.outputBytes),
    stderr: compileError || stderr || (statusId !== 3 ? status : ''),
    exitCode: statusId === 3 ? 0 : (timedOut ? 124 : (result.exit_code ?? 1)),
    timedOut,
    timeMs: Math.max(0, Math.round(Number.parseFloat(result.time || '0') * 1000) || 0),
    status,
    ...(compileError ? { compileError } : {}),
  };
}

export async function executeOnJudge0(
  language: SandboxLanguage,
  code: string,
  inputs: string[],
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch,
  upstreamSignal?: AbortSignal,
  limits: CodeExecutionLimits = CODE_EXECUTION_LIMITS,
): Promise<SandboxRun[]> {
  const baseUrl = getJudge0Url(env);
  if (!isJudge0Configured(env) || !baseUrl) {
    throw new SandboxProviderError(
      'Judge0 chưa được cấu hình đầy đủ; cần API key và xác nhận network isolation.',
      503,
    );
  }
  if (!['cpp', 'python'].includes(language)) {
    throw new SandboxProviderError('Ngôn ngữ không được hỗ trợ.', 400);
  }
  const sourceBytes = Buffer.byteLength(code, 'utf8');
  if (sourceBytes === 0 || sourceBytes > limits.sourceBytes) {
    throw new SandboxProviderError('Mã nguồn rỗng hoặc vượt giới hạn 32 KiB.', 413);
  }
  if (
    inputs.length === 0 ||
    inputs.length > limits.maxInputs ||
    inputs.some((input) => Buffer.byteLength(input, 'utf8') > limits.inputBytes) ||
    inputs.reduce((total, input) => total + Buffer.byteLength(input, 'utf8'), 0) > limits.totalInputBytes
  ) {
    throw new SandboxProviderError('STDIN vượt giới hạn kích thước hoặc số lượng testcase.', 413);
  }

  const languageId = language === 'cpp' ? 54 : 71;
  const results = await Promise.all(inputs.map(async (stdin) => {
    const releaseJobSlot = await sandboxJobPool.acquire(upstreamSignal);
    try {
      const submitted = await providerJson(
      fetchImpl,
      `${baseUrl}/submissions?base64_encoded=false&wait=false`,
      {
        method: 'POST',
        body: JSON.stringify({
          source_code: code,
          language_id: languageId,
          stdin,
          cpu_time_limit: limits.cpuSeconds,
          wall_time_limit: limits.wallSeconds,
          memory_limit: limits.memoryKb,
        }),
      },
      env,
      upstreamSignal,
      undefined,
      limits.requestTimeoutMs,
      ) as Judge0Submission;
      if (typeof submitted.token !== 'string' || submitted.token.length < 1 || submitted.token.length > 256) {
        throw new SandboxProviderError('Sandbox không trả về mã submission hợp lệ.', 502);
      }

      const pollDeadline = Date.now() + limits.pollingTimeoutMs;
      const pollDeadlineController = new AbortController();
      const deadlineTimer = setTimeout(
        () => pollDeadlineController.abort(),
        limits.pollingTimeoutMs,
      );
      const cancelSubmission = async (): Promise<string> => {
        if (env.JUDGE0_CANCEL_SUBMISSIONS !== 'true') {
          return 'Provider cancellation is not enabled; the provider job may continue running.';
        }
        try {
          const response = await providerJson(
            fetchImpl,
            `${baseUrl}/submissions/${encodeURIComponent(submitted.token!)}`,
            { method: 'DELETE' },
            env,
            undefined,
            undefined,
            limits.requestTimeoutMs,
          );
          void response;
          return 'Provider accepted the cancellation request; final job state is unconfirmed.';
        } catch (error) {
          if (
            error instanceof SandboxProviderError &&
            /HTTP (404|405|501)\b/.test(error.message)
          ) {
            return 'Provider does not confirm cancellation support; the job may continue running.';
          }
          return 'Provider cancellation could not be confirmed; the job may continue running.';
        }
      };
      try {
        while (Date.now() < pollDeadline) {
          if (upstreamSignal?.aborted) {
            const cancellation = await cancelSubmission();
            console.warn(`Sandbox client disconnected. ${cancellation}`);
            throw new SandboxClientAbortedError();
          }
          const remainingMs = pollDeadline - Date.now();
          await new Promise((resolve) => setTimeout(resolve, Math.min(limits.pollingIntervalMs, remainingMs)));
          if (upstreamSignal?.aborted) {
            const cancellation = await cancelSubmission();
            console.warn(`Sandbox client disconnected. ${cancellation}`);
            throw new SandboxClientAbortedError();
          }
          if (Date.now() >= pollDeadline) break;
          const query = new URLSearchParams({
            base64_encoded: 'false',
            fields: 'stdout,stderr,compile_output,message,time,exit_code,status',
          });
          try {
            const current = await providerJson(
              fetchImpl,
              `${baseUrl}/submissions/${encodeURIComponent(submitted.token)}?${query}`,
              { method: 'GET' },
              env,
              upstreamSignal,
              pollDeadlineController.signal,
              limits.requestTimeoutMs,
            ) as Judge0Submission;
            if (statusIsTerminal(current.status?.id)) return normalizeRun(current);
          } catch (error) {
            if (error instanceof SandboxClientAbortedError || upstreamSignal?.aborted) {
              const cancellation = await cancelSubmission();
              console.warn(`Sandbox client disconnected. ${cancellation}`);
              throw new SandboxClientAbortedError();
            }
            if (
              error instanceof SandboxProviderError &&
              error.kind === 'request-timeout' &&
              Date.now() < pollDeadline
            ) continue;
            if (pollDeadlineController.signal.aborted) break;
            throw error;
          }
        }
        const cancellation = await cancelSubmission();
        throw new SandboxProviderError(
          `TinPath polling deadline expired. ${cancellation}`,
          504,
          'poll-timeout',
        );
      } finally {
        clearTimeout(deadlineTimer);
      }
    } finally {
      releaseJobSlot();
    }
  }));
  return results;
}
