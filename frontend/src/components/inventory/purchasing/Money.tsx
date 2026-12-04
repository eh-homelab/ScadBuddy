import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'

/**
 * #9276 — a money text rounded to the minor unit. When the rounding dropped digits (`exact`
 * is not null) it has a dashed underline, and its tooltip, on hover or focus, gives every digit.
 */
export function Money({ text, exact }: { text: string; exact: string | null }) {
  if (!exact) return <>{text}</>
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="cursor-help rounded-sm underline decoration-muted-foreground decoration-dashed underline-offset-[3px] outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {text}
        </span>
      </TooltipTrigger>
      <TooltipContent className="tabular-nums">Exactly {exact}</TooltipContent>
    </Tooltip>
  )
}
