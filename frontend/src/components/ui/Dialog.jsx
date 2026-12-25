import { useId, useLayoutEffect, useRef } from 'react'
import Icon from './Icon.jsx'

// Native <dialog>: the browser provides the focus trap, Escape and the inert background.
export default function Dialog({ title, onClose, busy = false, children }) {
  const ref = useRef(null)
  const titleId = useId()

  useLayoutEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    // showModal focuses the Close button first; a form should start in its first field.
    dialog.querySelector('input')?.focus()
    // Closing before React removes the element lets the browser return focus to the opener.
    return () => dialog.close()
  }, [])

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      onCancel={(event) => busy && event.preventDefault()}
      // StrictMode closes and reopens the dialog in development; ignore that close event.
      onClose={() => !ref.current?.open && onClose()}
    >
      <header className="dialog-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose} disabled={busy}>
          <Icon name="close" />
        </button>
      </header>
      {children}
    </dialog>
  )
}
