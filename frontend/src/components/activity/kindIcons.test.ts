import { BoxIcon, DownloadIcon, PackageIcon, PrinterIcon, SendIcon, SparklesIcon, ActivityIcon } from 'lucide-react'
import { describe, expect, it } from 'vitest'
import { kindIcon } from './kindIcons'

describe('kindIcon', () => {
  it.each([
    ['render', BoxIcon],
    ['arrange', BoxIcon],
    ['print_run', PrinterIcon],
    ['label_print', PrinterIcon],
    ['print_auto_import', DownloadIcon],
    ['inventory.adjust', PackageIcon],
    ['agent.plugin_package_install', SparklesIcon],
    ['operation.send', SendIcon],
    ['operation.reprint', PrinterIcon],
    ['operation.model_import', BoxIcon],
    ['operation.something_new', ActivityIcon],
    ['unknown', ActivityIcon],
  ])('%s', (kind, icon) => {
    expect(kindIcon(kind)).toBe(icon)
  })
})
