import { createHash, randomUUID } from 'crypto';
import { isIP } from 'net';

type FetchLike = typeof fetch;

export interface CodeExecutionLimiter {
  acquire(userId: string, address: string): Promise<(() => Promise<void>) | null>;
}

interface RateWindow {
  startedAt: number;
  count: number;
  inFlight: number;
  lastSeen: number;
}

export class CodeExecutionRateLimiter implements CodeExecutionLimiter {
  private readonly windows = new Map<string, RateWindow>();
  private activeRequests = 0;

  constructor(
    private readonly userLimit = 10,
    private readonly ipLimit = 20,
    private readonly windowMs = 60_000,
    private readonly userConcurrency = 2,
    private readonly ipConcurrency = 6,
    private readonly globalConcurrency = 20,
  ) {}

  async acquire(userId: string, address: string, now = Date.now()): Promise<(() => Promise<void>) | null> {
    this.prune(now);
    if (this.activeRequests >= this.globalConcurrency) return null;
    const userKey = `user:${userId}`;
    const ipKey = `ip:${address}`;
    const userWindow = this.getWindow(userKey, now);
    const ipWindow = this.getWindow(ipKey, now);

    if (
      userWindow.count >= this.userLimit ||
      ipWindow.count >= this.ipLimit ||
      userWindow.inFlight >= this.userConcurrency ||
      ipWindow.inFlight >= this.ipConcurrency
    ) return null;

    userWindow.count += 1;
    ipWindow.count += 1;
    userWindow.inFlight += 1;
    ipWindow.inFlight += 1;
    this.activeRequests += 1;

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      userWindow.inFlight = Math.max(0, userWindow.inFlight - 1);
      ipWindow.inFlight = Math.max(0, ipWindow.inFlight - 1);
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    };
  }

  private getWindow(key: string, now: number): RateWindow {
    let window = this.windows.get(key);
    if (!window) {
      window = { startedAt: now, count: 0, inFlight: 0, lastSeen: now };
      this.windows.set(key, window);
    } else if (now - window.startedAt >= this.windowMs) {
      window.startedAt = now;
      window.count = 0;
    }
    window.lastSeen = now;
    return window;
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.lastSeen > this.windowMs * 2 && window.inFlight === 0) {
        this.windows.delete(key);
      }
    }
    while (this.windows.size > 10_000) {
      const oldest = [...this.windows.entries()]
        .filter(([, value]) => value.inFlight === 0)
        .sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
      if (!oldest) return;
      this.windows.delete(oldest[0]);
    }
  }
}

const REDIS_ACQUIRE_SCRIPT = `
local userRate = tonumber(redis.call('GET', KEYS[1]) or '0')
local ipRate = tonumber(redis.call('GET', KEYS[2]) or '0')
local userActive = tonumber(redis.call('GET', KEYS[3]) or '0')
local ipActive = tonumber(redis.call('GET', KEYS[4]) or '0')
local globalActive = tonumber(redis.call('GET', KEYS[5]) or '0')
if userRate >= tonumber(ARGV[1]) or ipRate >= tonumber(ARGV[2]) or
   userActive >= tonumber(ARGV[3]) or ipActive >= tonumber(ARGV[4]) or
   globalActive >= tonumber(ARGV[5]) then return 0 end
redis.call('INCR', KEYS[1]); redis.call('PEXPIRE', KEYS[1], ARGV[6])
redis.call('INCR', KEYS[2]); redis.call('PEXPIRE', KEYS[2], ARGV[6])
redis.call('INCR', KEYS[3]); redis.call('PEXPIRE', KEYS[3], ARGV[7])
redis.call('INCR', KEYS[4]); redis.call('PEXPIRE', KEYS[4], ARGV[7])
redis.call('INCR', KEYS[5]); redis.call('PEXPIRE', KEYS[5], ARGV[7])
redis.call('SET', KEYS[6], '1', 'PX', ARGV[7])
return 1
`;

const REDIS_RELEASE_SCRIPT = `
if redis.call('DEL', KEYS[1]) == 1 then
  for i = 2, 4 do
    local value = tonumber(redis.call('GET', KEYS[i]) or '0')
    if value > 0 then redis.call('DECR', KEYS[i]) end
  end
end
return 1
`;

