import { NumberInput, SegmentedControl, TextInput } from '@mantine/core'
import type { Attribute, Value } from '../api/client'

/** Saisie d'une valeur selon le type de l'attribut. `null` = pas de valeur (efface à l'enregistrement). */
export function ValueInput({ attribute, value, onChange, label }: {
  attribute: Attribute; value: Value | null | undefined; onChange: (v: Value | null) => void; label?: string
}) {
  const common = { 'aria-label': label ?? attribute.code, size: 'xs' as const }
  switch (attribute.dataType) {
    case 'number':
      return <NumberInput {...common} value={typeof value === 'number' ? value : ''} decimalSeparator="," allowDecimal
        onChange={(v) => onChange(v === '' ? null : Number(v))} />
    case 'boolean':
      return <SegmentedControl {...common} data={[{ value: '', label: '—' }, { value: 'true', label: 'Oui' }, { value: 'false', label: 'Non' }]}
        value={value === true ? 'true' : value === false ? 'false' : ''} onChange={(v) => onChange(v === '' ? null : v === 'true')} />
    case 'date':
      return <TextInput {...common} type="date" value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.currentTarget.value || null)} />
    default:
      return <TextInput {...common} value={value == null ? '' : String(value)} onChange={(e) => onChange(e.currentTarget.value === '' ? null : e.currentTarget.value)} />
  }
}
