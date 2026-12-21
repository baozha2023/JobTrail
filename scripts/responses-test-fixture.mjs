export function functionCall(callId, name, args) {
  return {
    type: 'function_call',
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
  }
}

export function responseUsage(input, output, cached, reasoning) {
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    input_tokens_details: cached === undefined ? undefined : { cached_tokens: cached },
    output_tokens_details: reasoning === undefined ? undefined : { reasoning_tokens: reasoning },
  }
}

export function responseStream(id, model = 'mock') {
  const base = { id, object: 'response', created_at: 1, model, store: false }
  const output = []
  let sequence = 0
  let textItem
  const event = (type, fields) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`
  return {
    start() {
      return event('response.created', {
        response: { ...base, status: 'in_progress', output: [], usage: null },
      })
    },
    item(item) {
      const output_index = output.push(item) - 1
      const message = item.type === 'message'
      const added = message ? { ...item, content: [] } : item
      const deltas = message
        ? item.content
            .map((part, content_index) =>
              part.type === 'output_text'
                ? event('response.output_text.delta', {
                    delta: part.text,
                    item_id: item.id,
                    output_index,
                    content_index,
                  })
                : '',
            )
            .join('')
        : ''
      return (
        event('response.output_item.added', { item: added, output_index }) +
        deltas +
        event('response.output_item.done', { item, output_index })
      )
    },
    text(delta) {
      let wrote = ''
      if (!textItem) {
        textItem = {
          type: 'message',
          id: `msg_${id}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', annotations: [], text: '' }],
        }
        const output_index = output.push(textItem) - 1
        wrote = event('response.output_item.added', {
          item: { ...textItem, content: [] },
          output_index,
        })
      }
      textItem.content[0].text += delta
      return (
        wrote +
        event('response.output_text.delta', {
          output_index: output.indexOf(textItem),
          item_id: textItem.id,
          content_index: 0,
          delta,
        })
      )
    },
    finish(usage = null, status = 'completed') {
      const done = textItem
        ? event('response.output_item.done', {
            item: textItem,
            output_index: output.indexOf(textItem),
          })
        : ''
      return done + event(`response.${status}`, { response: { ...base, status, output, usage } })
    },
  }
}

export function responseEvents(id, { text, items = [], usage = null, status } = {}) {
  const stream = responseStream(id)
  return (
    stream.start() +
    (text ? stream.text(text) : '') +
    items.map((item) => stream.item(item)).join('') +
    stream.finish(usage, status)
  )
}

export function inputText(item) {
  if (typeof item?.content === 'string') return item.content
  return Array.isArray(item?.content) ? item.content.map((part) => part.text ?? '').join('') : ''
}
