/** #11899 — what a person reads for each reason of core and the desktop service (`tools/go/fleetdesktop/target.go`). */
const REASONS: Record<string, string> = {
  'unknown-host': 'No machine has that name on the network. Try its IP address.',
  'address-not-allowed': 'That address is inside the cluster or on the ScadBuddy server itself, so it cannot be opened here.',
  'connection-refused': 'The machine answered, but nothing listens on that port. Turn on its remote desktop, or check the port.',
  unreachable: 'The machine could not be reached. It may be off, or on another network.',
  'no-answer': 'The machine did not answer in time. It may be off, or a firewall may drop the connection.',
  'login-needed': 'This machine asks for a user name and password.',
  'login-failed': 'The machine did not accept that user name or password.',
  'password-expired': 'The password has expired. Change it at the machine first.',
  'account-refused': 'The machine does not let that account sign in remotely, or not now.',
  'certificate-changed': 'The machine shows another certificate than last time.',
  'security-unsupported': 'The machine asks for a kind of sign-in this viewer does not have.',
  'protocol-failed': 'The machine answered with something else. Check that the port and RDP or VNC match.',
  'too-many-desktops': 'As many remote desktops are open as ScadBuddy holds at once. Close one first.',
  'desktops-off': 'Remote desktops are turned off.',
  'desktops-unset': 'No desktop service is set up on this ScadBuddy.',
  'desktops-unreachable': 'The desktop service did not answer. Try again in a moment.',
  'connection-name': 'Another saved connection of yours has that name.',
  'too-many-connections': 'You have as many saved connections as one person keeps. Delete one first.',
  'unknown-connection': 'That saved connection is gone.',
  'unknown-machine': 'That machine is no longer in the fleet.',
  'not-migrated': 'ScadBuddy is still updating. Try again in a minute.',
  closed: 'The desktop was disconnected.',
  'unknown-desktop': 'This desktop is no longer open.',
  idle: 'Nobody watched the desktop for half an hour, so it was disconnected.',
  'too-long': 'The desktop was open for twelve hours, so it was disconnected.',
  restarting: 'The desktop service restarted.',
  'remote-closed': 'The machine closed the connection.',
  'remote-timeout': 'The machine stopped answering.',
  'signed-off': 'The session on the machine was signed off.',
  'taken-over': 'Someone else connected to the machine and took the session over.',
  'signed-out': 'You are signed out of ScadBuddy. Reload the page to sign in.',
}

export function reasonText(reason: string | undefined, fallback = 'The desktop did not open.'): string {
  return reason && Object.hasOwn(REASONS, reason) ? (REASONS[reason] ?? fallback) : fallback
}
