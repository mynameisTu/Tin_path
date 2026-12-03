/**
 * test_security_rules.ts
 * Bộ kiểm thử tự động xác thực các quy tắc bảo mật và tính toàn vẹn của:
 * 1. Migration SQL (RLS, Views, Triggers, Functions)
 * 2. Service frontend (supabaseDbService)
 * 3. Bảo vệ role, email, xp và giấu đáp án câu hỏi
 */
import fs from 'fs';
import path from 'path';
import { INITIAL_EMPTY_PROFILE, storageService } from '../src/services/storageService';
import type { AiRoadmapPlan, DiagnosticReport, ExamAttempt, UserProfile } from '../src/types';
import {
  CODE_EXECUTION_LIMITS,
  SandboxClientAbortedError,
  executeOnJudge0,
  isJudge0Configured,
  SandboxProviderError,
} from '../src/server/codeSandbox';
import {
  CodeExecutionRateLimiter,
  RedisRestCodeExecutionRateLimiter,
  resolveClientAddress,
  verifySupabaseAccessToken,
} from '../src/server/codeExecutionSecurity';

let passCount = 0;
let failCount = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${testName}`);
    passCount++;
  } else {
    console.error(`  ❌ FAIL: ${testName}${detail ? ` -> ${detail}` : ''}`);
    failCount++;
  }
}

function runUserStorageIsolationTests() {
  class MemoryStorage implements Storage {
    private values = new Map<string, string>();
    get length() { return this.values.size; }
    clear() { this.values.clear(); }
    getItem(key: string) { return this.values.get(key) ?? null; }
    key(index: number) { return [...this.values.keys()][index] ?? null; }
    removeItem(key: string) { this.values.delete(key); }
    setItem(key: string, value: string) { this.values.set(key, String(value)); }
  }

  const localStorage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: sessionStorage });

  const userAId = 'user-a-uuid';
  const userBId = 'user-b-uuid';
  const legacyTopics = JSON.stringify({ '12A': true });
  localStorage.setItem('tinpath_completed_topics', legacyTopics);
  localStorage.setItem('tinpath_user_profile', JSON.stringify({ id: userAId, email: 'legacy@example.test' }));

  storageService.setActiveUserId(userAId);
  const profileA: UserProfile = {
    ...INITIAL_EMPTY_PROFILE,
    id: userAId,
    email: 'a@example.test',
    displayName: 'Account A',
    role: 'teacher',
  };
  storageService.saveUserProfile(profileA);
  storageService.toggleTopicCompleted('12A');
  storageService.addXPTransaction({
    id: 'a-xp',
    userId: userAId,
    amount: 7,
    source: 'lesson_complete',
    description: 'A transaction',
    timestamp: new Date().toISOString(),
  });
  const attemptA: ExamAttempt = {
    id: 'attempt-a',
    examId: 'exam-1',
    examTitle: 'Exam A',
    userId: userAId,
    track: 'CS',
    startedAt: '2026-01-01T10:00:00.000Z',
    submittedAt: '2026-01-01T11:00:00.000Z',
    durationSeconds: 3600,
    totalScore: 8,
    part1Score: 8,
    part2Score: 0,
    correctPart1Count: 8,
    part2Breakdown: [],
    answers: {},
    xpEarned: 10,
  };
  storageService.saveExamAttempt(attemptA);
  storageService.saveDiagnosticReport({
    id: 'diagnostic-a',
    score: 8,
    examTitle: 'Diagnostic A',
  } as DiagnosticReport);
  storageService.saveRoadmapPlan({
    id: 'roadmap-a',
    createdAt: new Date().toISOString(),
    targetScore: 8,
    dailyStudyMinutes: 45,
    track: 'CS',
    daysRemaining: 30,
    examDate: '2026-06-01',
    assessmentSummary: 'A summary',
    targetStrategy: 'A strategy',
    dailyRoadmap: [],
  } satisfies AiRoadmapPlan);
  storageService.addClassroom({
    id: 'class-a',
    name: 'Class A',
    code: 'A001',
    grade: '12',
    schoolName: 'School A',
    teacherId: userAId,
    teacherName: 'Account A',
    studentCount: 0,
    createdAt: new Date().toISOString(),
  });
  storageService.addAssignment({
    id: 'assignment-a',
    classroomId: 'class-a',
    title: 'Assignment A',
    dueDate: '2026-01-02T00:00:00.000Z',
    questionCount: 1,
    allowRetake: false,
    status: 'active',
    submissionsCount: 0,
  });

  storageService.clearUserProfile();
  storageService.setActiveUserId(userBId);
  const profileB: UserProfile = { ...INITIAL_EMPTY_PROFILE, id: userBId, email: 'b@example.test' };
  storageService.saveUserProfile(profileB);
  assert(
    storageService.getUserProfile().id === userBId &&
      storageService.getCompletedTopics()['12A'] === false &&
      storageService.getXPTransactions().length === 0 &&
      storageService.getExamAttempts(userBId).length === 0 &&
      storageService.getDiagnosticReport() === null &&
      storageService.getRoadmapPlan() === null &&
      storageService.getClassrooms().length === 0 &&
      storageService.getAssignments().length === 0,
    'Account B cannot read account A profile, progress, XP, reports, roadmap, exams, classes, or assignments'
  );
  storageService.toggleTopicCompleted('12B');

  storageService.clearUserProfile();
  storageService.setActiveUserId(userAId);
  assert(
    storageService.getUserProfile().xp === 80 &&
      storageService.getCompletedTopics()['12A'] === true &&
      storageService.getCompletedTopics()['12B'] === false &&
      storageService.getXPTransactions().some((tx) => tx.id === 'a-xp') &&
      storageService.getExamAttempts(userAId).some((attempt) => attempt.id === 'attempt-a') &&
      storageService.getDiagnosticReport()?.id === 'diagnostic-a' &&
      storageService.getRoadmapPlan()?.id === 'roadmap-a' &&
      storageService.getClassrooms().some((classroom) => classroom.id === 'class-a') &&
      storageService.getAssignments().some((assignment) => assignment.id === 'assignment-a'),
    'Account A data survives logout, account switching, and storage-service reinitialization'
  );
  assert(
    localStorage.getItem('tinpath_completed_topics') === legacyTopics &&
      JSON.parse(localStorage.getItem('tinpath_user_profile') || '{}').id === userAId,
    'Unattributed legacy global data remains unchanged and is not imported'
  );

  storageService.setActiveUserId('demo_student_qn');
  storageService.setDemoMode(true);
  storageService.toggleTopicCompleted('12D');
  storageService.setActiveUserId(userAId);
  assert(
    storageService.getCompletedTopics()['12D'] === false &&
      sessionStorage.getItem(
        storageService.getUserScopedStorageKey('tinpath_demo_mode', 'demo_student_qn') || ''
      ) === 'true',
    'Demo progress remains isolated from a real account and demo state is session-scoped'
  );
  storageService.setDemoMode(false);
  storageService.setActiveUserId(null);
  assert(!storageService.isDemoMode(), 'Signing into a real account clears stale demo-session markers');
}

async function runCodeSandboxUnitTests() {
  const env = {
    JUDGE0_API_URL: 'https://judge0.test',
    JUDGE0_API_KEY: 'test-provider-key',
    JUDGE0_NETWORK_ISOLATION_CONFIRMED: 'true',
  } as NodeJS.ProcessEnv;
  const calls: { url: string; init?: RequestInit }[] = [];
  assert(
    isJudge0Configured(env) &&
      !isJudge0Configured({ ...env, JUDGE0_NETWORK_ISOLATION_CONFIRMED: 'false' }),
    'Judge0 remains disabled until provider key and network-isolation confirmation are configured'
  );

  const makeFetch = (response: Record<string, unknown>, fetchError?: Error): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      if (fetchError) throw fetchError;
      const url = String(input);
      calls.push({ url, init });
      if (url.includes('/submissions?')) {
        return Response.json({ token: 'test-token' });
      }
      return Response.json(response);
    }) as typeof fetch;

  const acceptedFetch = makeFetch({
    stdout: '12\n',
    stderr: null,
    exit_code: 0,
    time: '0.012',
    status: { id: 3, description: 'Accepted' },
  });
  const cppRuns = await executeOnJudge0(
    'cpp',
    '#include <iostream>\nint main(){int a,b; std::cin>>a>>b; std::cout<<a+b;}',
    ['5 7'],
    env,
    acceptedFetch,
  );
  const cppPayload = JSON.parse(String(calls[0].init?.body));
  assert(
    cppRuns[0].stdout === '12\n' &&
      cppPayload.language_id === 54 &&
      cppPayload.stdin === '5 7' &&
      cppPayload.cpu_time_limit === CODE_EXECUTION_LIMITS.cpuSeconds &&
      cppPayload.wall_time_limit === CODE_EXECUTION_LIMITS.wallSeconds &&
      cppPayload.memory_limit === CODE_EXECUTION_LIMITS.memoryKb,
    'Judge0 adapter sends bounded C++ submission and returns provider stdout'
  );

  calls.length = 0;
  const pythonRuns = await executeOnJudge0(
    'python',
    'a, b = map(int, input().split())\nprint(a + b)',
    ['4 9'],
    env,
    acceptedFetch,
  );
  const pythonPayload = JSON.parse(String(calls[0].init?.body));
  assert(
    pythonRuns[0].stdout === '12\n' &&
      pythonPayload.language_id === 71 &&
      pythonPayload.stdin === '4 9',
    'Judge0 adapter maps Python and standard input to the provider contract'
  );

  const largeOutput = await executeOnJudge0(
    'python',
    'print("x")',
    [''],
    env,
    makeFetch({
      stdout: '🙂'.repeat(CODE_EXECUTION_LIMITS.outputBytes),
      exit_code: 0,
      status: { id: 3, description: 'Accepted' },
    }),
  );
  assert(
    Buffer.byteLength(largeOutput[0].stdout, 'utf8') <= CODE_EXECUTION_LIMITS.outputBytes &&
      !largeOutput[0].stdout.includes('\uFFFD'),
    'Sandbox output is truncated to the configured UTF-8 response cap'
  );

  const compileRuns = await executeOnJudge0(
    'cpp',
    'int main( {',
    [''],
    env,
    makeFetch({
      compile_output: 'expected compile diagnostic',
      status: { id: 6, description: 'Compilation Error' },
    }),
  );
  assert(compileRuns[0].compileError === 'expected compile diagnostic', 'Compilation errors are surfaced from sandbox');

  const runtimeRuns = await executeOnJudge0(
    'python',
    'raise RuntimeError("test")',
    [''],
    env,
    makeFetch({
      stderr: 'RuntimeError: test',
      exit_code: 1,
      status: { id: 11, description: 'Runtime Error (NZEC)' },
    }),
  );
  assert(runtimeRuns[0].exitCode === 1 && runtimeRuns[0].stderr.includes('RuntimeError'), 'Runtime errors are returned distinctly');

  const timeoutRuns = await executeOnJudge0(
    'python',
    'while True: pass',
    [''],
    env,
    makeFetch({
      stderr: null,
      exit_code: null,
      status: { id: 5, description: 'Time Limit Exceeded' },
    }),
  );
  assert(timeoutRuns[0].timedOut && timeoutRuns[0].exitCode === 124, 'Provider timeout status maps to TLE');

  let unsupportedRejected = false;
  try {
    await executeOnJudge0('ruby' as 'cpp', 'puts 1', [''], env, acceptedFetch);
  } catch (error) {
    unsupportedRejected = error instanceof SandboxProviderError && error.statusCode === 400;
  }
  assert(unsupportedRejected, 'Unsupported languages are rejected before contacting the provider');

  let oversizedRejected = false;
  try {
    await executeOnJudge0(
      'cpp',
      'x'.repeat(CODE_EXECUTION_LIMITS.sourceBytes + 1),
      [''],
      env,
      acceptedFetch,
    );
  } catch (error) {
    oversizedRejected = error instanceof SandboxProviderError && error.statusCode === 413;
  }
  assert(oversizedRejected, 'Oversized source code is rejected before contacting the provider');

  let oversizedInputRejected = false;
  try {
    await executeOnJudge0(
      'python',
      'print(input())',
      ['x'.repeat(CODE_EXECUTION_LIMITS.inputBytes + 1)],
      env,
      acceptedFetch,
    );
  } catch (error) {
    oversizedInputRejected = error instanceof SandboxProviderError && error.statusCode === 413;
  }
  assert(oversizedInputRejected, 'Oversized stdin is rejected before contacting the provider');

  let unavailableMapped = false;
  try {
    await executeOnJudge0('cpp', 'int main(){}', [''], env, makeFetch({}, new Error('offline')));
  } catch (error) {
    unavailableMapped = error instanceof SandboxProviderError && error.statusCode === 503;
  }
  assert(unavailableMapped, 'Unavailable provider returns an explicit service error, not fake output');

  const fastLimits = {
    ...CODE_EXECUTION_LIMITS,
    requestTimeoutMs: 15,
    pollingTimeoutMs: 60,
    pollingIntervalMs: 2,
  };
  const hangingBody = () => new Response(new ReadableStream<Uint8Array>({
    start() {},
    cancel() {},
  }));
  let submissionBodyTimeout: unknown;
  try {
    await executeOnJudge0(
      'python',
      'print(1)',
      [''],
      env,
      (async () => hangingBody()) as typeof fetch,
      undefined,
      fastLimits,
    );
  } catch (error) {
    submissionBodyTimeout = error;
  }
  assert(
    submissionBodyTimeout instanceof SandboxProviderError &&
      submissionBodyTimeout.kind === 'request-timeout',
    'Provider request timeout covers a stalled response body',
  );

  let pollingAttempts = 0;
  const transientPollingFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/submissions?')) return Response.json({ token: 'poll-retry-token' });
    pollingAttempts += 1;
    if (pollingAttempts === 1) return hangingBody();
    return Response.json({
      stdout: 'valid result',
      exit_code: 0,
      status: { id: 3, description: 'Accepted' },
    });
  }) as typeof fetch;
  const afterPollingTimeout = await executeOnJudge0(
    'python',
    'print("valid result")',
    [''],
    env,
    transientPollingFetch,
    undefined,
    { ...fastLimits, pollingTimeoutMs: 150 },
  );
  assert(
    afterPollingTimeout[0].stdout === 'valid result' && pollingAttempts > 1,
    'A polling request timeout is retried without discarding a later valid result',
  );

  let pollingDeadlineError: unknown;
  try {
    await executeOnJudge0(
      'python',
      'print(1)',
      [''],
      env,
      (async (input: string | URL | Request) => {
        return String(input).includes('/submissions?')
          ? Response.json({ token: 'deadline-token' })
          : hangingBody();
      }) as typeof fetch,
      undefined,
      { ...fastLimits, pollingTimeoutMs: 35 },
    );
  } catch (error) {
    pollingDeadlineError = error;
  }
  assert(
    pollingDeadlineError instanceof SandboxProviderError &&
      pollingDeadlineError.kind === 'poll-timeout' &&
      pollingDeadlineError.message.includes('may continue running'),
    'Polling deadline is distinct and reports when the provider job may continue',
  );

  const disconnectController = new AbortController();
  let disconnectObserved = false;
  let disconnectedDeleteSent = false;
  const disconnectFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/submissions?')) return Response.json({ token: 'disconnect-token' });
    if (init?.method === 'DELETE') {
      disconnectedDeleteSent = true;
      return Response.json({});
    }
    return hangingBody();
  }) as typeof fetch;
  const disconnectedExecution = executeOnJudge0(
    'python',
    'print(1)',
    [''],
    env,
    disconnectFetch,
    disconnectController.signal,
    fastLimits,
  ).catch((error) => {
    disconnectObserved = error instanceof SandboxClientAbortedError;
  });
  setTimeout(() => disconnectController.abort(), 8);
  await disconnectedExecution;
  assert(
    disconnectObserved && !disconnectedDeleteSent,
    'Client disconnect aborts provider polling without claiming unsupported cancellation',
  );

  const sendingController = new AbortController();
  const sendingRequest = executeOnJudge0(
    'python',
    'print(1)',
    [''],
    env,
    (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })) as typeof fetch,
    sendingController.signal,
    fastLimits,
  ).catch((error) => error);
  setTimeout(() => sendingController.abort(), 5);
  const sendingAbortError = await sendingRequest;
  assert(
    sendingAbortError instanceof SandboxClientAbortedError,
    'Client disconnect aborts an in-flight provider submission request',
  );

  const providerHttpErrors: unknown[] = [];
  for (const status of [429, 500]) {
    try {
      await executeOnJudge0(
        'cpp',
        'int main(){}',
        [''],
        env,
        (async () => Response.json({ error: 'denied' }, { status })) as typeof fetch,
        undefined,
        fastLimits,
      );
    } catch (error) {
      providerHttpErrors.push(error);
    }
  }
  let invalidProviderJsonError: unknown;
  try {
    await executeOnJudge0(
      'cpp',
      'int main(){}',
      [''],
      env,
      (async () => new Response('not json')) as typeof fetch,
      undefined,
      fastLimits,
    );
  } catch (error) {
    invalidProviderJsonError = error;
  }
  assert(
    providerHttpErrors.length === 2 &&
      providerHttpErrors.every((error) =>
        error instanceof SandboxProviderError && error.statusCode === 502
      ) &&
      invalidProviderJsonError instanceof SandboxProviderError &&
      invalidProviderJsonError.statusCode === 502,
    'Provider 4xx/5xx and invalid JSON are surfaced as explicit upstream errors',
  );

  const cancellationEnv = { ...env, JUDGE0_CANCEL_SUBMISSIONS: 'true' } as NodeJS.ProcessEnv;
  let providerCancellationSent = false;
  let cancellationClientAbortObserved = false;
  const cancellationController = new AbortController();
  const cancellationFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/submissions?')) return Response.json({ token: 'cancel-token' });
    if (init?.method === 'DELETE') {
      providerCancellationSent = true;
      return new Response(null, { status: 204 });
    }
    return hangingBody();
  }) as typeof fetch;
  const cancellationExecution = executeOnJudge0(
    'python',
    'print(1)',
    [''],
    cancellationEnv,
    cancellationFetch,
    cancellationController.signal,
    fastLimits,
  ).catch((error) => {
    cancellationClientAbortObserved = error instanceof SandboxClientAbortedError;
  });
  setTimeout(() => cancellationController.abort(), 8);
  await cancellationExecution;
  assert(
    providerCancellationSent && cancellationClientAbortObserved,
    'Client disconnect sends the opt-in provider cancellation request and remains an aborted client result',
  );
  let unsupportedCancellationMessage = '';
  try {
    await executeOnJudge0(
      'python',
      'print(1)',
      [''],
      cancellationEnv,
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/submissions?')) return Response.json({ token: 'no-cancel-token' });
        if (init?.method === 'DELETE') return Response.json({ error: 'unsupported' }, { status: 404 });
        return Response.json({ status: { id: 2, description: 'Processing' } });
      }) as typeof fetch,
      undefined,
      { ...fastLimits, pollingTimeoutMs: 20 },
    );
  } catch (error) {
    if (error instanceof SandboxProviderError) unsupportedCancellationMessage = error.message;
  }
  assert(
    unsupportedCancellationMessage.includes('does not confirm cancellation support') &&
      unsupportedCancellationMessage.includes('may continue running'),
    'Unsupported provider cancellation is reported without claiming the job stopped',
  );

  const authUserId = await verifySupabaseAccessToken(
    'test-access-token',
    { SUPABASE_URL: 'https://supabase.test', SUPABASE_ANON_KEY: 'public-anon-key' } as NodeJS.ProcessEnv,
    (async (_input, init) => {
      const headers = new Headers(init?.headers);
      assert(
        headers.get('apikey') === 'public-anon-key' &&
          headers.get('Authorization') === 'Bearer test-access-token',
        'Auth verification uses public anon key and user bearer token, not a service-role key'
      );
      return Response.json({ id: 'authenticated-user-id' });
    }) as typeof fetch,
  );
  assert(authUserId === 'authenticated-user-id', 'Supabase access token resolves to authenticated user identity');
  const noTokenUser = await verifySupabaseAccessToken(
    '',
    { SUPABASE_URL: 'https://supabase.test', SUPABASE_ANON_KEY: 'public-anon-key' } as NodeJS.ProcessEnv,
  );
  assert(noTokenUser === null, 'Missing access token is rejected');

  const limiter = new CodeExecutionRateLimiter(2, 4, 60_000, 1, 2, 3);
  const releaseFirst = await limiter.acquire('user-a', 'ip-a', 1);
  const blockedConcurrent = await limiter.acquire('user-a', 'ip-a', 1);
  await releaseFirst?.();
  const releaseSecond = await limiter.acquire('user-a', 'ip-a', 2);
  const blockedRate = await limiter.acquire('user-a', 'ip-a', 3);
  await releaseSecond?.();
  assert(releaseFirst !== null && blockedConcurrent === null && releaseSecond !== null && blockedRate === null,
    'Rate limiter enforces per-user concurrency and request ceilings');
  const simultaneous = await Promise.all([
    limiter.acquire('parallel-user', 'parallel-ip'),
    limiter.acquire('parallel-user', 'parallel-ip'),
  ]);
  await Promise.all(simultaneous.map((release) => release?.()));
  assert(simultaneous.filter(Boolean).length === 1,
    'Concurrent requests cannot exceed the in-process per-user execution limit');
  const acrossWindowLimiter = new CodeExecutionRateLimiter(10, 10, 60_000, 1, 2, 3);
  const activeAcrossWindow = await acrossWindowLimiter.acquire('window-user', 'window-ip', 1);
  const blockedAcrossWindow = await acrossWindowLimiter.acquire('window-user', 'window-ip', 60_001);
  await activeAcrossWindow?.();
  const afterWindowRelease = await acrossWindowLimiter.acquire('window-user', 'window-ip', 60_002);
  await afterWindowRelease?.();
  assert(
    activeAcrossWindow !== null && blockedAcrossWindow === null && afterWindowRelease !== null,
    'Rate-window rollover preserves in-flight concurrency accounting',
  );

  const trustEnv = { CODE_EXECUTION_TRUSTED_PROXY_IPS: '10.0.0.8' } as NodeJS.ProcessEnv;
  assert(
    resolveClientAddress('203.0.113.8', '198.51.100.4', trustEnv) === '203.0.113.8' &&
      resolveClientAddress('10.0.0.8', '198.51.100.4, 10.0.0.8', trustEnv) === '198.51.100.4',
    'Forwarded IP is ignored unless socket peer is an explicitly trusted proxy',
  );

  const sharedRedis = new Map<string, number>();
  const redisFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const command = JSON.parse(String(init?.body)).command as string[];
    const keyCount = Number(command[2]);
    const keys = command.slice(3, 3 + keyCount);
    const args = command.slice(3 + keyCount);
    if (command[1].includes("redis.call('DEL'")) {
      if (sharedRedis.delete(keys[0])) {
        for (const key of keys.slice(1)) {
          sharedRedis.set(key, Math.max(0, (sharedRedis.get(key) || 0) - 1));
        }
      }
      return Response.json({ result: 1 });
    }
    const current = keys.map((key) => sharedRedis.get(key) || 0);
    const limits = args.slice(0, 5).map(Number);
    if (current.some((value, index) => value >= limits[index])) {
      return Response.json({ result: 0 });
    }
    for (const key of keys.slice(0, 5)) sharedRedis.set(key, (sharedRedis.get(key) || 0) + 1);
    sharedRedis.set(keys[5], 1);
    return Response.json({ result: 1 });
  }) as typeof fetch;
  const redisInstanceA = new RedisRestCodeExecutionRateLimiter(
    'https://redis.test', 'test-token', 'shared-test', redisFetch, 2, 10, 60_000, 1, 6, 20,
  );
  const redisInstanceB = new RedisRestCodeExecutionRateLimiter(
    'https://redis.test', 'test-token', 'shared-test', redisFetch, 2, 10, 60_000, 1, 6, 20,
  );
  const sharedFirst = await redisInstanceA.acquire('same-user', 'same-ip');
  const sharedBlocked = await redisInstanceB.acquire('same-user', 'same-ip');
  await sharedFirst?.();
  const sharedAfterRelease = await redisInstanceB.acquire('same-user', 'same-ip');
  await sharedAfterRelease?.();
  assert(
    sharedFirst !== null && sharedBlocked === null && sharedAfterRelease !== null,
    'Redis limiter adapter shares atomic limits across independent server instances (mocked Redis REST)',
  );
  let sharedLimiterFailureClosed = false;
  try {
    await new RedisRestCodeExecutionRateLimiter(
      'https://redis.test',
      'test-token',
      'shared-failure',
      (async () => Response.json({}, { status: 503 })) as typeof fetch,
    ).acquire('user', 'ip');
  } catch {
    sharedLimiterFailureClosed = true;
  }
  assert(sharedLimiterFailureClosed, 'Shared limiter store errors fail closed instead of bypassing rate limits');
}

async function runTests() {
  console.log('\n============================================================');
  console.log('BẮT ĐẦU KIỂM THỬ BẢO MẬT VÀ TÍCH HỢP SUPABASE CHO TINPATH');
  console.log('============================================================\n');

  // Đọc file migration mới nhất
  const migrationPath = path.resolve(process.cwd(), 'supabase/migrations/20261028130000_secure_tinpath_schema_and_rls.sql');
  assert(fs.existsSync(migrationPath), 'File migration 20261028130000_secure_tinpath_schema_and_rls.sql tồn tại');

  const migrationSql = fs.readFileSync(migrationPath, 'utf8');

  // Test 1: Trigger tạo profiles tự động và cố định role 'student'
  console.log('\n--- Nhóm 1: Kiểm thử Profiles và Auth ---');
  const hasTriggerUser = migrationSql.includes('handle_new_user') && migrationSql.includes('on_auth_user_created');
  assert(hasTriggerUser, 'Trigger on_auth_user_created được định nghĩa');

  const hasStrictStudentRole = migrationSql.includes("'student', -- Luôn là student, không tin cậy client metadata")
    || (migrationSql.includes('handle_new_user') && migrationSql.includes("'student'"));
  assert(hasStrictStudentRole, 'Trigger handle_new_user luôn gán role là student, không dùng user metadata');

  const ignoresRoleMetadata = !migrationSql.includes("COALESCE(NEW.raw_user_meta_data->>'role'");
  assert(ignoresRoleMetadata, 'Trigger handle_new_user không tin tưởng metadata role từ client');

  // Test 2: Trigger bảo vệ các trường nhạy cảm trong profiles (role, email, xp)
  const hasProtectTrigger = migrationSql.includes('protect_profile_fields') && migrationSql.includes('trg_protect_profile_fields');
  assert(hasProtectTrigger, 'Trigger protect_profile_fields được cài đặt trên bảng profiles');

  const protectsRole = migrationSql.includes('NEW.role := OLD.role');
  assert(protectsRole, 'Client không thể tự nâng quyền thành teacher (role được giữ nguyên)');

  const protectsEmail = migrationSql.includes('NEW.email := OLD.email');
  assert(protectsEmail, 'Client không thể tự sửa email qua direct update');

  const protectsXP = migrationSql.includes('NEW.xp := OLD.xp');
  assert(protectsXP, 'Client không thể tự sửa hoặc gian lận XP qua direct update');

  // Test 3: RLS trên profiles
  const hasProfilesRLS = migrationSql.includes('ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY');
  assert(hasProfilesRLS, 'Đã bật Row Level Security (RLS) cho bảng profiles');

  const hasOwnProfileSelect = migrationSql.includes('CREATE POLICY "Users can read own profile"') && migrationSql.includes('auth.uid() = id');
  assert(hasOwnProfileSelect, 'Học sinh chỉ được SELECT đọc hồ sơ của chính mình (auth.uid() = id)');

  // Test 4: View câu hỏi công khai exam_questions_public
  console.log('\n--- Nhóm 2: Kiểm thử Questions và View giấu đáp án ---');
  const hasPublicQuestionsView = migrationSql.includes('CREATE OR REPLACE VIEW public.exam_questions_public');
  assert(hasPublicQuestionsView, 'View exam_questions_public tồn tại');

  const viewMatch = migrationSql.match(/CREATE OR REPLACE VIEW public\.exam_questions_public[\s\S]*?FROM public\.questions/);
  const viewContent = viewMatch ? viewMatch[0] : '';

  const hidesCorrectAnswerFromView = !viewContent.includes('q.correct_answer');
  assert(hidesCorrectAnswerFromView, 'View exam_questions_public không chọn correct_answer');

  const hidesExplanationFromView = !viewContent.includes('q.explanation');
  assert(hidesExplanationFromView, 'View exam_questions_public không chọn explanation');

  const stripsIsCorrectFromStatements = migrationSql.includes("jsonb_build_object(\n                    'id', elem->>'id',\n                    'text', elem->>'text'\n                )");
  assert(stripsIsCorrectFromStatements, 'Mệnh đề đúng/sai (Part 2) trong view đã loại bỏ thuộc tính isCorrect');

  const restrictsDirectQuestions = migrationSql.includes('CREATE POLICY "Teachers can read full questions"')
    && !migrationSql.includes('CREATE POLICY "Public read questions" ON public.questions FOR SELECT USING (true)');
  assert(restrictsDirectQuestions, 'Bảng questions gốc đã thu hồi quyền SELECT công khai, chỉ cho phép giáo viên');

  // Test 5: View bảng xếp hạng công khai leaderboard_public
  console.log('\n--- Nhóm 3: Kiểm thử Leaderboard không để lộ Email ---');
  const hasLeaderboardView = migrationSql.includes('CREATE OR REPLACE VIEW public.leaderboard_public');
  assert(hasLeaderboardView, 'View leaderboard_public tồn tại');

  const leaderboardHidesEmail = migrationSql.includes('CREATE OR REPLACE VIEW public.leaderboard_public')
    && !migrationSql.match(/VIEW public\.leaderboard_public[\s\S]*?SELECT[\s\S]*?email[\s\S]*?FROM public\.profiles/);
  assert(Boolean(leaderboardHidesEmail), 'View leaderboard_public không chứa trường email của học sinh');

  // Test 6: RPC chấm điểm an toàn phía server
  console.log('\n--- Nhóm 4: Kiểm thử Server RPC Chấm điểm & Cấp XP ---');
  const hasSecureSubmitExamRpc = migrationSql.includes('submit_exam_attempt_secure');
  assert(hasSecureSubmitExamRpc, 'Hàm RPC submit_exam_attempt_secure tồn tại');

  const verifiesAuthInSubmitExam = migrationSql.includes('v_user_id := auth.uid()') && migrationSql.includes('IF v_user_id IS NULL THEN');
  assert(verifiesAuthInSubmitExam, 'submit_exam_attempt_secure kiểm tra xác thực người dùng (auth.uid())');

  const gradesOnServer = migrationSql.includes('0.25') && migrationSql.includes('0.10') && migrationSql.includes('1.00');
  assert(gradesOnServer, 'submit_exam_attempt_secure chấm điểm theo chuẩn thang điểm Bộ GD&ĐT');

  const hasDailyChallengeRpc = migrationSql.includes('submit_daily_challenge_secure');
  assert(hasDailyChallengeRpc, 'Hàm RPC submit_daily_challenge_secure tồn tại');

  // Test 7: RLS cho các bảng Lớp học, bài tập, lịch sử thi
  console.log('\n--- Nhóm 5: Kiểm thử Quyền Tối thiểu (RLS) ---');
  const hasAttemptsRLS = migrationSql.includes('CREATE POLICY "Users can read own attempts"')
    && migrationSql.includes('auth.uid() = user_id');
  assert(hasAttemptsRLS, 'Người dùng chỉ xem được lịch sử thi của chính mình (exam_attempts)');

  const hasTeacherClassroomRLS = migrationSql.includes('CREATE POLICY "Teachers can manage own classrooms"')
    && migrationSql.includes("role = 'teacher'");
  assert(hasTeacherClassroomRLS, 'Chỉ giáo viên sở hữu mới được quản lý lớp học của mình (classrooms)');

  const hasKnowledgeChunksSecurity = migrationSql.includes('match_knowledge_chunks')
    && migrationSql.includes('SET search_path = public')
    && migrationSql.includes('LEAST(GREATEST(match_count, 1), 20)');
  assert(hasKnowledgeChunksSecurity, 'Hàm match_knowledge_chunks có search_path và giới hạn tham số chống DoS');

  // Test 8: Frontend Service đồng bộ hóa
  console.log('\n--- Nhóm 6: Kiểm thử Frontend Service (supabaseDbService.ts) ---');
  const dbServicePath = path.resolve(process.cwd(), 'src/services/supabaseDbService.ts');
  const dbServiceCode = fs.readFileSync(dbServicePath, 'utf8');

  const usesQuestionsPublicView = dbServiceCode.includes(".from('exam_questions_public')");
  assert(usesQuestionsPublicView, 'supabaseDbService.getExams truy vấn từ exam_questions_public');

  const usesLeaderboardPublicView = dbServiceCode.includes(".from('leaderboard_public')");
  assert(usesLeaderboardPublicView, 'supabaseDbService.getLeaderboard truy vấn từ leaderboard_public');

  const updateProfileExcludesSensitiveFields = !dbServiceCode.includes('xp: updates.xp')
    && !dbServiceCode.includes('role: updates.role')
    && !dbServiceCode.includes('email: updates.email');
  assert(updateProfileExcludesSensitiveFields, 'updateProfile không gửi role, email, xp trong update payload');

  const hasSecureExamSubmitClient = dbServiceCode.includes('submitExamAttemptSecure');
  assert(hasSecureExamSubmitClient, 'supabaseDbService cung cấp hàm submitExamAttemptSecure');

  // Test 9: Khả năng xử lý dữ liệu rỗng và không crash
  console.log('\n--- Nhóm 7: Kiểm thử Khả năng Xử lý Dữ liệu Rỗng & Lỗi ---');
  const emptyExamHandling = dbServiceCode.includes('if (error || !dbExams || dbExams.length === 0)')
    && dbServiceCode.includes('return OFFICIAL_EXAMS');
  assert(emptyExamHandling, 'Khi bảng exams rỗng hoặc lỗi, tự động fallback về OFFICIAL_EXAMS mà không crash');

  const emptyQuestionsHandling = dbServiceCode.includes('if (qErr || !dbQuestions || dbQuestions.length === 0)')
    && dbServiceCode.includes('return OFFICIAL_EXAMS');
  assert(emptyQuestionsHandling, 'Khi bảng questions rỗng hoặc lỗi, tự động fallback an toàn');

  // Test 10: Chuẩn hóa dữ liệu người dùng mới & Tách biệt Demo Data
  console.log('\n--- Nhóm 8: Kiểm thử Chuẩn hóa Dữ liệu Người dùng & Demo Data ---');
  const storageServicePath = path.resolve(process.cwd(), 'src/services/storageService.ts');
  const storageCode = fs.readFileSync(storageServicePath, 'utf8');

  const emptyProfileClean = storageCode.includes('xp: 0')
    && storageCode.includes('streakDays: 0')
    && storageCode.includes('INITIAL_EMPTY_PROFILE');
  assert(emptyProfileClean, 'INITIAL_EMPTY_PROFILE khởi tạo với 0 XP và 0 streak, không mang dữ liệu mẫu');

  const emptyClassroomsClean = storageCode.includes('export const INITIAL_CLASSROOMS: Classroom[] = [];');
  assert(emptyClassroomsClean, 'INITIAL_CLASSROOMS mặc định là mảng rỗng, không chứa lớp học mẫu');

  const emptyAssignmentsClean = storageCode.includes('export const INITIAL_ASSIGNMENTS: Assignment[] = [];');
  assert(emptyAssignmentsClean, 'INITIAL_ASSIGNMENTS mặc định là mảng rỗng, không chứa bài tập mẫu');

  const emptyTransactionsClean = storageCode.includes('getXPTransactions(): XPTransaction[]')
    && !storageCode.includes('xp_init_1');
  assert(emptyTransactionsClean, 'getXPTransactions trả về mảng rỗng cho tài khoản mới (đã loại bỏ giao dịch mẫu xp_init_1)');

  const demoDataPath = path.resolve(process.cwd(), 'src/data/demoData.ts');
  const demoDataExists = fs.existsSync(demoDataPath);
  assert(demoDataExists, 'File demoData.ts tách riêng dữ liệu trải nghiệm và hàm isDemoUser');

  if (demoDataExists) {
    const demoCode = fs.readFileSync(demoDataPath, 'utf8');
    const hasDemoCheck = demoCode.includes('isDemoUser')
      && demoCode.includes('DEMO_STUDENT_EMAIL')
      && demoCode.includes('DEMO_TEACHER_EMAIL');
    assert(hasDemoCheck, 'demoData.ts định nghĩa đầy đủ demo credentials và helper isDemoUser');
  }

  console.log('\n--- Nhóm 9: Kiểm tra ổn định sau audit ---');
  const apiRouterPath = path.resolve(process.cwd(), 'src/server/apiRouter.ts');
  const apiRouterCode = fs.readFileSync(apiRouterPath, 'utf8');
  assert(!apiRouterCode.includes('spawnSync'), 'API không chạy mã người dùng trực tiếp trên máy chủ');
  assert(!apiRouterCode.includes('Access-Control-Allow-Origin'), 'API không bật CORS wildcard');
  assert(
    apiRouterCode.includes('verifySupabaseAccessToken') &&
      apiRouterCode.includes('codeExecutionRateLimiter.acquire') &&
      apiRouterCode.includes('executeOnJudge0'),
    'Code API xác thực Supabase, rate-limit và chuyển yêu cầu qua Judge0 adapter'
  );
  const executionEnginePath = path.resolve(process.cwd(), 'src/components/code_studio/codeExecutionEngine.ts');
  const executionEngineCode = fs.readFileSync(executionEnginePath, 'utf8');
  assert(
    !executionEngineCode.includes('executePythonInBrowserSandbox') &&
      !executionEngineCode.includes('executeCppInBrowserSandbox') &&
      executionEngineCode.includes('Authorization:'),
    'Frontend đã bỏ pseudo-interpreter và gửi access token tới code API'
  );

  const serverPath = path.resolve(process.cwd(), 'server.ts');
  const serverCode = fs.readFileSync(serverPath, 'utf8');
  assert(serverCode.includes('fileURLToPath(import.meta.url)'), 'Server dùng đường dẫn tương thích ES module');

  const examModalPath = path.resolve(process.cwd(), 'src/components/student/ExamTakingModal.tsx');
  const examModalCode = fs.readFileSync(examModalPath, 'utf8');
  assert(examModalCode.includes('tinpath_exam_draft:'), 'Bài thi lưu bản nháp theo tài khoản và đề thi');
  assert(examModalCode.includes('deadlineRef.current - Date.now()'), 'Đồng hồ tính theo deadline thực');
  assert(
    /submitLockRef\.current\s*\|\|\s*isSubmitted/.test(examModalCode) &&
      examModalCode.includes('storageService.getActiveUserId() !== userId'),
    'Chặn nộp bài lặp và chặn nộp dưới sai tài khoản'
  );

  const examPracticePath = path.resolve(process.cwd(), 'src/components/student/ExamPractice.tsx');
  const examPracticeCode = fs.readFileSync(examPracticePath, 'utf8');
  assert(!examPracticeCode.includes('seedTakers'), 'Lượt thi hiển thị không cộng số liệu giả định');

  console.log('\n--- Nhóm 10: Kiểm thử phân vùng dữ liệu người dùng ---');
  runUserStorageIsolationTests();

  console.log('\n--- Nhóm 11: Kiểm thử unit cho Code Sandbox (provider giả lập) ---');
  await runCodeSandboxUnitTests();

  console.log('\n============================================================');
  console.log(`KẾT QUẢ KIỂM THỬ: ${passCount} PASSED, ${failCount} FAILED`);
  console.log('============================================================\n');

  if (failCount > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Lỗi khi chạy kiểm thử:', err);
  process.exit(1);
});
