import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'

/**
 * #11792 — what a click on a dry box offer shows at once, while the offered spool and the real
 * dialog still load. It can be closed like any dialog.
 */
export function OpeningDialog({ title, onOpenChange }: { title: string; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="pr-6">{title}</DialogTitle>
          <DialogDescription role="status">Loading…</DialogDescription>
        </DialogHeader>
      </DialogContent>
    </Dialog>
  )
}
