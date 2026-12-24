/**
 * A person chooses the Claude login of a fleet machine (#11537) and locks the machine to it, so that
 * no rotation moves it (#11538), or only among a set of logins (#11548): core's `GET /api/v1/fleet/machine-logins` and
 * `PUT /api/v1/fleet/machines/{machine_id}/login` (`tools/go/core/internal/secrets/fleet_machine_login.go`).
 * Python does not serve them, so they are not in `schema.d.ts`. They take the class `person`. The
 * machine's fleetd runs a choice at its next read; core itself keeps the lock.
 */
import { request } from './client'

/** A login of the fleet's pool: never its secret. */
export interface PoolLogin {
  id: string
  name: string | null
  kind: string
  last4: string
  email: string | null
  /** `max`, `team`, … */
  subscription_type: string | null
  /** `cooling_down`: its account reached a usage limit, until `recovers_at`. `sealed`: its secret does not open. */
  state: 'ready' | 'cooling_down' | 'disabled' | 'sealed' | string
  recovers_at: string | null
  /** The machine a captured login belongs to: no other may use it. */
  only_machine_id: string | null
}

export type ChoiceResult = 'moved' | 'already' | 'not-in-pool' | 'unusable' | 'no-rotate' | 'failed'

export interface MachineLogin {
  machine_id: string
  hostname: string
  /** Whether the person may change it: their token registered the machine, or `fleet_login_any_machine` is on. */
  allowed: boolean
  locked: boolean
  /** The logins a locked machine still rotates among. None: no rotation moves it. */
  lock_to: string[]
  locked_at: string | null
  /** The last login a person chose, or null. */
  choice: {
    seq: number
    done_seq: number
    /** fleetd did not run it yet. */
    pending: boolean
    credential_id: string
    chosen_at: string
    ran_at: string | null
    results: { config_dir: string; result: ChoiceResult | string }[]
  } | null
  /** What each of its config dirs uses now. */
  holds: { config_dir: string; credential_id: string; shared: boolean }[]
}

export interface MachineLogins {
  machines: MachineLogin[]
  logins: PoolLogin[]
}

export function readMachineLogins(signal?: AbortSignal): Promise<MachineLogins> {
  return request('/fleet/machine-logins', { signal })
}

/** Chooses the machine's login, locks or unlocks it, sets the logins it is locked to, or all three. It answers the machine as it stands. */
export function setMachineLogin(machineId: string, change: { credential_id?: string; locked?: boolean; lock_to?: string[] }): Promise<MachineLogin> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/login`, { method: 'PUT', body: JSON.stringify(change) })
}
