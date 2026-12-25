const BASE_URL = (import.meta.env.VITE_API_URL || 'http://localhost:4000').replace(/\/$/, '')

export class ApiError extends Error {
  constructor({ code = 'UNKNOWN', message, details = [] }, status = 0) {
    super(message || 'Something went wrong. Please try again.')
    this.name = 'ApiError'
    this.code = code
    this.details = details
    this.status = status
  }
}

async function errorFrom(response) {
  const body = await response.json().catch(() => null)
  return new ApiError(
    body?.error ?? { message: `The server returned an error (${response.status}).` },
    response.status,
  )
}

// The only fetch in the app. `read` turns a successful response into the return value,
// and runs inside the same timeout and error handling as the request itself.
export async function request(
  path,
  { method = 'GET', body, headers, idempotencyKey, signal, timeout = 10_000, read = (res) => res.json() } = {},
) {
  const timer = AbortSignal.timeout(timeout)
  try {
    const response = await fetch(BASE_URL + path, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
        ...headers,
      },
      body: body && JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timer]) : timer,
    })
    if (!response.ok) throw await errorFrom(response)
    return await read(response)
  } catch (error) {
    if (error instanceof ApiError || signal?.aborted) throw error
    if (timer.aborted) {
      throw new ApiError({ code: 'TIMEOUT', message: 'The server took too long to respond. Please try again.' })
    }
    throw new ApiError({
      code: 'NETWORK_ERROR',
      message: 'Could not reach the server. Check that it is running, then try again.',
    })
  }
}
