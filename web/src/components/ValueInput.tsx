import { MultiSelect, NumberInput, SegmentedControl, Select, TextInput } from '@mantine/core'
import type { Attribute, Value } from '../api/client'
import { labelOf, useOptions } from '../api/model'

/** Saisie d'une valeur selon le type de l'attribut. `null` = pas de valeur (efface à l'enregistrement). */
export function ValueInput({ attribute, value, onChange, label, locale = 'fr_FR', size = 'xs', readOnly }: {
  attribute: Attribute; value: Value | null | undefined; onChange: (v: Value | null) => void; label?: string; locale?: string
  /** xs dans les tableaux ; sm (32 px) dans les sections de la fiche, comme le PIM Quable. */
  size?: 'xs' | 'sm'; readOnly?: boolean
}) {
  const common = { 'aria-label': label ?? attribute.code, size, disabled: readOnly }
  const r = attribute.rules
  switch (attribute.dataType) {
    case 'option':
    case 'options':
      return <ListInput attribute={attribute} value={value} onChange={onChange} common={common} locale={locale} />
    case 'number':
      return <NumberInput {...common} value={typeof value === 'number' ? value : ''} decimalSeparator="," allowDecimal={r.decimals !== 0}
        decimalScale={r.decimals ?? undefined} min={typeof r.min === 'number' ? r.min : undefined} max={typeof r.max === 'number' ? r.max : undefined}
        onChange={(v) => onChange(v === '' ? null : Number(v))} />
    case 'boolean':
      return <SegmentedControl {...common} data={[{ value: '', label: '—' }, { value: 'true', label: 'Oui' }, { value: 'false', label: 'Non' }]}
        value={value === true ? 'true' : value === false ? 'false' : ''} onChange={(v) => onChange(v === '' ? null : v === 'true')} />
    case 'date':
      return <TextInput {...common} type="date" value={typeof value === 'string' ? value : ''} min={typeof r.min === 'string' ? r.min : undefined}
        max={typeof r.max === 'string' ? r.max : undefined} onChange={(e) => onChange(e.currentTarget.value || null)} />
    default:
      return <TextInput {...common} value={value == null ? '' : String(value)} maxLength={r.maxLength ?? undefined}
        onChange={(e) => onChange(e.currentTarget.value === '' ? null : e.currentTarget.value)} />
  }
}

/** Liste de valeurs : libellés dans la langue choisie ; une valeur absente de la liste (ancienne donnée) reste visible. */
function ListInput({ attribute, value, onChange, common, locale }: {
  attribute: Attribute; value: Value | null | undefined; onChange: (v: Value | null) => void; common: { 'aria-label': string; size: 'xs' | 'sm'; disabled?: boolean }; locale: string
}) {
  const { data: options = [] } = useOptions(attribute.code)
  const data = options.map((o) => ({ value: o.code, label: labelOf(o, locale) }))
  const current = Array.isArray(value) ? value : value == null ? [] : [String(value)]
  for (const code of current) if (!data.some((d) => d.value === code)) data.push({ value: code, label: code })
  if (attribute.dataType === 'options') {
    return <MultiSelect {...common} data={data} value={current} searchable limit={200} clearable
      onChange={(v) => onChange(v.length ? v : null)} />
  }
  return <Select {...common} data={data} value={current[0] ?? null} searchable limit={200} clearable onChange={(v) => onChange(v)} />
}
