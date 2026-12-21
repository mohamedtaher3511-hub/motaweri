import { GoogleGenAI } from '@google/genai';

export interface StructuredJsonRequest {
  systemInstruction: string;
  prompt: string;
  schema?: Record<string, any>;
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  maxRetries?: number;
}

export interface StructuredJsonResponse<T> {
  data: T;
  provider: 'gemini' | 'local';
  model: string;
  estimatedTokens: number;
}

export interface AiProviderStatus {
  provider: 'gemini' | 'local' | 'none';
  model: string;
  configured: boolean;
  isLocal: boolean;
}

export interface BanjarAiProvider {
  readonly status: AiProviderStatus;
  generateJson<T>(req: StructuredJsonRequest): Promise<StructuredJsonResponse<T>>;
}

function isRetryableError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  return (
    msg.includes('resource_exhausted') ||
    msg.includes('rate limit') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('timeout') ||
    msg.includes('econnreset')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    const stripped = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    return stripped.trim();
  }
  return trimmed;
}

function parseValidatedJson<T>(raw: string, providerLabel: string): T {
  const cleaned = extractJsonText(raw);
  if (!cleaned) {
    throw new Error(`${providerLabel} returned an empty JSON response`);
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch (err: any) {
    throw new Error(`${providerLabel} returned invalid JSON: ${err?.message || 'parse error'}`);
  }
}

export class GeminiAiProvider implements BanjarAiProvider {
  private readonly ai: GoogleGenAI;
  readonly status: AiProviderStatus;

  constructor(apiKey: string, model: string) {
    this.ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    this.status = {
      provider: 'gemini',
      model,
      configured: true,
      isLocal: false,
    };
  }

  async generateJson<T>(req: StructuredJsonRequest): Promise<StructuredJsonResponse<T>> {
    const maxRetries = req.maxRetries ?? 2;
    let lastError: any;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const responseFormat: Record<string, any> = {
          type: 'text',
          mime_type: 'application/json',
        };
        if (req.schema) {
          responseFormat.schema = req.schema;
        }

        const interaction = await this.ai.interactions.create({
          model: this.status.model,
          system_instruction: req.systemInstruction,
          input: req.prompt,
          response_format: responseFormat as any,
          generation_config: {
            thinking_level: req.thinkingLevel || 'medium',
          },
          store: false,
        });

        const rawText = interaction.output_text || '';
        const data = parseValidatedJson<T>(rawText, `Gemini (${this.status.model})`);
        const estimatedTokens = Math.max(
          100,
          Math.ceil((req.systemInstruction.length + req.prompt.length + rawText.length) / 4)
        );

        return {
          data,
          provider: 'gemini',
          model: this.status.model,
          estimatedTokens,
        };
      } catch (err: any) {
        lastError = err;
        const msg = String(err?.message || '');
        if (attempt < maxRetries && isRetryableError(err) && !msg.includes('API_KEY_INVALID')) {
          const delayMs = 800 * Math.pow(2, attempt);
          await sleep(delayMs);
          continue;
        }
        break;
      }
    }

    throw new Error(
      `Gemini request failed (${this.status.model}): ${lastError?.message || 'Unknown error'}`
    );
  }
}

/**
 * Optional self-hosted open-source model adapter (Ollama / llama.cpp / vLLM OpenAI-compatible API).
 * Only instantiated when LOCAL_AI_BASE_URL and LOCAL_AI_MODEL are explicitly configured.
 */
export class LocalOpenAiCompatibleProvider implements BanjarAiProvider {
  private readonly endpointUrl: string;
  readonly status: AiProviderStatus;

  constructor(baseUrl: string, model: string) {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('LOCAL_AI_BASE_URL must use http:// or https://');
    }
    if (parsed.hostname === '169.254.169.254') {
      throw new Error('LOCAL_AI_BASE_URL cannot target cloud metadata endpoint');
    }
    this.endpointUrl = `${parsed.toString().replace(/\/$/, '')}/v1/chat/completions`;
    this.status = {
      provider: 'local',
      model,
      configured: true,
      isLocal: true,
    };
  }

  async generateJson<T>(req: StructuredJsonRequest): Promise<StructuredJsonResponse<T>> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const localKey = process.env.LOCAL_AI_API_KEY?.trim();
      if (localKey) {
        headers.Authorization = `Bearer ${localKey}`;
      }

      const res = await fetch(this.endpointUrl, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: this.status.model,
          messages: [
            { role: 'system', content: `${req.systemInstruction}\nRespond with valid JSON only.` },
            { role: 'user', content: req.prompt },
          ],
          response_format: { type: 'json_object' },
          stream: false,
        }),
      });

      if (!res.ok) {
        throw new Error(`Local AI HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const rawText = json.choices?.[0]?.message?.content || '';
      const data = parseValidatedJson<T>(rawText, `Local AI (${this.status.model})`);
      const estimatedTokens = Math.max(
        100,
        Math.ceil((req.systemInstruction.length + req.prompt.length + rawText.length) / 4)
      );

      return {
        data,
        provider: 'local',
        model: this.status.model,
        estimatedTokens,
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class UnconfiguredAiProvider implements BanjarAiProvider {
  readonly status: AiProviderStatus = {
    provider: 'none',
    model: 'none',
    configured: false,
    isLocal: false,
  };

  async generateJson<T>(_req: StructuredJsonRequest): Promise<StructuredJsonResponse<T>> {
    throw new Error('No AI provider is configured on this server (set GEMINI_API_KEY or LOCAL_AI_BASE_URL + LOCAL_AI_MODEL)');
  }
}

/**
 * Resolves the active BANJAR AI provider strictly from server environment configuration.
 * Never claims a local model is running unless explicitly configured.
 */
export function createConfiguredAiProvider(): BanjarAiProvider {
  const mode = (process.env.BANJAR_AI_PROVIDER || 'auto').trim().toLowerCase();
  const localUrl = process.env.LOCAL_AI_BASE_URL?.trim();
  const localModel = process.env.LOCAL_AI_MODEL?.trim();
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const hasValidGeminiKey = Boolean(geminiKey && geminiKey !== 'MY_GEMINI_API_KEY');
  const geminiModel = (process.env.BANJAR_GEMINI_MODEL || 'gemini-helium').trim();

  if (mode === 'local' || (mode === 'auto' && localUrl && localModel && !hasValidGeminiKey)) {
    if (localUrl && localModel) {
      try {
        return new LocalOpenAiCompatibleProvider(localUrl, localModel);
      } catch (err) {
        console.warn('[BANJAR AI] Invalid LOCAL_AI_BASE_URL configuration:', err);
      }
    }
    if (mode === 'local') {
      return new UnconfiguredAiProvider();
    }
  }

  if (mode === 'gemini' || mode === 'auto') {
    if (hasValidGeminiKey && geminiKey) {
      return new GeminiAiProvider(geminiKey, geminiModel);
    }
  }

  return new UnconfiguredAiProvider();
}
