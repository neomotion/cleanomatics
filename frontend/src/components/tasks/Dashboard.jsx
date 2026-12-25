import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { createTask, deleteTask, getTask, updateTask } from '../../api/tasks.js'
import ConfirmDialog from '../ui/ConfirmDialog.jsx'
import Icon from '../ui/Icon.jsx'
import Pagination from '../ui/Pagination.jsx'
import FilterBar from './FilterBar.jsx'
import TaskForm from './TaskForm.jsx'
import TaskList from './TaskList.jsx'
import TaskModal from './TaskModal.jsx'

export default function Dashboard({ taskList }) {
  const { tasks, total, page, pageCount, filters, updateFilters, setPage, refresh } = taskList
  const [dialog, setDialog] = useState(null) // { type: 'create' | 'view' | 'edit' | 'delete', task }
  const [notice, setNotice] = useState('')
  const headingRef = useRef(null)

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 5000)
    return () => clearTimeout(timer)
  }, [notice])

  const openDialog = (type, task) => setDialog({ type, task })
  const closeDialog = () => setDialog(null)

  // Opens at once with the row's data, then swaps in the server's current version.
  async function viewTask(task) {
    openDialog('view', task)
    const ifStillOpen = (next) => (current) => (current?.type === 'view' && current.task.id === task.id ? next : current)
    try {
      const latest = await getTask(task.id)
      setDialog(ifStillOpen({ type: 'view', task: latest }))
    } catch (error) {
      if (error.status !== 404) return
      setDialog(ifStillOpen(null))
      setNotice(`Task #${task.id} no longer exists.`)
      refresh()
    }
  }

  async function handleSave(fields, idempotencyKey) {
    if (dialog.type === 'edit') {
      await updateTask(dialog.task.id, fields)
      setNotice(`Task #${dialog.task.id} updated.`)
    } else {
      const created = await createTask(fields, idempotencyKey)
      setNotice(`Task #${created.id} created.`)
      setPage(1)
    }
    closeDialog()
    refresh()
  }

  async function handleDelete() {
    const { id } = dialog.task
    try {
      await deleteTask(id)
      setNotice(`Task #${id} deleted.`)
    } catch (error) {
      if (error.status !== 404) throw error
      setNotice(`Task #${id} was already deleted.`)
    }
    // The Delete button that opened the dialog is about to disappear, so focus moves to the
    // heading. flushSync closes the dialog first, because nothing behind it can take focus.
    flushSync(closeDialog)
    headingRef.current.focus()
    refresh()
  }

  function changePage(next) {
    setPage(next)
    headingRef.current.focus()
  }

  return (
    <main className="dashboard">
      <div className="dashboard-heading">
        <div>
          <h1 ref={headingRef} tabIndex={-1}>
            Tasks
          </h1>
          <p className="muted">{tasks ? `${total} ${total === 1 ? 'task' : 'tasks'}` : '\u00a0'}</p>
        </div>
        <button type="button" className="button button-primary" onClick={() => openDialog('create')}>
          <Icon name="plus" />
          New task
        </button>
      </div>

      <FilterBar filters={filters} onChange={updateFilters} />
      <TaskList
        taskList={taskList}
        onCreate={() => openDialog('create')}
        onAction={(type, task) => (type === 'view' ? viewTask(task) : openDialog(type, task))}
      />
      {tasks && <Pagination page={page} pageCount={pageCount} onChange={changePage} />}

      <p className="notice" role="status">
        {notice}
      </p>

      {dialog?.type === 'view' && (
        <TaskModal task={dialog.task} onEdit={() => openDialog('edit', dialog.task)} onClose={closeDialog} />
      )}
      {(dialog?.type === 'create' || dialog?.type === 'edit') && (
        <TaskForm task={dialog.task} onSave={handleSave} onClose={closeDialog} />
      )}
      {dialog?.type === 'delete' && (
        <ConfirmDialog title="Delete task?" confirmLabel="Delete task" onConfirm={handleDelete} onClose={closeDialog}>
          <p>
            <strong>
              #{dialog.task.id} {dialog.task.title}
            </strong>{' '}
            will be permanently deleted. This cannot be undone.
          </p>
        </ConfirmDialog>
      )}
    </main>
  )
}
