import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleLlmAdapter } from './openai-compatible-llm-adapter';

describe('OpenAiCompatibleLlmAdapter', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('translates the provider-neutral request into an OpenAI-compatible payload', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Revised entry.' } }],
        }),
        { status: 200 },
      ),
    );

    const adapter = new OpenAiCompatibleLlmAdapter({
      baseUrl: 'http://llm.test/v1/',
      model: 'test-chat-model',
      reasoningEffort: 'medium',
      maxTokens: 16384,
      timeoutMs: 30000,
    });

    await expect(
      adapter.complete({
        systemPrompt: 'Revise this entry.',
        userPrompt: 'I walked beside the water.',
      }),
    ).resolves.toBe('Revised entry.');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://llm.test/v1/chat/completions',
      expect.objectContaining({ method: 'POST' }),
    );
    const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(request.body))).toEqual({
      model: 'test-chat-model',
      messages: [
        { role: 'system', content: 'Revise this entry.' },
        { role: 'user', content: 'I walked beside the water.' },
      ],
      reasoning_effort: 'medium',
      max_tokens: 16384,
    });
  });
  it('sends a bearer token when an API key is configured', async () => {
    fetchMock.mockResolvedValue(Response.json({ choices: [{ message: { content: 'Revised.' } }] }));
    const adapter = new OpenAiCompatibleLlmAdapter({
      baseUrl: 'http://gemini.test/v1beta/openai/',
      apiKey: 'test-key',
      model: 'gemini-test',
      reasoningEffort: 'high',
      maxTokens: 16384,
      timeoutMs: 30000,
    });

    await adapter.complete({ systemPrompt: 'Revise.', userPrompt: 'Draft.' });

    const [url, request] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://gemini.test/v1beta/openai/chat/completions');
    expect(request.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer test-key',
    });
  });

  it('requests native JSON output when the request requires it', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"activityIds":[]}' } }],
        }),
        { status: 200 },
      ),
    );

    const adapter = new OpenAiCompatibleLlmAdapter({
      baseUrl: 'http://llm.test/v1',
      model: 'test-chat-model',
      reasoningEffort: 'medium',
      maxTokens: 16384,
      timeoutMs: 30000,
    });

    await adapter.complete({
      systemPrompt: 'Classify this entry.',
      userPrompt: 'A quiet day.',
      responseFormat: 'json_object',
    });

    const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(request.body))).toMatchObject({
      response_format: { type: 'json_object' },
    });
  });

  it('rejects an unsuccessful response', async () => {
    fetchMock.mockResolvedValue(new Response('gateway error', { status: 503 }));

    const adapter = new OpenAiCompatibleLlmAdapter({
      baseUrl: 'http://llm.test/v1',
      model: 'test-chat-model',
      reasoningEffort: 'medium',
      maxTokens: 16384,
      timeoutMs: 30000,
    });

    await expect(
      adapter.complete({
        systemPrompt: 'Revise this entry.',
        userPrompt: 'Draft.',
      }),
    ).rejects.toThrow('LLM request failed with status 503.');
  });
});
