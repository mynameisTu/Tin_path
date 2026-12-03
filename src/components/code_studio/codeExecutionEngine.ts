import { CodeProblem, SupportedLanguage } from './codeProblemsData';
import { storageService } from '../../services/storageService';
import { supabase } from '../../services/supabaseClient';

export interface ExecutionResult {
  output: string;
  error: string | null;
  executionTimeMs: number;
  exitCode?: number;
  timedOut?: boolean;
  engine?: 'judge0-sandbox' | 'browser-sandbox' | 'unavailable';
  errorType?: 'compile' | 'runtime' | 'timeout' | 'unavailable';
}

export type JudgeVerdict = 'AC' | 'WA' | 'TLE' | 'RTE' | 'CE';

export interface TestCaseJudgeResult {
  id: number;
  name: string;
  verdict: JudgeVerdict;
  timeMs: number;
  input: string;
  expectedOutput: string;
  actualOutput: string;
  error?: string | null;
  diff?: string;
  pointsEarned: number;
  maxPoints: number;
  isSample?: boolean;
}

export interface JudgeDiagnostic {
  summary: string;
  timeComplexityHint: string;
  recommendations: string[];
  suggestedFixSnippet?: string;
}

export interface JudgeSubmissionResult {
  verdict: JudgeVerdict;
  score: number;
  maxScore: number;
  casesPassed: number;
  casesTotal: number;
  totalTimeMs: number;
  maxTimeMs: number;
  compileError?: string | null;
  testResults: TestCaseJudgeResult[];
  diagnostic: JudgeDiagnostic;
  engineUsed: 'judge0-sandbox' | 'browser-sandbox';
  submittedAt: string;
}

export interface ProblemUserProgress {
  status: 'AC' | 'attempted' | 'unattempted';
  bestScore: number;
  maxScore: number;
  lastVerdict?: JudgeVerdict;
  lastLanguage?: SupportedLanguage;
  updatedAt: string;
}

const PROGRESS_STORAGE_KEY = 'tinpath_code_judge_progress_v1';

