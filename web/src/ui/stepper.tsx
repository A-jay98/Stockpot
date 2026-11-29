import { Minus, Plus } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from './button'

/** − value + in a pill; `children` replaces the value (e.g. an input). */
export function Stepper({
  label,
  value,
  onMinus,
  onPlus,
  children,
}: {
  label: string
  value: string
  onMinus: () => void
  onPlus: () => void
  children?: ReactNode
}) {
  return (
    <div className="flex shrink-0 items-center gap-1 rounded-full bg-surface-2 p-[3px]">
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Less ${label}`}
        className="size-8 bg-surface shadow-card"
        onClick={onMinus}
      >
        <Minus aria-hidden />
      </Button>
      {children ?? (
        <output
          aria-label={label}
          className="tabular min-w-16 px-1 text-center font-bold whitespace-nowrap"
        >
          {value}
        </output>
      )}
      <Button
        variant="ghost"
        size="icon"
        aria-label={`More ${label}`}
        className="size-8 bg-surface shadow-card"
        onClick={onPlus}
      >
        <Plus aria-hidden />
      </Button>
    </div>
  )
}
