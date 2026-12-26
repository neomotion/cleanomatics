import { ApiError, request } from './client.js'

// Longer than the task calls because the assistant may make several model calls.
const TIMEOUT = 90_000

function parseEvent(block) {
  let event = 'message'
  const data = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    if (line.startsWith('data:')) data.push(line.slice(5).trim())
  }
  return { event, data: data.length ? JSON.parse(data.join('\n')) : null }
}

// EventSource only supports GET, so the event stream of this POST is read by hand.
async function readEvents(response, onStatus) {
  if (!response.headers.get('Content-Type')?.includes('text/event-stream')) return response.json()

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += value
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop() // The last piece may be an event that is still arriving.
    for (const { event, data } of blocks.map(parseEvent)) {
      if (event === 'status') onStatus(data.label)
      if (event === 'final') return data
      if (event === 'error') throw new ApiError(data.error)
    }
  }
  throw new ApiError({ code: 'INCOMPLETE', message: 'The connection closed before the answer arrived.' })
}

const chat = (body, { conversationId, idempotencyKey, onStatus }) =>
  request('/api/assistant/chat', {
    method: 'POST',
    body: { ...body, conversationId },
    idempotencyKey,
    timeout: TIMEOUT,
    headers: { Accept: 'text/event-stream' },
    read: (response) => readEvents(response, onStatus),
  })

export const sendMessage = (message, options) => chat({ message }, options)

export const confirmAction = (pendingActionId, options) =>
  chat({ message: '', confirm: true, pendingActionId }, options)

export const cancelAction = (pendingActionId, options) =>
  chat({ message: '', confirm: false, pendingActionId }, options)