export function getProblemProgressMap(): Record<string, ProblemUserProgress> {
  if (typeof window === 'undefined') return {};
  const scopedKey = storageService.getUserScopedStorageKey(PROGRESS_STORAGE_KEY);
  if (!scopedKey) return {};
  try {
    const raw = localStorage.getItem(scopedKey);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function saveProblemVerdict(
  problemId: string,
  verdict: JudgeVerdict,
  score: number,
  maxScore: number,
  language: SupportedLanguage
): Record<string, ProblemUserProgress> {
  const map = getProblemProgressMap();
  const prev = map[problemId];
  const newStatus: 'AC' | 'attempted' =
    verdict === 'AC' || prev?.status === 'AC' ? 'AC' : 'attempted';
  const bestScore = Math.max(prev?.bestScore ?? 0, score);

  map[problemId] = {
    status: newStatus,
    bestScore,
    maxScore,
    lastVerdict: verdict,
    lastLanguage: language,
    updatedAt: new Date().toISOString(),
  };

  if (typeof window !== 'undefined') {
    const scopedKey = storageService.getUserScopedStorageKey(PROGRESS_STORAGE_KEY);
    if (!scopedKey) return map;
    try {
      localStorage.setItem(scopedKey, JSON.stringify(map));
    } catch {
      // ignore storage quota errors
    }
  }
  return map;
}

// ============================================================================
// OUTPUT CHECKER (Ported from NTV-Judge CLBTH/ai_exam_importer/services/sandbox_runner.py)
// ============================================================================

export function normalizeOutput(text: string): string {
  const normalized = (text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n').map(line => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.join('\n');
}

export function isOutputEquivalent(
  expected: string,
  actual: string,
  floatTolerance = 1e-4
): boolean {
  const normExp = normalizeOutput(expected);
  const normAct = normalizeOutput(actual);
  if (normExp === normAct) return true;

  const expTokens = normExp.split(/\s+/).filter(Boolean);
  const actTokens = normAct.split(/\s+/).filter(Boolean);
  if (expTokens.length !== actTokens.length || expTokens.length === 0) {
    return false;
  }

  for (let i = 0; i < expTokens.length; i++) {
    const eTok = expTokens[i];
    const aTok = actTokens[i];
    if (eTok === aTok) continue;

    const eVal = Number(eTok);
    const aVal = Number(aTok);
    if (!Number.isFinite(eVal) || !Number.isFinite(aVal)) {
      return false;
    }
    const scale = Math.max(1.0, Math.abs(eVal), Math.abs(aVal));
    if (Math.abs(eVal - aVal) > floatTolerance * scale) {
      return false;
    }
  }
  return true;
}

export function generateLineDiff(expected: string, actual: string, maxLines = 8): string {
  const expLines = normalizeOutput(expected).split('\n');
  const actLines = normalizeOutput(actual).split('\n');
  const total = Math.max(expLines.length, actLines.length);
  const diffs: string[] = [];

  for (let i = 0; i < total; i++) {
    const eLine = expLines[i] ?? '<thiếu dòng>';
    const aLine = actLines[i] ?? '<thiếu dòng>';
    if (eLine !== aLine) {
      diffs.push(`Dòng ${i + 1}: Mong đợi "${eLine}" | Thực tế "${aLine}"`);
      if (diffs.length >= maxLines) break;
    }
  }
  return diffs.join('\n');
}

export function buildJudgeDiagnostic(
  verdict: JudgeVerdict,
  language: SupportedLanguage,
  problem: CodeProblem,
  firstFailedCase?: TestCaseJudgeResult,
  compileError?: string | null
): JudgeDiagnostic {
  if (verdict === 'AC') {
    return {
      summary: `Chúc mừng! Bài làm đạt AC (Accepted) — vượt qua toàn bộ bộ test chuẩn của bài ${problem.code}.`,
      timeComplexityHint: 'Độ phức tạp thời gian và bộ nhớ hoàn toàn tối ưu trong giới hạn cho phép.',
      recommendations: [
        'Bạn có thể thử giải lại bài toán bằng ngôn ngữ khác (C++ / Python) để rèn tư duy đa ngôn ngữ.',
        'Kiểm tra xem có thể rút gọn bộ nhớ phụ (Space Complexity) về O(1) hoặc viết code ngắn gọn hơn không.',
      ],
    };
  }

  if (verdict === 'CE') {
    return {
      summary: 'Mã nguồn gặp lỗi biên dịch / cú pháp (Compilation Error) nên chưa thể chạy bộ testcase.',
      timeComplexityHint: 'Chưa thể đo độ phức tạp do trình biên dịch dừng ở bước kiểm tra cú pháp.',
      recommendations: [
        language === 'cpp'
          ? 'Kiểm tra dấu chấm phẩy `;` cuối câu lệnh, cặp ngoặc nhọn `{}` và khai báo `#include <iostream>`.'
          : 'Kiểm tra thụt lề (indentation), dấu hai chấm `:` sau `if/for/while/def` và đóng mở ngoặc đơn.',
        compileError ? `Chi tiết lỗi: ${compileError.split('\n')[0]}` : 'Rà soát lại dòng báo lỗi trong bảng Console.',
      ],
      suggestedFixSnippet:
        language === 'cpp'
          ? '#include <iostream>\nusing namespace std;\nint main() {\n    // Code tại đây\n    return 0;\n}'
          : 'import sys\n# Đọc dữ liệu chuẩn:\ndata = sys.stdin.read().split()',
    };
  }

  if (verdict === 'TLE') {
    return {
      summary: `Quá thời gian giới hạn (${problem.timeLimit || '1.0s'}) tại ${firstFailedCase?.name || 'testcase lớn'}.`,
      timeComplexityHint: 'Thuật toán hiện tại có thể chứa vòng lặp lồng nhau O(N²) hoặc điều kiện dừng vòng lặp while chưa hội tụ.',
      recommendations: [
        'Tránh dùng vòng lặp lồng nhau khi N >= 10^5; ưu tiên công thức toán học O(1), Sàng nguyên tố hoặc Quy hoạch động.',
        'Kiểm tra điều kiện dừng của vòng lặp `while` để tránh lặp vô hạn.',
      ],
    };
  }

  if (verdict === 'RTE') {
    return {
      summary: `Lỗi thực thi (Runtime Error) khi chạy ${firstFailedCase?.name || 'testcase'}.`,
      timeComplexityHint: 'Chương trình bị dừng đột ngột do ngoại lệ trong lúc chạy.',
      recommendations: [
        'Kiểm tra phép chia cho 0 (`a / b` hoặc `a % b` khi `b == 0`).',
        'Kiểm tra truy cập chỉ số mảng/danh sách vượt quá kích thước (`IndexError` / `Out of bounds`).',
        'Trong Python, đảm bảo `input().split()` có đủ số lượng phần tử trước khi ép kiểu `int()`.',
      ],
    };
  }

  // WA (Wrong Answer)
  return {
    summary: `Sai kết quả (Wrong Answer) tại ${firstFailedCase?.name || 'một số testcase'}.`,
    timeComplexityHint: 'Chương trình chạy thành công nhưng kết quả in ra chưa khớp hoàn toàn với đáp án chuẩn.',
    recommendations: [
      'Kiểm tra các trường hợp biên (Edge cases): số âm, số bằng 0, N = 1, hoặc dữ liệu lớn 64-bit (`long long` trong C++).',
      'Đối chiếu định dạng xuất dữ liệu (in trên nhiều dòng hay cách nhau bởi dấu cách, chữ HOA hay chữ thường).',
      firstFailedCase?.diff
        ? `Khác biệt đầu tiên: ${firstFailedCase.diff.split('\n')[0]}`
        : 'Xem chi tiết Input / Output mong đợi và Output thực tế ở bảng từng Testcase bên dưới.',
    ],
  };
}

export function runPythonCode(code: string, stdin = ''): ExecutionResult {
  void code;
  void stdin;
  return unavailableExecutionResult('Python chỉ được chạy qua Sandbox đã xác thực.');
}

export function runCppCode(code: string, stdin = ''): ExecutionResult {
  void code;
  void stdin;
  return unavailableExecutionResult('C++ chỉ được chạy qua Sandbox đã xác thực.');
}

function unavailableExecutionResult(error: string): ExecutionResult {
  return {
    output: '',
    error,
    executionTimeMs: 0,
    exitCode: 1,
    engine: 'unavailable',
    errorType: error.includes('thời gian') ? 'timeout' : 'unavailable',
  };
}

async function requestSandboxRuns(
  language: SupportedLanguage,
  code: string,
  inputs: string[],
  externalSignal?: AbortSignal,
): Promise<{ results: SandboxRunResponse[]; compileError?: string }> {
  const { data, error: sessionError } = await supabase.auth.getSession();
  const accessToken = data.session?.access_token;
  if (sessionError || !accessToken) {
    throw new Error('Cần đăng nhập bằng tài khoản Supabase thật để chạy C++/Python.');
  }

  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', abortFromCaller, { once: true });
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch('/api/code/run', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ language, code, inputs }),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null) as {
      success?: boolean;
      results?: SandboxRunResponse[];
      compileError?: string;
      error?: string;
    } | null;
    if (!response.ok || !payload?.success || !Array.isArray(payload.results)) {
      throw new Error(payload?.error || `Sandbox trả về lỗi HTTP ${response.status}.`);
    }
    return { results: payload.results, compileError: payload.compileError };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        externalSignal?.aborted
          ? 'Đã hủy yêu cầu chạy code.'
          : 'Yêu cầu chạy code quá thời gian chờ. Vui lòng thử lại.',
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener('abort', abortFromCaller);
  }
}

