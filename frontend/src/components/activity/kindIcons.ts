import {
  ActivityIcon,
  BoxIcon,
  DownloadIcon,
  LibraryIcon,
  PackageIcon,
  PlugIcon,
  PrinterIcon,
  SendIcon,
  ShoppingCartIcon,
  SparklesIcon,
  TypeIcon,
  type LucideIcon,
} from 'lucide-react'

/** An operation's icon by its name (the kind after `operation.`); the first that matches wins. */
const OPERATIONS: [RegExp, LucideIcon][] = [
  [/^send$/, SendIcon],
  [/print/, PrinterIcon],
  [/^library_/, LibraryIcon],
  [/^font_/, TypeIcon],
  [/plugin/, PlugIcon],
  [/^order/, ShoppingCartIcon],
  [/^(model_|preset_|output_|preview_slice)/, BoxIcon],
]

/** The icon that stands for an activity kind. */
export function kindIcon(kind: string): LucideIcon {
  if (kind === 'render' || kind === 'arrange') return BoxIcon
  if (kind === 'print_run' || kind === 'label_print') return PrinterIcon
  if (kind === 'print_auto_import') return DownloadIcon
  if (kind.startsWith('inventory')) return PackageIcon
  if (kind.startsWith('agent.')) return SparklesIcon
  if (kind.startsWith('operation.')) {
    const name = kind.slice('operation.'.length)
    return OPERATIONS.find(([match]) => match.test(name))?.[1] ?? ActivityIcon
  }
  return ActivityIcon
}
