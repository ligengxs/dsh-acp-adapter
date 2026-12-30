import type * as acp from '@agentclientprotocol/sdk'

// Local only. The SDK receives a fresh protocol object after the final check.
export const withdrawSelection = Symbol('withdraw-selected-permission')
export const validateMachineSelection = Symbol('validate-machine-selection')
export type PendingPermissionResponse = acp.RequestPermissionResponse & {
  [withdrawSelection]?: () => Promise<unknown>
  [validateMachineSelection]?: () => boolean
}

const pending = new WeakMap<PendingPermissionResponse, { signal: AbortSignal; release: () => void }>()

export function retainPermissionResponse(
  response: PendingPermissionResponse,
  signal: AbortSignal,
  release: () => void,
) {
  pending.set(response, { signal, release })
}

function releasePermissionResponse(response: PendingPermissionResponse) {
  const owner = pending.get(response)
  pending.delete(response)
  owner?.release()
}

/** A selection depends on the review evidence remaining valid until the wire reply. */
export function permissionResponseCurrent(response: PendingPermissionResponse): boolean {
  return !pending.get(response)?.signal.aborted && response[validateMachineSelection]?.() !== false
}

export function validatePermissionResponse(response: PendingPermissionResponse) {
  return permissionResponseCurrent(response) ? response : discardPermissionResponse(response)
}

export async function discardPermissionResponse(
  response: PendingPermissionResponse,
): Promise<acp.RequestPermissionResponse> {
  releasePermissionResponse(response)
  await response[withdrawSelection]?.()
  return { outcome: { outcome: 'cancelled' } }
}

/** No yield between checking the live operation and returning a clean selection. */
export function deliverPermissionResponse(
  response: PendingPermissionResponse,
  current: () => boolean,
): acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse> {
  try {
    if (!current() || !permissionResponseCurrent(response)) return discardPermissionResponse(response)
    const { outcome, _meta } = response
    return { outcome, ...(_meta !== undefined && { _meta }) }
  } finally {
    releasePermissionResponse(response)
  }
}

/** Carry prompt and bridge revocation through the asynchronous SDK handoff. */
export function guardPermissionResponse(response: PendingPermissionResponse, current: () => boolean) {
  if (response.outcome.outcome !== 'selected') return response
  return Object.defineProperties(
    { ...response },
    {
      [withdrawSelection]: { value: response[withdrawSelection] },
      [validateMachineSelection]: { value: () => current() && permissionResponseCurrent(response) },
    },
  )
}
