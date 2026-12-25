export const STATUS_LABELS = { pending: 'Pending', in_progress: 'In progress', completed: 'Completed' }
export const PRIORITY_LABELS = { low: 'Low', medium: 'Medium', high: 'High' }

const LIMITS = { title: 120, description: 2000 }

export function validateTask(task) {
  const errors = {}
  for (const [field, max] of Object.entries(LIMITS)) {
    const label = field === 'title' ? 'Title' : 'Description'
    const { length } = task[field]
    if (length === 0) errors[field] = `${label} is required.`
    else if (length > max) errors[field] = `${label} must be ${max} characters or fewer (now ${length}).`
  }
  return errors
}

// dueDate is a calendar day, not a moment. new Date('2026-01-05') means midnight UTC,
// which is the day before in the Americas, so the parts are passed separately.
export function formatDueDate(dueDate) {
  const [year, month, day] = dueDate.split('-').map(Number)
  return formatDate(new Date(year, month - 1, day))
}

export function formatDate(value) {
  return new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

export function formatDateTime(value) {
  return new Date(value).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
}

export function isOverdue({ dueDate, status }, now = new Date()) {
  if (!dueDate || status === 'completed') return false
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return dueDate < `${now.getFullYear()}-${month}-${day}`
}
