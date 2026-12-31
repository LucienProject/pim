import { Badge, Button, Group, SegmentedControl, Table, Text, TextInput } from '@mantine/core'
import { IconSearch } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import type { Attribute, Value } from '../api/client'
import { labelOf } from '../api/model'
import { ValueInput } from './ValueInput'

export type Values = { values: Record<string, Value>; translations: Record<string, Record<string, Value>> }
/** Modifications en cours, par « code » ou « code|langue ». null = effacer. */
export type Edits = Record<string, Value | null>
export const editKey = (a: Attribute, locale: string) => (a.localizable ? `${a.code}|${locale}` : a.code)

/** Modifications -> corps PATCH de l'API (values et translations, par code). */
export function toPatch(attributes: Attribute[], edits: Edits) {
  const byCode = new Map(attributes.map((a) => [a.code, a]))
  const values: Record<string, Value | null> = {}
  const translations: Record<string, Record<string, Value | null>> = {}
  for (const [key, v] of Object.entries(edits)) {
    const [code, locale] = key.split('|') as [string, string | undefined]
    if (byCode.get(code)?.localizable && locale) (translations[locale] ??= {})[code] = v
    else values[code] = v
  }
  return { values, translations }
}

const PAGE = 50
const TYPES: Record<Attribute['dataType'], string> = { text: 'texte', option: 'option', number: 'nombre', boolean: 'oui/non', date: 'date' }

/**
 * Attributs d'un produit ou d'un nœud. Jusqu'à 2 000 par type : par défaut, seuls les renseignés sont affichés,
 * et la liste complète se parcourt par recherche ou par pages.
 */
export function AttributeEditor({ attributes, stored, edits, onEdit, locale }: {
  attributes: Attribute[]; stored: Values; edits: Edits; onEdit: (key: string, v: Value | null) => void; locale: string
}) {
  const [show, setShow] = useState<'filled' | 'all'>('filled')
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(PAGE)
  const current = (a: Attribute) => {
    const key = editKey(a, locale)
    if (key in edits) return edits[key]
    return a.localizable ? stored.translations[locale]?.[a.code] : stored.values[a.code]
  }
  const visible = useMemo(() => attributes.filter((a) => {
    if (search && ![a.code, ...Object.values(a.labels)].some((s) => s.toLowerCase().includes(search.toLowerCase()))) return false
    if (show === 'all' || search) return true
    return current(a) != null || editKey(a, locale) in edits
  }), [attributes, show, search, stored, edits, locale])

  return (
    <>
      <Group justify="space-between" mb="sm">
        <SegmentedControl value={show} onChange={(v) => { setShow(v as typeof show); setLimit(PAGE) }}
          data={[{ value: 'filled', label: 'Renseignés' }, { value: 'all', label: `Tous (${attributes.length})` }]} />
        <TextInput placeholder="Chercher un attribut" leftSection={<IconSearch size={16} />} value={search}
          onChange={(e) => { setSearch(e.currentTarget.value); setLimit(PAGE) }} w={260} />
      </Group>
      <Table striped highlightOnHover verticalSpacing={6}>
        <Table.Thead>
          <Table.Tr><Table.Th w="35%">Attribut</Table.Th><Table.Th>Valeur</Table.Th></Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {visible.slice(0, limit).map((a) => {
            const key = editKey(a, locale)
            return (
              <Table.Tr key={a.code} bg={key in edits ? 'yellow.0' : undefined}>
                <Table.Td>
                  <Group gap={6}>
                    <Text size="sm">{labelOf(a, locale)}</Text>
                    {labelOf(a, locale) !== a.code && <Text size="xs" c="dimmed" ff="monospace">{a.code}</Text>}
                    <Badge size="xs" variant="light" color="gray">{TYPES[a.dataType]}</Badge>
                    {a.localizable && <Badge size="xs" variant="light">{locale}</Badge>}
                  </Group>
                </Table.Td>
                <Table.Td><ValueInput attribute={a} value={current(a)} onChange={(v) => onEdit(key, v)} /></Table.Td>
              </Table.Tr>
            )
          })}
        </Table.Tbody>
      </Table>
      {visible.length === 0 && <Text c="dimmed" ta="center" my="md">Aucun attribut</Text>}
      {visible.length > limit && (
        <Group justify="center" mt="sm">
          <Button variant="light" onClick={() => setLimit(limit + PAGE)}>Afficher plus ({visible.length - limit} restants)</Button>
        </Group>
      )}
    </>
  )
}
