/**
 * Same-bundle notification that a session's account preference changed (#541).
 *
 * The composer readout polls the session-scoped balance on its own cadence;
 * when the account menu changes the session choice, the old number must not
 * linger until the next tick. A window CustomEvent lets the two mounted
 * surfaces (model menu + composer readout) agree immediately without a shared
 * global store or a second polling loop. Region and session are carried so a
 * listener never reacts to another session/region's change.
 *
 * @module dsh-connect-workbuddy/client/session-account-events
 */
import type { WorkBuddyWebRegion } from '../status-paths.ts'

export const SESSION_ACCOUNT_CHANGED_EVENT = 'dsh-connect-workbuddy:session-account-changed'

export interface SessionAccountChangedDetail {
  region: WorkBuddyWebRegion
  session?: string
}

export function notifySessionAccountChanged(region: WorkBuddyWebRegion, session?: string): void {
  if (typeof window === 'undefined') return
  try {
    window.dispatchEvent(new CustomEvent<SessionAccountChangedDetail>(SESSION_ACCOUNT_CHANGED_EVENT, {
      detail: { region, ...session === undefined ? {} : { session } },
    }))
  } catch {
    // A runtime without CustomEvent cannot be notified; the next poll still converges.
  }
}

export function subscribeSessionAccountChanged(
  listener: (detail: SessionAccountChangedDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<SessionAccountChangedDetail | undefined>).detail
    if (detail === undefined || detail === null) return
    if (detail.region !== 'cn' && detail.region !== 'global') return
    listener({
      region: detail.region,
      ...typeof detail.session === 'string' ? { session: detail.session } : {},
    })
  }
  window.addEventListener(SESSION_ACCOUNT_CHANGED_EVENT, handler)
  return () => { window.removeEventListener(SESSION_ACCOUNT_CHANGED_EVENT, handler) }
}