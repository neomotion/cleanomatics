import { formatDueDate, isOverdue } from '../../utils/tasks.js'

export default function DueDate({ task }) {
  if (!task.dueDate) return 'No due date'
  if (!isOverdue(task)) return formatDueDate(task.dueDate)
  return (
    <>
      {formatDueDate(task.dueDate)} <strong className="overdue">Overdue</strong>
    </>
  )
}
