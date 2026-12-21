export interface FixtureInputItem {
  type: string
  role?: string
  content?: unknown
  call_id?: string
  output?: unknown
  encrypted_content?: string
}

export interface FixtureRequest {
  input: FixtureInputItem[]
  max_output_tokens?: number
  store?: boolean
  stream?: boolean
  tools?: { name: string }[]
}

type Usage = Record<string, unknown>

export function functionCall(
  callId: string,
  name: string,
  args: unknown,
): {
  type: string
  id: string
  call_id: string
  name: string
  arguments: string
  status: string
}
export function responseUsage(
  input: number,
  output: number,
  cached?: number,
  reasoning?: number,
): Usage
export function responseStream(
  id: string,
  model?: string,
): {
  start(): string
  item(item: Record<string, unknown>): string
  text(delta: string): string
  finish(usage?: Usage | null, status?: 'completed' | 'incomplete'): string
}
export function responseEvents(
  id: string,
  options?: {
    text?: string
    items?: Record<string, unknown>[]
    usage?: Usage | null
    status?: 'completed' | 'incomplete'
  },
): string
export function inputText(item?: FixtureInputItem): string
