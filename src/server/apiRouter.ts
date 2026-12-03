import { IncomingMessage, ServerResponse } from 'http';
import {
  generateHighThinkingExplanation,
  searchGroundedQuery,
  generateFastHint,
  generateAdaptiveStudyPlan,
  generateDiagnosticAnalysis,
  generateEducationalImage,
  startVeoVideoGeneration,
  analyzeVideoContent,
  generateEmbedding,
  generateRagTutorResponse,
  generateRemedialExamFromMistakes,
} from './gemini.ts';
import {
  executeOnJudge0,
  isJudge0Configured,
  SandboxProviderError,
  type SandboxLanguage,
} from './codeSandbox.ts';
import {
  createCodeExecutionRateLimiter,
  getSupabaseServerConfig,
  resolveClientAddress,
  verifySupabaseAccessToken,
  type CodeExecutionLimiter,
} from './codeExecutionSecurity.ts';

let codeExecutionRateLimiter: CodeExecutionLimiter | undefined;
const MAX_CODE_REQUEST_BYTES = 640 * 1024;

class ApiRequestError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

// Helper to parse JSON body from incoming stream
async function parseJsonBody(
  req: IncomingMessage,
  maxBytes = Number.POSITIVE_INFINITY,
  timeoutMs = 0,
  signal?: AbortSignal,
): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    let bodyBytes = 0;
    let settled = false;
    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!req.destroyed) req.resume();
      reject(error);
    };
    const onData = (chunk: Buffer | string) => {
      bodyBytes += Buffer.byteLength(chunk);
      if (bodyBytes > maxBytes) {
        fail(new ApiRequestError('Yêu cầu vượt giới hạn kích thước.', 413));
        return;
      }
      body += chunk.toString();
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new ApiRequestError('Nội dung JSON không hợp lệ.', 400));
      }
    };
    const onError = (error: Error) => fail(error);
    const onAbort = () => fail(new ApiRequestError('Yêu cầu đã bị hủy do client disconnect.', 499));
    const timeout = timeoutMs > 0
      ? setTimeout(
          () => fail(new ApiRequestError('Hết thời gian chờ nội dung request.', 408)),
          timeoutMs,
        )
      : null;
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sendJson(res: ServerResponse, statusCode: number, data: any) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(data));
}

