import { Badge, Button, Group, SegmentedControl, Table, Text, TextInput } from '@mantine/core'
import { IconSearch } from '@tabler/icons-react'
import { Fragment, useMemo, useState } from 'react'
import type { Attribute, Value } from '../api/client'
import { groupTree, labelOf } from '../api/model'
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
const TYPES: Record<Attribute['dataType'], string> = { text: 'texte', option: 'liste', options: 'liste multiple', number: 'nombre', boolean: 'oui/non', date: 'date' }

type Grouped = Attribute & { group?: string | null }
type Group = { code: string; labels: Record<string, string>; parent: string | null }

/**
 * Attributs d'un produit ou d'un nœud. Jusqu'à 2 000 par type : par défaut, seuls les renseignés sont affichés,
 * et la liste complète se parcourt par recherche ou par pages.
 */
export function AttributeEditor({ attributes, groups = [], stored, edits, onEdit, locale, readOnly }: {
  attributes: Grouped[]; groups?: Group[]; stored: Values; edits: Edits; onEdit: (key: string, v: Value | null) => void; locale: string
  readOnly?: boolean
}) {
  const [show, setShow] = useState<'filled' | 'all'>('filled')
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(PAGE)
  const current = (a: Attribute) => {
    const key = editKey(a, locale)
    if (key in edits) return edits[key]
    return a.localizable ? stored.translations[locale]?.[a.code] : stored.values[a.code]
  }
  // Par groupe, dans l'ordre de l'arbre des groupes du type ; les attributs sans groupe à la fin.
  const tree = useMemo(() => groupTree(groups), [groups])
  const rank = useMemo(() => new Map(tree.map((g, i) => [g.code, i])), [tree])
  const pathOf = useMemo(() => new Map(tree.map((g) => [g.code, g.path])), [tree])
  const visible = useMemo(() => attributes.filter((a) => {
    if (search && ![a.code, ...Object.values(a.labels)].some((s) => s.toLowerCase().includes(search.toLowerCase()))) return false
    if (show === 'all' || search) return true
    return current(a) != null || editKey(a, locale) in edits
  }).map((a, i) => ({ a, i, g: rank.get(a.group ?? '') ?? groups.length }))
    .sort((x, y) => x.g - y.g || x.i - y.i).map((x) => x.a), [attributes, show, search, stored, edits, locale, rank])
  const title = (code: string) => {
    const g = groups.find((x) => x.code === code)
    return g ? labelOf(g, locale) : code
  }
  /** Titres à afficher avant un attribut : les niveaux de son groupe qui ne sont pas ceux du précédent. */
  const headers = (previous: Grouped | undefined, a: Grouped): { key: string; text: string; depth: number }[] => {
    if (!groups.length) return []
    const path = a.group ? pathOf.get(a.group) ?? [] : []
    const before = previous?.group ? pathOf.get(previous.group) ?? [] : []
    if (!path.length) return previous && !before.length ? [] : [{ key: '-', text: 'Autres attributs', depth: 0 }]
    let common = 0
    while (previous && common < path.length && common < before.length && path[common] === before[common]) common++
    return path.slice(common).map((code, i) => ({ key: code, text: title(code), depth: common + i }))
  }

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
          {visible.slice(0, limit).map((a, i, shown) => {
            const key = editKey(a, locale)
            return (
              <Fragment key={a.code}>
              {headers(shown[i - 1], a).map((h) => (
                <Table.Tr key={`h-${h.key}`}>
                  <Table.Td colSpan={2} bg={h.depth === 0 ? 'gray.1' : 'gray.0'} pl={12 + h.depth * 18}>
                    <Text fw={h.depth === 0 ? 700 : 600} size="sm">{h.text}</Text>
                  </Table.Td>
                </Table.Tr>
              ))}
              <Table.Tr bg={key in edits ? 'yellow.0' : undefined}>
                <Table.Td>
                  <Group gap={6}>
                    <Text size="sm">{labelOf(a, locale)}</Text>
                    {labelOf(a, locale) !== a.code && <Text size="xs" c="dimmed" ff="monospace">{a.code}</Text>}
                    <Badge size="xs" variant="light" color="gray">{TYPES[a.dataType]}</Badge>
                    {a.localizable && <Badge size="xs" variant="light">{locale}</Badge>}
                  </Group>
                </Table.Td>
                <Table.Td>
                  {readOnly ? <Text size="sm">{display(current(a))}</Text>
                    : <ValueInput attribute={a} value={current(a)} locale={locale} onChange={(v) => onEdit(key, v)} />}
                </Table.Td>
              </Table.Tr>
              </Fragment>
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

const display = (v: Value | null | undefined) => v == null ? '—' : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'oui' : 'non') : String(v)
