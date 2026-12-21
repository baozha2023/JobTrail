import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type MessageContent,
} from '@langchain/core/messages'
import { tool } from '@langchain/core/tools'
import { ChatOpenAI } from '@langchain/openai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { functionCall, responseEvents } from '../scripts/responses-test-fixture.mjs'
import {
  createAgentModel,
  reportedResponsesUsage,
  requireCompletedResponse,
} from '../src/main/agent/model'
import { DEFAULT_CONFIG } from '../src/main/config'
import { normalizeDiagnosticError } from '../src/shared/diagnostics'

const ai = { ...DEFAULT_CONFIG.ai, modelId: 'mock', baseUrl: 'http://127.0.0.1:12345/v1' }

afterEach(() => vi.restoreAllMocks())

it.each([
  [401, 'invalid_api_key', 'AI_AUTH_FAILED'],
  [404, 'model_not_found', 'AI_MODEL_NOT_FOUND'],
  [404, 'missing_route', 'AI_ENDPOINT_UNSUPPORTED'],
  [400, 'context_length_exceeded', 'AI_CONTEXT_LIMIT'],
] as const)('maps HTTP %i (%s) without logging endpoint text', async (status, code, expected) => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ error: { code, message: 'private-response-text' } }, { status }),
  )
  const model = createAgentModel(ai)
  for (const request of [
    () => model.invoke('hello'),
    () => model.countInputTokens([new HumanMessage('hello')]),
  ]) {
    const result = request()
    await expect(result).rejects.toMatchObject({ code: expected })
    const diagnostic = await result.catch(normalizeDiagnosticError)
    expect(diagnostic).toMatchObject({ cause: { httpStatus: status } })
    expect(JSON.stringify(diagnostic)).not.toContain('private-response-text')
  }
})

it('requests stateless Responses with the configured output budget', () => {
  const model = createAgentModel({ ...ai, modelId: 'gpt-6.1-terra' }, 512)
  const params = model.invocationParams()
  expect(params).toMatchObject({
    max_output_tokens: 512,
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
  })
  expect(params).not.toHaveProperty('max_tokens')
})

describe('local agent token estimates', () => {
  it('counts text and multimodal text without fetching a tokenizer', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    const model = createAgentModel(ai)
    expect(await model.getNumTokens('Hello world')).toBe(2)
    expect(await model.getNumTokens('第一轮：我偏好远程岗位')).toBe(27)
    expect(await model.getNumTokens('')).toBe(0)
    const content: MessageContent = [
      { type: 'text', text: 'Hello ' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
      { type: 'text', text: 'world' },
    ]
    expect(await model.getNumTokens(content)).toBe(2)
    expect(await model.getNumTokens('<|endoftext|>')).toBe(7)
    const messages = [new SystemMessage('Hello'), new HumanMessage('world')]
    expect(await model.getNumTokensFromMessages(messages)).toEqual({
      totalCount: 13,
      countPerMessage: [5, 5],
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps the local counter and accumulated options when deriving a model', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    const original = createAgentModel(ai, 512)
    const configured = original
      .withConfig({ truncation: 'disabled' })
      .withConfig({ parallel_tool_calls: false })
    expect(configured).toBeInstanceOf(ChatOpenAI)
    const model = configured as ChatOpenAI
    expect(await model.getNumTokens('Hello world')).toBe(2)
    expect(model.invocationParams()).toMatchObject({
      truncation: 'disabled',
      parallel_tool_calls: false,
      max_output_tokens: 512,
    })
    expect(original.invocationParams().parallel_tool_calls).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uses bundled model-specific tokenizers in outer and derived models without network requests', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    const text = '第一轮：我偏好远程岗位'
    const fallback = await createAgentModel(ai).getNumTokens(text)
    for (const modelId of ['gpt-4', 'gpt-4o', 'gpt-5']) {
      const model = createAgentModel({ ...ai, modelId })
      const tokens = await model.getNumTokens(text)
      expect(tokens).toBeGreaterThan(0)
      expect(tokens).toBeLessThan(fallback)
      const configured = model.withConfig({ truncation: 'disabled' })
      expect(await configured.getNumTokens(text)).toBe(tokens)
      const response = Reflect.get(model, 'responses') as ChatOpenAI
      expect(await response.getNumTokens(text)).toBe(tokens)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('treats a Responses terminal event without usage as unknown', async () => {
    const requests: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      requests.push(url)
      if (url !== `${ai.baseUrl}/responses`)
        throw new DOMException('Unexpected network request', 'AbortError')
      return new Response(responseEvents('local', { text: 'Hello world' }), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    const model = createAgentModel(ai)
    const response = await model.invoke('Hello')
    expect(response.text).toBe('Hello world')
    expect(reportedResponsesUsage(response)).toBeUndefined()
    expect(requests).toEqual([`${ai.baseUrl}/responses`])
  })
})

it('counts the same Responses input and bound tools it sends to the model', async () => {
  const requests: Record<string, unknown>[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    requests.push(JSON.parse(String(init?.body)))
    if (url === `${ai.baseUrl}/responses/input_tokens`)
      return Response.json({ object: 'response.input_tokens', input_tokens: 90 })
    expect(url).toBe(`${ai.baseUrl}/responses`)
    return new Response(responseEvents('reply', { text: 'Done' }), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  const lookup = tool(() => '', {
    name: 'lookup',
    description: 'Find a fixture',
    schema: z.object({ key: z.string().optional() }),
  })
  const model = createAgentModel(ai).bindTools([lookup], { strict: false })
  const messages = [
    new SystemMessage('Read the fixture'),
    new HumanMessage({
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
    }),
    new AIMessage({
      content: '',
      response_metadata: {
        output: [
          { type: 'reasoning', id: 'rs_fixture', summary: [], encrypted_content: 'opaque' },
          functionCall('call_fixture', 'lookup', {}),
        ],
      },
    }),
    new ToolMessage({ content: 'Result', tool_call_id: 'call_fixture' }),
  ]
  expect(await model.countInputTokens(messages)).toBe(90)
  requireCompletedResponse(await model.invoke(messages))
  expect(requests[0].input).toEqual(requests[1].input)
  expect(requests[0].tools).toEqual(requests[1].tools)
  expect(requests[1].input).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'reasoning', encrypted_content: 'opaque' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_fixture' }),
    ]),
  )
})