export async function handleApiRoute(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = req.url || '';
  let pathname = url;
  try {
    pathname = new URL(url, 'http://localhost').pathname;
  } catch {
    // Keep the raw URL so malformed paths return the regular not-found response.
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }

  if (!url.startsWith('/api/')) {
    return false;
  }

  try {
    // 1. Health check
    if (pathname === '/api/health') {
      sendJson(res, 200, {
        status: 'ok',
        appName: 'TinPath',
        version: '1.0.0',
        timestamp: new Date().toISOString(),
      });
      return true;
    }

    if (pathname === '/api/code/run') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { success: false, error: 'Phương thức không được hỗ trợ.' });
        return true;
      }

      const supabaseConfig = getSupabaseServerConfig();
      if (!supabaseConfig) {
        sendJson(res, 503, {
          success: false,
          error: 'Máy chủ chưa cấu hình xác thực Supabase cho dịch vụ chạy code.',
        });
        return true;
      }

      const authorization = req.headers.authorization || '';
      const bearerMatch = authorization.match(/^Bearer\s+([^\s]+)$/i);
      if (!bearerMatch) {
        sendJson(res, 401, { success: false, error: 'Vui lòng đăng nhập để chạy code.' });
        return true;
      }

      const userId = await verifySupabaseAccessToken(bearerMatch[1]);
      if (!userId) {
        sendJson(res, 401, { success: false, error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' });
        return true;
      }

      if (!isJudge0Configured()) {
        sendJson(res, 503, {
          success: false,
          error: 'Judge0 chưa cấu hình API endpoint/key hoặc chưa xác nhận network isolation.',
        });
        return true;
      }

      let releaseRateSlot: (() => Promise<void>) | null;
      try {
        codeExecutionRateLimiter ||= createCodeExecutionRateLimiter();
        releaseRateSlot = await codeExecutionRateLimiter.acquire(
          userId,
          resolveClientAddress(
            req.socket.remoteAddress,
            typeof req.headers['x-forwarded-for'] === 'string'
              ? req.headers['x-forwarded-for']
              : undefined,
          ),
        );
      } catch {
        sendJson(res, 503, { success: false, error: 'Bộ giới hạn truy cập hiện không khả dụng.' });
        return true;
      }
      if (!releaseRateSlot) {
        sendJson(res, 429, { success: false, error: 'Bạn đã gửi quá nhiều yêu cầu chạy code. Vui lòng thử lại sau.' });
        return true;
      }

      const executionAbort = new AbortController();
      const onRequestAborted = () => executionAbort.abort();
      const onResponseClosed = () => {
        if (!res.writableEnded) executionAbort.abort();
      };
      req.on('aborted', onRequestAborted);
      res.on('close', onResponseClosed);
      if (req.aborted || res.destroyed) executionAbort.abort();
      try {
        const body = await parseJsonBody(req, MAX_CODE_REQUEST_BYTES, 5000, executionAbort.signal);
        const language = body?.language;
        const code = body?.code;
        const inputs = body?.inputs;
        if (language !== 'cpp' && language !== 'python') {
          sendJson(res, 400, { success: false, error: 'Chỉ hỗ trợ C++ và Python.' });
          return true;
        }
        if (
          typeof code !== 'string' ||
          !Array.isArray(inputs) ||
          inputs.length < 1 ||
          inputs.some((input: unknown) => typeof input !== 'string')
        ) {
          sendJson(res, 400, { success: false, error: 'Yêu cầu phải có code và danh sách stdin hợp lệ.' });
          return true;
        }

        const results = await executeOnJudge0(
          language as SandboxLanguage,
          code,
          inputs as string[],
          process.env,
          fetch,
          executionAbort.signal,
        );
        const compileError = results.find((result) => result.compileError)?.compileError;
        sendJson(res, 200, {
          success: true,
          supported: true,
          results,
          ...(compileError ? { compileError } : {}),
        });
      } finally {
        req.off('aborted', onRequestAborted);
        res.off('close', onResponseClosed);
        await releaseRateSlot();
      }
      return true;
    }

    // 2. High Thinking AI Tutor (Gemini 4 Argon)
    if (url === '/api/gemini/thinking' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await generateHighThinkingExplanation({
        topicTitle: body.topicTitle || 'Tổng quan Tin học THPT',
        userQuestion: body.userQuestion || '',
        studentContext: body.studentContext,
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 3. Search Grounding (Gemini 3.8 Flash with googleSearch)
    if (url === '/api/gemini/search' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await searchGroundedQuery(body.query || 'Cấu trúc đề thi tốt nghiệp THPT môn Tin học 2025');
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 4. Fast Question Hint (Gemini 3.1 Flash-Lite)
    if (url === '/api/gemini/hint' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await generateFastHint(body.questionContent || '', body.options || '');
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 5. Adaptive Study Plan
    if (url === '/api/gemini/study-plan' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await generateAdaptiveStudyPlan({
        studentName: body.studentName || 'Học sinh TinPath',
        grade: body.grade || '12',
        track: body.track || 'CS',
        targetScore: body.targetScore || 8.5,
        dailyStudyMinutes: body.dailyStudyMinutes || 45,
        diagnosticScore: body.diagnosticScore,
        weakTopics: body.weakTopics || [],
        daysRemaining: body.daysRemaining || 75,
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 5b. Diagnostic Competency Analysis (Gemini 3.8 Flash)
    if (url === '/api/gemini/diagnostic-analysis' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await generateDiagnosticAnalysis({
        studentName: body.studentName || 'Học sinh TinPath',
        grade: body.grade || '12',
        track: body.track || 'CS',
        score: body.score ?? 7.0,
        totalQuestions: body.totalQuestions ?? 10,
        correctCount: body.correctCount ?? 7,
        topicBreakdown: body.topicBreakdown || [],
        wrongQuestions: body.wrongQuestions || [],
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 5c. AI Remedial Exam Generator from Mistakes (Gemini Flash)
    if (url === '/api/gemini/generate-remedial-exam' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await generateRemedialExamFromMistakes({
        wrongQuestions: body.wrongQuestions || [],
        mode: body.mode || 'variation',
        questionCount: body.questionCount || 10,
        studentTrack: body.studentTrack || 'CS',
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 6. Educational Image Generation (1K, 2K, 4K)
    if (url === '/api/gemini/generate-image' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await generateEducationalImage({
        topicTitle: body.topicTitle || 'Kiến trúc máy tính và mạng',
        description: body.description || 'Infographic minh họa các tầng mạng',
        resolution: body.resolution || '1K',
        aspectRatio: body.aspectRatio || '16:9',
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 7. Veo Video Generation
    if (url === '/api/gemini/generate-video' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await startVeoVideoGeneration({
        prompt: body.prompt || 'Mô phỏng 3D dòng dữ liệu truyền qua bộ chuyển mạch Switch và Router',
        aspectRatio: body.aspectRatio || '16:9',
        resolution: body.resolution || '720p',
        imageBase64: body.imageBase64,
        imageMimeType: body.imageMimeType,
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 8. Video Understanding & Analysis
    if (url === '/api/gemini/analyze-video' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      if (!body.videoBase64) {
        sendJson(res, 400, { success: false, error: 'Thiếu dữ liệu video base64' });
        return true;
      }
      const result = await analyzeVideoContent({
        videoBase64: body.videoBase64,
        mimeType: body.mimeType || 'video/mp4',
        userPrompt: body.userPrompt || 'Tóm tắt các khái niệm tin học được đề cập trong video',
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 9. Server-side XP Verification Engine (Rule 9: Module tính điểm tập trung, chống gian lận)
    if (url === '/api/xp/verify' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const { type, score, correctCount, totalQuestions, currentStreak } = body;

      let awardedXP = 0;
      let reason = '';

      if (type === 'daily_challenge') {
        const validCorrect = Math.min(Math.max(correctCount || 0, 0), 10);
        awardedXP = 30 + validCorrect * 5;
        reason = `Hoàn thành thử thách 10 câu hằng ngày (${validCorrect}/10 câu đúng)`;
      } else if (type === 'exam') {
        const validScore = Math.min(Math.max(score || 0, 0), 10);
        awardedXP = Math.round(validScore * 10);
        if (validScore >= 9.0) {
          awardedXP += 25;
          reason = `Đạt điểm xuất sắc (${validScore}đ) bài thi thử tốt nghiệp`;
        } else {
          reason = `Hoàn thành bài thi thử (${validScore}đ)`;
        }
      } else if (type === 'streak_milestone') {
        if (currentStreak === 7) awardedXP = 50;
        else if (currentStreak === 14) awardedXP = 100;
        else if (currentStreak === 30) awardedXP = 200;
        reason = `Thưởng mốc chuỗi học ${currentStreak} ngày liên tiếp`;
      }

      sendJson(res, 200, {
        success: true,
        awardedXP,
        reason,
        verifiedAt: new Date().toISOString(),
      });
      return true;
    }

    // 10. Text Embedding (text-embedding-004) — Dùng cho RAG vector search
    if (url === '/api/gemini/embed' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      if (!body.text || typeof body.text !== 'string') {
        sendJson(res, 400, { success: false, error: 'Thiếu trường "text" để tạo embedding' });
        return true;
      }
      const embedding = await generateEmbedding(body.text);
      sendJson(res, 200, { success: true, embedding });
      return true;
    }

    // 11. RAG AI Tutor — Trả lời có tài liệu SGK từ pgvector
    if (url === '/api/gemini/rag-tutor' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await generateRagTutorResponse({
        topicTitle: body.topicTitle || 'Tổng quan Tin học THPT',
        userQuestion: body.userQuestion || '',
        studentContext: body.studentContext,
        sgkContext: body.sgkContext || '',
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    sendJson(res, 404, { error: 'Không tìm thấy API endpoint' });
    return true;
  } catch (error: any) {
    if (error instanceof ApiRequestError || error instanceof SandboxProviderError) {
      sendJson(res, error.statusCode, { success: false, error: error.message });
      return true;
    }
    console.error('API Error:', error);
    sendJson(res, 500, {
      success: false,
      error: error.message || 'Lỗi xử lý server nội bộ',
    });
    return true;
  }
}
