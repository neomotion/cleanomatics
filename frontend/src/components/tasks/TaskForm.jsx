import { useId, useRef, useState } from 'react'
import { PRIORITY_LABELS, STATUS_LABELS, validateTask } from '../../utils/tasks.js'
import Dialog from '../ui/Dialog.jsx'
import ErrorBanner from '../ui/ErrorBanner.jsx'

const NEW_TASK = { title: '', description: '', status: 'pending', priority: 'medium', dueDate: '' }
const FIELDS = Object.keys(NEW_TASK)

function Field({ as: Control = 'input', name, label, error, children, ...props }) {
  const id = useId()
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <Control
        id={id}
        name={name}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        {...props}
      >
        {children}
      </Control>
      {error && (
        <p id={`${id}-error`} className="field-error">
          {error}
        </p>
      )}
    </div>
  )
}

const optionsFrom = (labels) =>
  Object.entries(labels).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ))

// Creates when `task` is missing, edits otherwise. onSave(fields, idempotencyKey) does the request.
export default function TaskForm({ task, onSave, onClose }) {
  const initial = task ?? NEW_TASK
  const [errors, setErrors] = useState({})
  const [formError, setFormError] = useState(null)
  const [saving, setSaving] = useState(false)
  const submission = useRef({ content: null, key: null })

  function showErrors(form, fieldErrors) {
    setErrors(fieldErrors)
    form.elements[FIELDS.find((name) => fieldErrors[name])]?.focus()
  }

  // Pressing save again after a failure reuses the key, so the server cannot create the task twice.
  function keyFor(fields) {
    const content = JSON.stringify(fields)
    if (submission.current.content !== content) {
      submission.current = { content, key: crypto.randomUUID() }
    }
    return submission.current.key
  }

  async function handleSubmit(event) {
    event.preventDefault()
    if (saving) return
    const form = event.currentTarget
    const values = Object.fromEntries(new FormData(form))
    const fields = {
      ...values,
      title: values.title.trim(),
      description: values.description.trim(),
      dueDate: values.dueDate || null,
    }

    const fieldErrors = validateTask(fields)
    // A half-typed date reads as empty, which would silently save "no due date".
    if (form.elements.dueDate.validity.badInput) fieldErrors.dueDate = 'Enter a complete, valid date.'
    setFormError(null)
    showErrors(form, fieldErrors)
    if (Object.keys(fieldErrors).length > 0) return

    setSaving(true)
    try {
      await onSave(fields, keyFor(fields))
    } catch (error) {
      setSaving(false)
      const serverErrors = Object.fromEntries(
        error.details.filter(({ field }) => FIELDS.includes(field)).map(({ field, message }) => [field, message]),
      )
      showErrors(form, serverErrors)
      if (Object.keys(serverErrors).length === 0) setFormError(error.message)
    }
  }

  return (
    <Dialog title={task ? `Edit task #${task.id}` : 'New task'} onClose={onClose} busy={saving}>
      <form
        noValidate
        onSubmit={handleSubmit}
        onChange={({ target }) => setErrors((current) => ({ ...current, [target.name]: undefined }))}
      >
        <div className="dialog-body">
          {formError && <ErrorBanner message={formError} />}
          <Field name="title" label="Title" defaultValue={initial.title} error={errors.title} required />
          <Field
            as="textarea"
            name="description"
            label="Description"
            rows={4}
            defaultValue={initial.description}
            error={errors.description}
            required
          />
          <div className="form-row">
            <Field as="select" name="status" label="Status" defaultValue={initial.status} error={errors.status}>
              {optionsFrom(STATUS_LABELS)}
            </Field>
            <Field as="select" name="priority" label="Priority" defaultValue={initial.priority} error={errors.priority}>
              {optionsFrom(PRIORITY_LABELS)}
            </Field>
            <Field
              type="date"
              name="dueDate"
              label="Due date (optional)"
              max="9999-12-31"
              defaultValue={initial.dueDate ?? ''}
              error={errors.dueDate}
            />
          </div>
        </div>
        <footer className="dialog-footer">
          <button type="button" className="button" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="button button-primary" disabled={saving}>
            {saving ? 'Saving...' : task ? 'Save changes' : 'Create task'}
          </button>
        </footer>
      </form>
    </Dialog>
  )
}