export class RedisRestCodeExecutionRateLimiter implements CodeExecutionLimiter {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly namespace = 'tinpath:code-run',
    private readonly fetchImpl: FetchLike = fetch,
    private readonly userLimit = 10,
    private readonly ipLimit = 20,
    private readonly windowMs = 60_000,
    private readonly userConcurrency = 2,
    private readonly ipConcurrency = 6,
    private readonly globalConcurrency = 20,
  ) {}

  async acquire(userId: string, address: string): Promise<(() => Promise<void>) | null> {
    const now = Date.now();
    const window = Math.floor(now / this.windowMs);
    const user = this.hash(userId);
    const ip = this.hash(address);
    const leaseId = randomUUID();
    const ttlMs = 120_000;
    const keys = [
      `${this.namespace}:rate:user:${user}:${window}`,
      `${this.namespace}:rate:ip:${ip}:${window}`,
      `${this.namespace}:active:user:${user}`,
      `${this.namespace}:active:ip:${ip}`,
      `${this.namespace}:active:global`,
      `${this.namespace}:lease:${leaseId}`,
    ];
    const acquired = await this.command([
      'EVAL', REDIS_ACQUIRE_SCRIPT, String(keys.length), ...keys,
      String(this.userLimit), String(this.ipLimit),
      String(this.userConcurrency), String(this.ipConcurrency),
      String(this.globalConcurrency), String(this.windowMs * 2), String(ttlMs),
    ]);
    if (Number(acquired) !== 1) return null;

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await this.command([
        'EVAL', REDIS_RELEASE_SCRIPT, '4',
        keys[5], keys[2], keys[3], keys[4],
      ]);
    };
  }

  private hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  private async command(parts: string[]): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ command: parts }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      throw new Error('Shared code execution rate limiter is unavailable.');
    }
    if (!response.ok) throw new Error('Shared code execution rate limiter rejected the request.');
    const payload = await response.json() as { result?: unknown; error?: string };
    if (payload.error) throw new Error('Shared code execution rate limiter returned an error.');
    return payload.result;
  }
}

export function createCodeExecutionRateLimiter(
  env: NodeJS.ProcessEnv = process.env,
): CodeExecutionLimiter {
  const url = env.CODE_EXECUTION_REDIS_REST_URL?.trim();
  const token = env.CODE_EXECUTION_REDIS_REST_TOKEN?.trim();
  if (Boolean(url) !== Boolean(token)) {
    throw new Error('Both CODE_EXECUTION_REDIS_REST_URL and CODE_EXECUTION_REDIS_REST_TOKEN are required.');
  }
  if (url && token) {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
      throw new Error('Shared rate limiter URL must be HTTPS without embedded credentials.');
    }
    return new RedisRestCodeExecutionRateLimiter(url, token);
  }
  return new CodeExecutionRateLimiter();
}

export function resolveClientAddress(
  remoteAddress: string | undefined,
  forwardedFor: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const peer = remoteAddress || 'unknown';
  const trustedProxies = new Set(
    (env.CODE_EXECUTION_TRUSTED_PROXY_IPS || '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => isIP(value) > 0),
  );
  if (!trustedProxies.has(peer) || !forwardedFor) return peer;

  const chain = forwardedFor.split(',').map((value) => value.trim());
  if (chain.some((value) => isIP(value) === 0)) return peer;
  chain.push(peer);
  let index = chain.length - 1;
  while (index > 0 && trustedProxies.has(chain[index])) index -= 1;
  return chain[index];
}

export function getSupabaseServerConfig(env: NodeJS.ProcessEnv = process.env) {
  const url = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = (env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY || '').trim();
  return url && anonKey ? { url, anonKey } : null;
}

export async function verifySupabaseAccessToken(
  token: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch,
): Promise<string | null> {
  const config = getSupabaseServerConfig(env);
  if (!config || !token || token.length > 8192) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetchImpl(`${config.url}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: config.anonKey,
        Authorization: `Bearer ${token}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const user = await response.json() as { id?: unknown };
    return typeof user.id === 'string' && user.id.length > 0 ? user.id : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