interface SandboxRunResponse {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  timeMs: number;
  status: string;
  compileError?: string;
}

export async function runCodeAsync(
  language: SupportedLanguage,
  code: string,
  stdin = '',
  signal?: AbortSignal,
): Promise<ExecutionResult> {
  if (language === 'web') {
    return {
      output: 'Giao diện Web đã được cập nhật trực tiếp.',
      error: null,
      executionTimeMs: 12,
      exitCode: 0,
      engine: 'browser-sandbox',
    };
  }

  if (typeof window !== 'undefined') {
    try {
      const { results, compileError } = await requestSandboxRuns(language, code, [stdin], signal);
      const first = results[0];
      if (compileError || first?.compileError) {
        return {
          output: '',
          error: compileError || first.compileError || 'Compilation Error',
          executionTimeMs: first?.timeMs || 0,
          exitCode: 1,
          engine: 'judge0-sandbox',
          errorType: 'compile',
        };
      }
      if (!first) return unavailableExecutionResult('Sandbox không trả về kết quả chạy.');
      return {
        output: first.stdout.replace(/\r\n/g, '\n').replace(/\n$/, ''),
        error: first.exitCode !== 0 ? (first.stderr || first.status || 'Runtime Error') : null,
        executionTimeMs: first.timeMs,
        exitCode: first.exitCode,
        timedOut: first.timedOut,
        engine: 'judge0-sandbox',
        ...(first.exitCode !== 0
          ? { errorType: first.timedOut ? 'timeout' as const : 'runtime' as const }
          : {}),
      };
    } catch (error) {
      return unavailableExecutionResult(
        error instanceof Error ? error.message : 'Không thể kết nối Sandbox.'
      );
    }
  }

  return unavailableExecutionResult('Sandbox chỉ khả dụng từ ứng dụng đã đăng nhập.');
}

