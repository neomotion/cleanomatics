import { useRef, useState } from 'react'
import { cancelAction, confirmAction, sendMessage } from '../api/assistant.js'

// A turn is one user submission and its reply. Its id is also the idempotency key,
// so retrying a turn can never create or delete something twice.
export function useAssistant({ onTasksChanged }) {
  const [turns, setTurns] = useState([])
  // The server remembers the chat under this id. A page reload starts a new chat.
  const [conversationId] = useState(() => crypto.randomUUID())
  // A ref, not state: two quick clicks can both run before React re-renders.
  const busyRef = useRef(false)

  function patchTurn(id, changes) {
    setTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, ...changes } : turn)))
  }

  async function run(turn) {
    busyRef.current = true
    patchTurn(turn.id, { state: 'working', label: 'Thinking', error: null })
    try {
      const response = await turn.send({
        conversationId,
        idempotencyKey: turn.id,
        onStatus: (label) => patchTurn(turn.id, { label }),
      })
      patchTurn(turn.id, { state: 'done', response })
      if (response.tasksChanged) onTasksChanged()
    } catch (error) {
      patchTurn(turn.id, { state: 'error', error })
      // The connection may have dropped after the server had already changed a task.
      onTasksChanged()
    } finally {
      busyRef.current = false
    }
  }

  function start(text, send) {
    const turn = { id: crypto.randomUUID(), text, send, state: 'working' }
    setTurns((all) => [...all, turn])
    run(turn)
  }

  function ask(text) {
    const message = text.trim()
    if (!message || busyRef.current) return false
    start(message, (options) => sendMessage(message, options))
    return true
  }

  function retry(turn) {
    if (!busyRef.current) run(turn)
  }

  function resolve(turn, confirmed) {
    if (busyRef.current || turn.resolution) return
    const { pendingActionId, task } = turn.response.needsConfirmation
    const act = confirmed ? confirmAction : cancelAction
    patchTurn(turn.id, { resolution: confirmed ? 'confirmed' : 'cancelled' })
    start(`${confirmed ? 'Confirm' : 'Cancel'} deleting task #${task.id}`, (options) => act(pendingActionId, options))
  }

  return { turns, busy: turns.some((turn) => turn.state === 'working'), ask, retry, resolve }
}
