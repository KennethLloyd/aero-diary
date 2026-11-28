import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleChatClient } from './openai-compatible-chat-client';

describe('OpenAiCompatibleChatClient', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });

  const client = new OpenAiCompatibleChatClient({
    baseUrl: 'http://chatmock.test/v1',
    model: 'local-chat-model',
    reasoningEffort: 'low',
    maxTokens: 2048,
    timeoutMs: 10_000,
  });
  const request = { messages: [{ role: 'user' as const, content: 'Reply briefly.' }] };

  function mockStream(chunks: string[]) {
    const events =
      chunks
        .map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
        .join('') + 'data: [DONE]\n\n';
    fetchMock.mockResolvedValue(new Response(events, { status: 200 }));
  }

  const outputCases = [
    ['<think>reasoning</think>Answer', 'Answer'],
    ['First<think>hidden</think>Second<think>also hidden</think>Third', 'FirstSecondThird'],
    [
      'I think this is thoughtful. The <thinker> sculpture is nice.',
      'I think this is thoughtful. The <thinker> sculpture is nice.',
    ],
    ['<THINK>hidden</THINK>Answer', 'Answer'],
    ['Answer<think>unfinished reasoning', 'Answer'],
    ['<think>reasoning only</think>', ''],
    ['A literal < and 2 < 3; trailing <', 'A literal < and 2 < 3; trailing <'],
    ['<think>outer<think>inner</think>still hidden</think>Answer', 'Answer'],
    ['</think>Answer<thi', 'Answer'],
  ];

  it.each(outputCases)('filters completed provider content: %s', async (content, expected) => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content } }],
        }),
        { status: 200 },
      ),
    );

    expect(await client.generate(request)).toEqual({ content: expected, toolCalls: [] });
  });

  it('serializes multimodal user content through the existing chat endpoint', async () => {
    fetchMock.mockResolvedValue(
      Response.json({ choices: [{ message: { content: 'A dinosaur skeleton.' } }] }),
    );
    const content = [
      { type: 'text' as const, text: 'Inspect this private journal photo.' },
      { type: 'image_url' as const, image_url: { url: 'data:image/jpeg;base64,bm9ybWFsaXplZA==' } },
    ];

    await client.generate({ messages: [{ role: 'user', content }] });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://chatmock.test/v1/chat/completions');
    expect(JSON.parse(String(init.body)).messages).toEqual([{ role: 'user', content }]);
  });

  it('holds split reasoning tags before emitting any user-facing text', async () => {
    mockStream(['<thi', 'nk>reason', 'ing</th', 'ink>Hello']);
    const onText = vi.fn();

    expect(await client.generate(request, { onText })).toEqual({ content: 'Hello', toolCalls: [] });
    expect(onText.mock.calls).toEqual([['Hello']]);
  });

  it.each(outputCases)(
    'filters streamed provider content at every character boundary: %s',
    async (content, expected) => {
      mockStream([...content]);
      const onText = vi.fn();

      expect(await client.generate(request, { onText })).toEqual({
        content: expected,
        toolCalls: [],
      });
      expect(onText.mock.calls.map(([text]) => text).join('')).toBe(expected);
    },
  );

  it('filters multiple reasoning blocks at every possible two-chunk split', async () => {
    const content = '<think>hidden</think>First<think>also hidden</think>Second';

    for (let split = 1; split < content.length; split++) {
      mockStream([content.slice(0, split), content.slice(split)]);
      const onText = vi.fn();

      expect((await client.generate(request, { onText })).content).toBe('FirstSecond');
      expect(onText.mock.calls.map(([text]) => text).join('')).toBe('FirstSecond');
    }
  });

  it('assembles streamed text and tool arguments across partial SSE chunks', async () => {
    const events = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '<think>Choosing a tool</think>' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'retrieve_journal', arguments: '{"query":"where did I go' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ' hiking?","limit":4}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const bytes = new TextEncoder().encode(events.join(''));
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.slice(0, 23));
            controller.enqueue(bytes.slice(23, 117));
            controller.enqueue(bytes.slice(117));
            controller.close();
          },
        }),
        { status: 200 },
      ),
    );

    const client = new OpenAiCompatibleChatClient({
      baseUrl: 'http://chatmock.test/v1/',
      model: 'local-chat-model',
      reasoningEffort: 'medium',
      maxTokens: 4096,
      timeoutMs: 30_000,
    });
    const onText = vi.fn();
    const result = await client.generate(
      {
        messages: [{ role: 'user', content: 'Where was I hiking?' }],
        tools: [
          {
            name: 'retrieve_journal',
            description: 'Find memories.',
            parameters: { type: 'object' },
          },
        ],
      },
      { onText },
    );

    expect(result.toolCalls).toEqual([
      {
        id: 'call_1',
        name: 'retrieve_journal',
        arguments: '{"query":"where did I go hiking?","limit":4}',
      },
    ]);
    expect(onText).not.toHaveBeenCalled();
    const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(request.body))).toMatchObject({
      stream: true,
      model: 'local-chat-model',
      tool_choice: 'auto',
    });
  });

  it('sends a bearer token only when an API key is configured', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ choices: [{ message: { content: 'Hi.' } }] }),
    );
    const keyedClient = new OpenAiCompatibleChatClient({
      baseUrl: 'http://gemini.test/v1beta/openai/',
      apiKey: 'test-key',
      model: 'gemini-test',
      reasoningEffort: 'high',
      maxTokens: 2048,
      timeoutMs: 10_000,
    });

    await keyedClient.generate(request);
    await client.generate(request);

    const [[keyedUrl, keyedInit], [, keylessInit]] = fetchMock.mock.calls as [
      string,
      RequestInit,
    ][];
    expect(keyedUrl).toBe('http://gemini.test/v1beta/openai/chat/completions');
    expect(keyedInit.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer test-key',
    });
    expect(keylessInit.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('keeps parallel tool calls apart when the provider streams them without an index', async () => {
    const chunk = (id: string, query: string) =>
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id, type: 'function', function: { name: 'retrieve_journal', arguments: JSON.stringify({ query }) } }] } }] })}\n\n`;
    fetchMock.mockResolvedValue(
      new Response(chunk('call_1', 'beach') + chunk('call_2', 'sky') + 'data: [DONE]\n\n', {
        status: 200,
      }),
    );

    const result = await client.generate(request, { onText: vi.fn() });

    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'retrieve_journal', arguments: '{"query":"beach"}' },
      { id: 'call_2', name: 'retrieve_journal', arguments: '{"query":"sky"}' },
    ]);
  });

  it('returns streamed tool-call signatures unchanged on the follow-up request', async () => {
    const extraContent = { google: { thought_signature: 'opaque-signature' } };
    const events = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', extra_content: extraContent, function: { name: 'retrieve_journal', arguments: '{"query":"hiking"}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    fetchMock.mockResolvedValueOnce(new Response(events.join(''), { status: 200 }));

    const first = await client.generate(request, { onText: vi.fn() });

    expect(first.toolCalls).toEqual([
      { id: 'call_1', name: 'retrieve_journal', arguments: '{"query":"hiking"}', extraContent },
    ]);

    fetchMock.mockResolvedValueOnce(
      Response.json({ choices: [{ message: { content: 'You hiked.' } }] }),
    );

    await client.generate({
      messages: [
        ...request.messages,
        { role: 'assistant', content: null, tool_calls: first.toolCalls },
        { role: 'tool', tool_call_id: 'call_1', content: '{"matches":[]}' },
      ],
    });

    const [, followUp] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(followUp.body)).messages[1].tool_calls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'retrieve_journal', arguments: '{"query":"hiking"}' },
        extra_content: extraContent,
      },
    ]);
  });

  it('keeps tool-call signatures from completed responses', async () => {
    const extraContent = { google: { thought_signature: 'opaque-signature' } };
    fetchMock.mockResolvedValue(
      Response.json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  extra_content: extraContent,
                  function: { name: 'retrieve_journal', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
    );

    const result = await client.generate(request);

    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'retrieve_journal', arguments: '{}', extraContent },
    ]);
  });

  it('rejects streamed text when the provider closes before its completion marker', async () => {
    const event = `data: ${JSON.stringify({ choices: [{ delta: { content: 'A partial answer.' } }] })}\n\n`;
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(event));
            controller.close();
          },
        }),
        { status: 200 },
      ),
    );
    const client = new OpenAiCompatibleChatClient({
      baseUrl: 'http://chatmock.test/v1',
      model: 'local-chat-model',
      reasoningEffort: 'low',
      maxTokens: 2048,
      timeoutMs: 10_000,
    });
    const onText = vi.fn();

    await expect(
      client.generate(
        {
          messages: [{ role: 'user', content: 'Reply briefly.' }],
        },
        { onText },
      ),
    ).rejects.toThrow('LLM stream ended before completion.');

    expect(onText).toHaveBeenCalledWith('A partial answer.');
  });

  it('returns a completed JSON response through the same chat endpoint', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'A concise summary.' } }],
        }),
        { status: 200 },
      ),
    );
    const client = new OpenAiCompatibleChatClient({
      baseUrl: 'http://chatmock.test/v1',
      model: 'local-chat-model',
      reasoningEffort: 'low',
      maxTokens: 2048,
      timeoutMs: 10_000,
    });

    await expect(
      client.generate({
        messages: [
          { role: 'system', content: 'Summarize.' },
          { role: 'user', content: 'Conversation.' },
        ],
        responseFormat: 'json_object',
      }),
    ).resolves.toEqual({ content: 'A concise summary.', toolCalls: [] });

    const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(request.body))).toMatchObject({
      stream: false,
      response_format: { type: 'json_object' },
    });
  });
});