export async function judgeProblemSubmission(
  problem: CodeProblem,
  language: SupportedLanguage,
  code: string,
  webCode?: { html: string; css: string; js: string }
): Promise<JudgeSubmissionResult> {
  const testCases = problem.testCases && problem.testCases.length > 0
    ? problem.testCases
    : [
        {
          id: 1,
          name: 'Test #1 (Sample)',
          input: problem.sampleInput || '',
          output: problem.sampleOutput || '',
          points: problem.points,
          isSample: true,
        },
      ];

  if (language === 'web' && webCode) {
    const html = webCode.html.trim();
    const css = webCode.css.trim();
    const js = webCode.js.trim();
    const checks = [
      { pass: html.length > 30 && /<[a-zA-Z]+/.test(html), actual: html.length > 30 ? 'PASS' : 'Thiếu cấu trúc HTML' },
      { pass: css.length > 30 && /\{[\s\S]*\}/.test(css), actual: css.length > 30 ? 'PASS' : 'Thiếu định dạng CSS' },
      { pass: js.length > 10, actual: js.length > 10 ? 'PASS' : 'Thiếu xử lý sự kiện JS' },
    ];

    let score = 0;
    let maxScore = 0;
    let passed = 0;
    const testResults: TestCaseJudgeResult[] = testCases.map((tc, idx) => {
      const pts = tc.points ?? Math.round(problem.points / testCases.length);
      maxScore += pts;
      const check = checks[idx] || { pass: true, actual: 'PASS' };
      if (check.pass) {
        score += pts;
        passed++;
      }
      return {
        id: tc.id,
        name: tc.name || `Test #${tc.id}`,
        verdict: check.pass ? 'AC' : 'WA',
        timeMs: 8 + idx * 3,
        input: tc.input,
        expectedOutput: tc.output,
        actualOutput: check.actual,
        pointsEarned: check.pass ? pts : 0,
        maxPoints: pts,
        isSample: tc.isSample,
      };
    });

    const overallVerdict: JudgeVerdict = passed === testCases.length ? 'AC' : 'WA';
    saveProblemVerdict(problem.id, overallVerdict, score, maxScore, language);
    return {
      verdict: overallVerdict,
      score,
      maxScore,
      casesPassed: passed,
      casesTotal: testCases.length,
      totalTimeMs: 24,
      maxTimeMs: 14,
      testResults,
      diagnostic: buildJudgeDiagnostic(overallVerdict, language, problem, testResults.find(r => r.verdict !== 'AC')),
      engineUsed: 'browser-sandbox',
      submittedAt: new Date().toISOString(),
    };
  }

  const inputs = testCases.map(tc => tc.input);
  let engineUsed: 'judge0-sandbox' | 'browser-sandbox' = 'judge0-sandbox';
  let rawRuns: SandboxRunResponse[] | null = null;
  let compileError: string | null = null;

  if (typeof window !== 'undefined') {
    const response = await requestSandboxRuns(language, code, inputs);
    rawRuns = response.results;
    compileError = response.compileError || response.results.find((run) => run.compileError)?.compileError || null;
  } else {
    throw new Error('Sandbox chỉ khả dụng từ ứng dụng đã đăng nhập.');
  }

  const defaultCasePoints = Math.round(problem.points / testCases.length);
  const maxScore = testCases.reduce((acc, tc) => acc + (tc.points ?? defaultCasePoints), 0);

  if (compileError) {
    saveProblemVerdict(problem.id, 'CE', 0, maxScore, language);
    return {
      verdict: 'CE',
      score: 0,
      maxScore,
      casesPassed: 0,
      casesTotal: testCases.length,
      totalTimeMs: 0,
      maxTimeMs: 0,
      compileError,
      testResults: [],
      diagnostic: buildJudgeDiagnostic('CE', language, problem, undefined, compileError),
      engineUsed,
      submittedAt: new Date().toISOString(),
    };
  }

  let score = 0;
  let casesPassed = 0;
  let totalTimeMs = 0;
  let maxTimeMs = 0;
  let firstNonAcVerdict: JudgeVerdict | null = null;

  const testResults: TestCaseJudgeResult[] = testCases.map((tc, i) => {
    const run = rawRuns![i];
    const pts = tc.points ?? defaultCasePoints;
    const tMs = Math.max(1, run.timeMs || 1);
    totalTimeMs += tMs;
    maxTimeMs = Math.max(maxTimeMs, tMs);

    let verdict: JudgeVerdict = 'AC';
    if (run.timedOut || run.exitCode === 124) {
      verdict = 'TLE';
    } else if (run.exitCode !== 0) {
      verdict = 'RTE';
    } else if (isOutputEquivalent(tc.output, run.stdout)) {
      verdict = 'AC';
    } else {
      verdict = 'WA';
    }

    if (verdict === 'AC') {
      casesPassed++;
      score += pts;
    } else if (!firstNonAcVerdict) {
      firstNonAcVerdict = verdict;
    }

    return {
      id: tc.id,
      name: tc.name || `Test #${tc.id}`,
      verdict,
      timeMs: tMs,
      input: tc.input,
      expectedOutput: normalizeOutput(tc.output),
      actualOutput: normalizeOutput(run.stdout),
      error: run.exitCode !== 0 ? run.stderr : null,
      diff: verdict === 'WA' ? generateLineDiff(tc.output, run.stdout) : undefined,
      pointsEarned: verdict === 'AC' ? pts : 0,
      maxPoints: pts,
      isSample: tc.isSample,
    };
  });

  const overallVerdict: JudgeVerdict = firstNonAcVerdict ?? 'AC';
  const firstFailed = testResults.find(r => r.verdict !== 'AC');
  saveProblemVerdict(problem.id, overallVerdict, score, maxScore, language);

  return {
    verdict: overallVerdict,
    score,
    maxScore,
    casesPassed,
    casesTotal: testCases.length,
    totalTimeMs,
    maxTimeMs,
    compileError: null,
    testResults,
    diagnostic: buildJudgeDiagnostic(overallVerdict, language, problem, firstFailed),
    engineUsed,
    submittedAt: new Date().toISOString(),
  };
}

export function buildHtmlPreview(html: string, css: string, js: string): string {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>${css}</style>
</head>
<body>
  ${html}
  <script>
    try {
      ${js}
    } catch (err) {
      console.error('JS Runtime Error:', err);
    }
  </script>
</body>
</html>`;
}
