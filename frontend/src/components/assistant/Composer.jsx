import { useRef, useState } from 'react'
import Icon from '../ui/Icon.jsx'

export default function Composer({ busy, onSend }) {
  const [text, setText] = useState('')
  const inputRef = useRef(null)

  function submit(event) {
    event.preventDefault()
    if (onSend(text)) setText('')
    inputRef.current.focus()
  }

  function handleKeyDown(event) {
    // isComposing: Enter is picking a suggestion in a Japanese, Chinese or Korean keyboard.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) submit(event)
  }

  return (
    <form className="composer" onSubmit={submit}>
      <div className="composer-box">
        <textarea
          ref={inputRef}
          rows={2}
          maxLength={2000}
          value={text}
          aria-label="Message the assistant"
          aria-describedby="composer-hint"
          placeholder="Ask a question or describe a task"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        <button type="submit" className="send-button" aria-label="Send message" disabled={busy || !text.trim()}>
          <Icon name="send" />
        </button>
      </div>
      <p id="composer-hint" className="hint">
        You can refer back to earlier messages. Reloading the page starts a new chat.
      </p>
    </form>
  )
}
