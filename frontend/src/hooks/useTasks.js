import { useEffect, useState } from 'react'
import { listTasks } from '../api/tasks.js'
import { useDebounce } from './useDebounce.js'

const PAGE_SIZE = 10
const NO_FILTERS = { q: '', status: '', priority: '' }

export function useTasks() {
  const [filters, setFilters] = useState({ ...NO_FILTERS, sort: 'createdAt', order: 'desc' })
  const [page, setPage] = useState(1)
  const [reloads, setReloads] = useState(0)
  const [result, setResult] = useState({ tasks: null, total: 0 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const { status, priority, sort, order } = filters
  const q = useDebounce(filters.q.trim())

  useEffect(() => {
    // Aborting on cleanup means a slow, older response can never replace a newer one.
    const controller = new AbortController()

    async function load() {
      setLoading(true)
      setError(null)
      try {
        const query = { q, status, priority, sort, order, page, limit: PAGE_SIZE }
        const data = await listTasks(query, controller.signal)
        if (controller.signal.aborted) return
        // The last task on this page was deleted: step back to the last page that exists.
        if (data.tasks.length === 0 && page > 1) {
          setPage(Math.max(1, Math.ceil(data.total / PAGE_SIZE)))
          return
        }
        setResult(data)
      } catch (err) {
        if (controller.signal.aborted) return
        setResult({ tasks: null, total: 0 })
        setError(err)
      }
      setLoading(false)
    }

    load()
    return () => controller.abort()
  }, [q, status, priority, sort, order, page, reloads])

  function updateFilters(changes) {
    setFilters((current) => ({ ...current, ...changes }))
    setPage(1)
  }

  return {
    tasks: result.tasks,
    total: result.total,
    page,
    pageCount: Math.max(1, Math.ceil(result.total / PAGE_SIZE)),
    loading,
    error,
    filters,
    hasFilters: Boolean(filters.q.trim() || status || priority),
    updateFilters,
    clearFilters: () => updateFilters(NO_FILTERS),
    setPage,
    refresh: () => setReloads((count) => count + 1),
  }
}
