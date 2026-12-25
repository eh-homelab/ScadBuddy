import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { FileSettings } from '../../api/types'
import { MOCK_FILE_SETTINGS } from '../../mocks/h2c'
import { FileSettingsSwitch } from './FileSettingsSwitch'

function show(file: FileSettings, checked = true, onChange = vi.fn()) {
  render(<FileSettingsSwitch checked={checked} onChange={onChange} file={file} />)
  return onChange
}

describe('FileSettingsSwitch (#11654)', () => {
  it('says how many settings the print takes and leaves out, and lists them', () => {
    show(MOCK_FILE_SETTINGS)
    expect(screen.getByText(/This print uses the 5 settings its author changed\. 2 settings left out: the list says why\./)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('file-settings-toggle'))
    const list = screen.getByTestId('file-settings-list')
    expect(list).toHaveTextContent('wall_loops 4')
    expect(list).toHaveTextContent('Filament slot 1nozzle_temperature 225')
    // The G-code itself is not spelled out here.
    expect(list).toHaveTextContent("machine_start_gcode. Not used: a file's G-code can move and heat the printer in any way. Your printer's own is kept.")
    expect(list).not.toHaveTextContent('G28')
  })

  it('names what the settings were made for', () => {
    show({
      ...MOCK_FILE_SETTINGS,
      printer_model: 'Bambu Lab A1 mini',
      nozzle: '0.2',
      process: {},
      filaments: {},
      left_out: [
        { scope: 'process', key: 'outer_wall_speed', value: '60', reason: 'printer', slot: null },
        { scope: 'process', key: 'layer_height', value: '0.08', reason: 'nozzle', slot: null },
        { scope: 'filament', key: 'nozzle_temperature', value: '225', reason: 'material', slot: 2 },
        { scope: 'printer', key: 'machine_max_speed_x', value: '500', reason: 'printer', slot: null },
        { scope: 'process', key: 'post_process', value: 'x', reason: 'host', slot: null },
        { scope: 'filament', key: 'filament_flow_ratio', value: '1', reason: 'slicer', slot: 1 },
      ],
    })
    expect(screen.getByText(/None of the settings its author changed fits this print\./)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('file-settings-toggle'))
    const list = screen.getByTestId('file-settings-list')
    expect(list).toHaveTextContent('outer_wall_speed 60. Not used: the file set it for a Bambu Lab A1 mini.')
    expect(list).toHaveTextContent('layer_height 0.08. Not used: the file set it for a 0.2 mm nozzle.')
    expect(list).toHaveTextContent('nozzle_temperature 225 (slot 2). Not used: the file set it for another material')
    expect(list).toHaveTextContent('Yours is kept.')
    expect(list).toHaveTextContent('Never used: it runs a script')
    expect(list).toHaveTextContent("Bambuddy's slicer takes no filament settings.")
  })

  it('off, says the print uses the presets', () => {
    const onChange = show({ ...MOCK_FILE_SETTINGS, applied: false }, false)
    expect(screen.getByText("The file's author changed 7 settings. This print uses the presets instead.")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('file-settings'))
    expect(onChange).toHaveBeenCalledWith(true)
  })
})
