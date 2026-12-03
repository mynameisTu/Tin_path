const accessToken = process.env.CODE_EXECUTION_TEST_ACCESS_TOKEN;
const baseUrl = (process.env.CODE_EXECUTION_TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const judge0Url = process.env.JUDGE0_API_URL;

if (!accessToken || !judge0Url) {
  console.error(
    'BLOCKED: Set CODE_EXECUTION_TEST_ACCESS_TOKEN and JUDGE0_API_URL, start TinPath server, then rerun this integration test.',
  );
  process.exit(2);
}

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string) {
  if (condition) {
    console.log(`PASS ${name}`);
    passed += 1;
  } else {
    console.error(`FAIL ${name}`);
    failed += 1;
  }
}

async function submit(body: unknown, token = accessToken) {
  return fetch(`${baseUrl}/api/code/run`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function run() {
  const unauthenticated = await submit(
    { language: 'python', code: 'print(1)', inputs: [''] },
    '',
  );
  assert(unauthenticated.status === 401, 'unauthenticated code submission is rejected');

  const cpp = await submit({
    language: 'cpp',
    code: '#include <iostream>\nint main(){ int a,b; std::cin>>a>>b; std::cout<<a+b<<"\\n"; }',
    inputs: ['5 7'],
  });
  const cppBody = await cpp.json() as { results?: Array<{ stdout?: string; exitCode?: number }> };
  assert(cpp.ok && cppBody.results?.[0]?.stdout?.trim() === '12', 'real sandbox compiles/runs C++ with stdin/stdout');

  const python = await submit({
    language: 'python',
    code: 'a, b = map(int, input().split())\nprint(a + b)',
    inputs: ['4 9'],
  });
  const pythonBody = await python.json() as { results?: Array<{ stdout?: string; exitCode?: number }> };
  assert(python.ok && pythonBody.results?.[0]?.stdout?.trim() === '13', 'real sandbox runs Python with stdin/stdout');

  const compile = await submit({ language: 'cpp', code: 'int main( {', inputs: [''] });
  const compileBody = await compile.json() as { compileError?: string };
  assert(compile.ok && Boolean(compileBody.compileError), 'real provider compile diagnostics are returned');

  const runtime = await submit({
    language: 'python',
    code: 'raise RuntimeError("integration-test")',
    inputs: [''],
  });
  const runtimeBody = await runtime.json() as { results?: Array<{ exitCode?: number; stderr?: string }> };
  assert(runtime.ok && runtimeBody.results?.[0]?.exitCode !== 0 && Boolean(runtimeBody.results?.[0]?.stderr),
    'real provider reports Python runtime errors');

  const timeout = await submit({ language: 'python', code: 'while True: pass', inputs: [''] });
  const timeoutBody = await timeout.json() as { results?: Array<{ timedOut?: boolean }> };
  assert(timeout.ok && timeoutBody.results?.[0]?.timedOut === true, 'real provider enforces the execution timeout');

  const oversized = await submit({
    language: 'python',
    code: `#${'x'.repeat(32 * 1024)}\nprint(1)`,
    inputs: [''],
  });
  assert(oversized.status === 413, 'oversized source is rejected');

  const unsupported = await submit({ language: 'javascript', code: 'console.log(1)', inputs: [''] });
  assert(unsupported.status === 400, 'unsupported language is rejected');

  let limitedByRate = false;
  for (let i = 0; i < 7; i += 1) {
    const response = await submit({ language: 'unsupported', code: 'x', inputs: [''] });
    if (response.status === 429) limitedByRate = true;
  }
  assert(limitedByRate, 'authenticated user rate limit returns HTTP 429');

  console.log(`REAL SANDBOX INTEGRATION: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((error) => {
  console.error('REAL SANDBOX INTEGRATION FAILED:', error);
  process.exit(1);
});
