import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'

/**
 * #9276 — a money text rounded to the minor unit. When the rounding dropped digits (`exact`
 * is not null) it has a dashed underline, and its tooltip, on hover or focus, gives every digit.
 * A `rounded` amount is a quotient the server kept to fewer digits than it has, such as a third
 * (#9800): it reads "≈" before the amount, and its tooltip says the digits shown are not all.
 */
export function Money({ text, exact, rounded = false }: { text: string; exact: string | null; rounded?: boolean }) {
  if (!exact && !rounded) return <>{text}</>
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="cursor-help rounded-sm underline decoration-muted-foreground decoration-dashed underline-offset-[3px] outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {rounded ? `≈${text}` : text}
        </span>
      </TooltipTrigger>
      <TooltipContent className="tabular-nums">
        {rounded ? `About ${exact ?? text}: the exact amount has more digits than are kept.` : `Exactly ${exact}`}
      </TooltipContent>
    </Tooltip>
  )
}
