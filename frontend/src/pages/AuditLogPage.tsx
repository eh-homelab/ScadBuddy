import { Link } from 'react-router'
import { useAiAvailability } from '../agent/chat/availability'
import { AUDIT_LOGS } from '../components/audits/logs'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs'

/**
 * `/activity/audit`: the audit logs as tabs, even with one (#781). AI activity is saved on its
 * own (#258). The pointer to the Activity page always shows; the tabs only when the assistant
 * is available, as every log is the agent's (an empty tab over nothing would say nothing). The
 * selected tab is local state.
 */
export function AuditLogPage() {
  const ai = useAiAvailability()
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <div className="mb-5">
          <h1 className="text-lg font-semibold tracking-tight">Audit log</h1>
          <p className="mt-0.5 text-[13px] text-subtle">
            A record of what the assistant did. Background jobs are on the{' '}
            <Link to="/activity" className="underline decoration-border underline-offset-2 hover:text-primary">
              Activity page
            </Link>
            .
          </p>
        </div>
        {ai.available ? (
          <Tabs defaultValue={AUDIT_LOGS[0].value}>
            <TabsList aria-label="Audit logs">
              {AUDIT_LOGS.map((l) => (
                <TabsTrigger key={l.value} value={l.value}>
                  {l.label}
                </TabsTrigger>
              ))}
            </TabsList>
            {AUDIT_LOGS.map((l) => (
              <TabsContent key={l.value} value={l.value}>
                <l.Component />
              </TabsContent>
            ))}
          </Tabs>
        ) : ai.state === 'checking' ? null : ai.state === 'not_configured' ? (
          <p className="text-[13px] text-muted-foreground">
            The assistant service is not set up, so there is no audit log to show.
          </p>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            The assistant service is unavailable, so the audit log cannot be shown.
            {ai.reason ? ` ${ai.reason}` : ''}
          </p>
        )}
      </div>
    </div>
  )
}
