import { ActionIcon, Alert, Anchor, Badge, Button, Card, Group, NumberInput, SegmentedControl, Select, Stack, Table, Text, TextInput, Title } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconArrowRight, IconPlus, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { api, unwrap, type Attribute, type Filter } from '../api/client'
import { isList, labelOf, useAttributes, useCategories, useDocumentType, useDocumentTypes, useLocales, useOptions } from '../api/model'
import { CategorySelect } from '../components/CategorySelect'

type Condition = { attr: string | null; value: string }

/** Recherche de produits : branche de l'arborescence, type, conditions sur des attributs filtrables. */
export function Products() {
  const [params, setParams] = useSearchParams()
  const category = params.get('category')
  const type = params.get('type')
  // Produits (par défaut) ou variantes : les variantes n'ont pas de nœud, elles suivent leur produit.
  const kind = params.get('kind') === 'variant' ? 'variant' : 'product'
  const completeness = params.get('completeness')
  const completenessLocale = params.get('clocale') ?? 'fr_FR'
  const minimum = Number(params.get('min') ?? 100)
  const typeDetail = useDocumentType(type)
  const { data: locales = [] } = useLocales()
  const [conditions, setConditions] = useState<Condition[]>([])
  const [applied, setApplied] = useState<Condition[]>([])
  const [code, setCode] = useState('')
  const navigate = useNavigate()
  const { data: types = [] } = useDocumentTypes()
  const { data: attributes = [] } = useAttributes()
  const { data: categories = [] } = useCategories()
  const filterable = useMemo(() => attributes.filter((a) => a.filterable && !a.localizable), [attributes])

  const filter = useMemo((): Filter | undefined => {
    const all: Filter[] = []
    if (category && kind === 'product') all.push({ category })
    if (type) all.push({ type })
    if (type && completeness) all.push({ completeness, type, locale: completenessLocale, min: minimum })
    for (const c of applied) {
      const a = filterable.find((x) => x.code === c.attr)
      if (!a || c.value === '') continue
      const value = a.dataType === 'number' ? Number(c.value.replace(',', '.')) : a.dataType === 'boolean' ? c.value === 'oui' : c.value
      all.push({ attr: a.code, op: 'eq', value })
    }
    return all.length ? { all } : undefined
  }, [category, type, applied, filterable, completeness, completenessLocale, minimum, kind])

  const results = useInfiniteQuery({
    queryKey: ['search', filter, kind],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => unwrap(api.POST('/products/search', { body: { filter, kind, size: 100, ...(pageParam ? { after: pageParam } : {}) } })),
    getNextPageParam: (last) => last.next ?? undefined
  })
  const items = results.data?.pages.flatMap((p) => p.items) ?? []
  const pathOf = new Map(categories.map((c) => [c.code, c.path]))
  const set = (key: string, value: string | null) => {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next)
  }
  const open = async (e: React.FormEvent) => {
    e.preventDefault()
    const target = code.trim()
    if (!target) return
    const { response } = await api.GET('/products/{code}', { params: { path: { code: target } } })
    if (response.ok) navigate(`/products/${encodeURIComponent(target)}`)
    else notifications.show({ color: 'red', message: `Produit « ${target} » introuvable` })
  }

  return (
    <Stack>
      <Group justify="space-between">
        <Group>
          <Title order={2}>Produits</Title>
          <SegmentedControl aria-label="Produits ou variantes" value={kind} data={[{ value: 'product', label: 'Produits' }, { value: 'variant', label: 'Variantes' }]}
            onChange={(v) => { const next = new URLSearchParams(params); next.delete('type'); next.delete('completeness'); if (v === 'variant') next.set('kind', v); else next.delete('kind'); setParams(next) }} />
        </Group>
        <Group component="form" onSubmit={open} gap="xs">
          <TextInput placeholder="Code produit" value={code} onChange={(e) => setCode(e.currentTarget.value)} aria-label="Ouvrir un produit par son code" />
          <Button type="submit" variant="light" rightSection={<IconArrowRight size={16} />}>Ouvrir</Button>
        </Group>
      </Group>
      <Card withBorder>
        <Stack gap="sm">
          <Group grow align="flex-end">
            {kind === 'product' && <CategorySelect label="Branche" placeholder="Toute l'arborescence" value={category} onChange={(v) => set('category', v)} />}
            <Select label="Type" placeholder="Tous les types" clearable value={type} onChange={(v) => set('type', v)}
              data={types.filter((t) => t.kind === kind).map((t) => ({ value: t.code, label: labelOf(t) }))} />
          </Group>
          {type && !!typeDetail.data?.completeness.length && (
            <Group grow align="flex-end">
              <Select label="Complétude" placeholder="Toutes" clearable value={completeness} onChange={(v) => set('completeness', v)}
                data={typeDetail.data.completeness.map((c) => ({ value: c.code, label: labelOf(c) }))} />
              <Select label="Langue" value={completenessLocale} allowDeselect={false} disabled={!completeness}
                data={locales.map((l) => l.code)} onChange={(v) => set('clocale', v)} />
              <NumberInput label="Au moins (%)" min={0} max={100} value={minimum} disabled={!completeness}
                onChange={(v) => set('min', v === '' ? null : String(v))} />
            </Group>
          )}
          {conditions.map((c, i) => (
            <Group key={i} align="flex-end" grow>
              <Select label={i === 0 ? 'Attribut' : undefined} placeholder="Attribut filtrable" searchable limit={100} value={c.attr}
                data={filterable.map((a) => ({ value: a.code, label: labelOf(a) === a.code ? a.code : `${labelOf(a)} (${a.code})` }))} onChange={(attr) => setConditions(conditions.map((x, j) => (j === i ? { ...x, attr } : x)))} />
              <Group gap="xs" align="flex-end" wrap="nowrap">
                <ConditionValue attribute={filterable.find((a) => a.code === c.attr)} label={i === 0 ? 'Valeur égale à' : undefined} value={c.value}
                  onChange={(value) => setConditions(conditions.map((x, j) => (j === i ? { ...x, value } : x)))} />
                <ActionIcon variant="subtle" color="gray" size="lg" aria-label="Retirer la condition"
                  onClick={() => setConditions(conditions.filter((_, j) => j !== i))}><IconTrash size={16} /></ActionIcon>
              </Group>
            </Group>
          ))}
          <Group justify="space-between">
            <Button variant="subtle" leftSection={<IconPlus size={16} />} onClick={() => setConditions([...conditions, { attr: null, value: '' }])}>
              Condition sur un attribut
            </Button>
            {conditions.length > 0 && <Button onClick={() => setApplied(conditions)}>Appliquer</Button>}
          </Group>
        </Stack>
      </Card>

      {results.error && <Alert color="red">{results.error.message}</Alert>}
      <Group justify="space-between">
        <Text c="dimmed" size="sm">{results.data ? `${results.data.pages[0]!.total.toLocaleString('fr-FR')} ${kind === 'variant' ? 'variantes' : 'produits'}` : 'Recherche…'}</Text>
      </Group>
      <Table striped highlightOnHover>
        <Table.Thead><Table.Tr><Table.Th>Code</Table.Th><Table.Th>{kind === 'variant' ? 'Produit' : 'Nœud'}</Table.Th><Table.Th>Version</Table.Th></Table.Tr></Table.Thead>
        <Table.Tbody>
          {items.map((p) => (
            <Table.Tr key={p.code}>
              <Table.Td><Anchor component={Link} to={`/products/${encodeURIComponent(p.code)}`} ff="monospace">{p.code}</Anchor></Table.Td>
              <Table.Td>{p.parent ? <Anchor component={Link} to={`/products/${encodeURIComponent(p.parent)}`} ff="monospace" size="sm">{p.parent}</Anchor>
                : p.category ? <Text size="sm">{pathOf.get(p.category) ?? p.category}</Text> : <Badge variant="light" color="gray">non rangé</Badge>}</Table.Td>
              <Table.Td>{p.version}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {results.hasNextPage && (
        <Group justify="center"><Button variant="light" loading={results.isFetchingNextPage} onClick={() => results.fetchNextPage()}>Charger plus</Button></Group>
      )}
    </Stack>
  )
}

/** Valeur d'une condition : liste déroulante pour un attribut à liste, saisie libre sinon. */
function ConditionValue({ attribute, label, value, onChange }: {
  attribute: Attribute | undefined; label?: string; value: string; onChange: (v: string) => void
}) {
  const { data: options = [] } = useOptions(attribute && isList(attribute) ? attribute.code : null)
  if (attribute && isList(attribute)) {
    return <Select label={label} style={{ flex: 1 }} searchable limit={200} value={value || null} placeholder="Valeur" aria-label="Valeur de la condition"
      data={options.map((o) => ({ value: o.code, label: labelOf(o) }))} onChange={(v) => onChange(v ?? '')} />
  }
  return <TextInput label={label} style={{ flex: 1 }} value={value} aria-label="Valeur de la condition" onChange={(e) => onChange(e.currentTarget.value)} />
}
