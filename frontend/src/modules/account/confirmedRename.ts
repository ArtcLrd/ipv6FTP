// Outcome of the last rename the server confirmed, kept in memory and scoped to the principal that made it.
// It survives an offline reconciliation so a bootstrap outage cannot hide a committed rename. This module has no
// imports so auth code can clear it on logout without a dependency cycle.
interface ConfirmedRename { principal: string; username: string; previous: string | undefined }

let confirmedRename: ConfirmedRename | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export function recordConfirmedRename(principal: string, username: string, previous: string | undefined): void {
  confirmedRename = { principal, username, previous };
  notify();
}

/**
 * The confirmed name for this principal, only while the latest snapshot still shows the old name or the new one.
 * Once a newer snapshot shows any other name, the snapshot wins and the cached outcome is ignored.
 */
export function confirmedRenameFor(principal: string | undefined, snapshotName?: string): string | undefined {
  if (!principal || confirmedRename?.principal !== principal) return undefined;
  if (snapshotName !== undefined && snapshotName !== confirmedRename.username && snapshotName !== confirmedRename.previous) return undefined;
  return confirmedRename.username;
}

export function clearConfirmedRename(): void {
  if (!confirmedRename) return;
  confirmedRename = undefined;
  notify();
}

export function subscribeConfirmedRename(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const confirmedRenameVersion = () => confirmedRename;
