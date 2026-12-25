import { request } from './client.js'

export function listTasks(filters, signal) {
  const used = Object.entries(filters).filter(([, value]) => value !== '')
  return request(`/api/tasks?${new URLSearchParams(used)}`, { signal })
}

export const getTask = (id) => request(`/api/tasks/${id}`)

export const createTask = (task, idempotencyKey) =>
  request('/api/tasks', { method: 'POST', body: task, idempotencyKey })

export const updateTask = (id, fields) => request(`/api/tasks/${id}`, { method: 'PUT', body: fields })

export const deleteTask = (id) => request(`/api/tasks/${id}`, { method: 'DELETE' })
