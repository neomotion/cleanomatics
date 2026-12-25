import { useEffect, useRef } from 'react'
import Icon from '../ui/Icon.jsx'
import AssistantTurn from './AssistantTurn.jsx'
import Composer from './Composer.jsx'

const SUGGESTIONS = [
  'When should a task be high priority?',
  'Which tasks are overdue?',
  'Create a high priority task to restock cleaning supplies',
]

// Only this text is announced, so a screen reader hears the answer and not every score and argument.
function announcement(turn) {
  if (!turn) return ''
  if (turn.state === 'working') return turn.label
  return turn.state === 'done' ? turn.response.answer : ''
}

export default function AssistantPanel({ assistant, open, onClose }) {
  const { turns, busy, ask, retry, resolve } = assistant
  const logRef = useRef(null)
  const closeRef = useRef(null)

  useEffect(() => {
    // Bring the newest question to the top, so a long answer is read from its first line.
    const latest = logRef.current.querySelector('.turn:last-child')
    if (latest) logRef.current.scrollTop = latest.offsetTop - 16
  }, [turns])

  useEffect(() => {
    if (open) closeRef.current.focus()
  }, [open])

  // Buttons in the log disappear or become disabled once used, so keep focus on the log.
  const keepFocus = (action) => (...args) => {
    action(...args)
    logRef.current.focus()
  }

  return (
    <aside
      className={open ? 'assistant assistant-open' : 'assistant'}
      aria-label="Assistant"
      onKeyDown={(event) => event.key === 'Escape' && onClose()}
    >
      <header className="assistant-header">
        <h2>Assistant</h2>
        <button
          ref={closeRef}
          type="button"
          className="icon-button assistant-close"
          aria-label="Close assistant"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </header>

      <div ref={logRef} className="assistant-log" tabIndex={0} role="region" aria-label="Conversation">
        {turns.length === 0 ? (
          <div className="assistant-intro">
            <h3>Ask about policies or manage tasks</h3>
            <p>Answers show where they came from. Nothing is deleted until you confirm it.</p>
            {SUGGESTIONS.map((text) => (
              <button key={text} type="button" className="suggestion" onClick={() => keepFocus(ask)(text)}>
                {text}
              </button>
            ))}
          </div>
        ) : (
          <ol>
            {turns.map((turn) => (
              <AssistantTurn
                key={turn.id}
                turn={turn}
                busy={busy}
                onRetry={keepFocus(retry)}
                onResolve={keepFocus(resolve)}
              />
            ))}
          </ol>
        )}
      </div>

      <p className="sr-only" aria-live="polite">
        {announcement(turns.at(-1))}
      </p>
      <Composer busy={busy} onSend={ask} />
    </aside>
  )
}
