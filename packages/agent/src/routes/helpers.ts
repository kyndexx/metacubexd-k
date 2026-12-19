import type { H3Event } from 'h3'
import type { KernelState, MihomoSupervisor } from '../types'
import { ConfigPatchValidationError } from '@metacubexd/config-editor'
import {
  createError,
  defineEventHandler,
  readBody,
  setResponseStatus,
} from 'h3'
import { sanitizeConcordMessage } from '../concord'
import { errorMessage } from '../lifecycle'
import { ConfigPatchConflictError, isPlainObject } from '../merge'
import {
  ProfileEditorConflictError,
  ProfileEditorValidationError,
} from '../profile-editor'
import {
  ProfileCandidateConflictError,
  ProfileInvalidOperationError,
  ProfileNotFoundError,
  SubscriptionFetchError,
} from '../profiles'
import { TunPreconditionError } from '../tun'

export const CONTROL_PREFIX = '/api/control'

export function badRequest(message: string): Error {
  return createError({
    statusCode: 400,
    statusMessage: message,
    data: { error: message },
  })
}

export async function readObjectBody(
  event: H3Event,
): Promise<Record<string, unknown>> {
  let body: unknown
  try {
    body = await readBody(event)
  } catch {
    throw badRequest('invalid request body')
  }
  if (!isPlainObject(body)) {
    throw badRequest('request body must be a JSON object')
  }
  return body
}

export function requireStringField(
  body: Record<string, unknown>,
  field: string,
  options: { allowEmpty?: boolean } = {},
): string {
  const value = body[field]
  if (typeof value !== 'string') {
    throw badRequest(`${field} must be a string`)
  }
  if (!options.allowEmpty && value.length === 0) {
    throw badRequest(`${field} is required`)
  }
  return value
}

export function optionalStringField(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = body[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw badRequest(`${field} must be a string`)
  }
  return value
}

export function optionalBooleanField(
  body: Record<string, unknown>,
  field: string,
): boolean | undefined {
  const value = body[field]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw badRequest(`${field} must be a boolean`)
  }
  return value
}

export function optionalNumberField(
  body: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = body[field]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw badRequest(`${field} must be a finite number`)
  }
  return value
}

export function kernelStartFailure(message?: string): Error {
  return createError({
    statusCode: 500,
    statusMessage: 'kernel failed to start',
    data: {
      error: sanitizeConcordMessage(
        message?.trim() || 'kernel did not become ready',
      ),
    },
  })
}

export function rollbackFailure(
  original: unknown,
  rollback: unknown,
): Error {
  return createError({
    statusCode: 500,
    statusMessage: 'rollback failed',
    data: {
      error: `activation failed: ${sanitizeConcordMessage(errorMessage(original))}; rollback failed: ${sanitizeConcordMessage(errorMessage(rollback))}`,
    },
  })
}

export function profileChangedError(): Error {
  return createError({
    statusCode: 409,
    statusMessage: 'profile changed during validation',
    data: { error: 'profile changed during validation' },
  })
}

/**
 * Restart the kernel after activating a validated config. If the process does
 * not reach running (precheck can pass while the real runtime still fails),
 * run `rollback` to restore the previous active config and restart it, then
 * report the failure instead of leaving the rejected config active. A rollback
 * failure is surfaced, never swallowed.
 */
export async function restartActivatedConfig(
  supervisor: Pick<MihomoSupervisor, 'restart'>,
  rollback: () => Promise<void>,
): Promise<KernelState> {
  let kernel: KernelState | undefined
  let failure: unknown
  try {
    kernel = await supervisor.restart()
    if (kernel.status === 'errored') {
      failure = kernel.lastError || 'kernel did not become ready'
    }
  } catch (error) {
    failure = error
  }
  if (failure === undefined) return kernel!
  try {
    await rollback()
  } catch (rollbackError) {
    throw rollbackFailure(failure, rollbackError)
  }
  throw kernelStartFailure(
    typeof failure === 'string' ? failure : errorMessage(failure),
  )
}

export function unavailableHandler(capability: string) {
  return defineEventHandler((event) => {
    setResponseStatus(event, 404)
    return { error: `${capability} unavailable` }
  })
}

export async function withControlErrors<T>(
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof SubscriptionFetchError) {
      const message = `Subscription provider returned HTTP ${error.upstreamStatus}`
      throw createError({
        statusCode: error.upstreamStatus,
        statusMessage: message,
        data: { error: message, upstreamStatus: error.upstreamStatus },
      })
    }
    if (error instanceof ProfileNotFoundError) {
      throw createError({
        statusCode: 404,
        statusMessage: error.message,
        data: { error: error.message },
      })
    }
    if (error instanceof ProfileInvalidOperationError) {
      throw createError({
        statusCode: 400,
        statusMessage: error.message,
        data: { error: error.message },
      })
    }
    if (error instanceof ProfileCandidateConflictError) {
      throw profileChangedError()
    }
    if (error instanceof ConfigPatchValidationError) {
      throw createError({
        statusCode: 400,
        statusMessage: 'invalid visual editor patch',
      })
    }
    if (
      error instanceof ConfigPatchConflictError ||
      error instanceof ProfileEditorConflictError
    ) {
      throw createError({
        statusCode: 409,
        statusMessage: 'profile editor conflict',
        data: { error: error.message, conflicts: error.conflicts },
      })
    }
    if (error instanceof ProfileEditorValidationError) {
      throw createError({
        statusCode: 400,
        statusMessage: 'profile editor validation failed',
        data: {
          error: error.message,
          diagnostics: error.diagnostics,
          validatorMessage: error.validatorMessage,
        },
      })
    }
    if (error instanceof TunPreconditionError) {
      throw createError({
        statusCode: error.statusCode,
        statusMessage: error.message,
        data: { error: error.message },
      })
    }
    throw error
  }
}
