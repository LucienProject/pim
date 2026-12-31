import { ActionIcon, Alert, Anchor, Badge, Button, Card, Group, Select, Stack, Table, Text, TextInput, Title } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconArrowRight, IconPlus, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { api, unwrap, type Filter } from '../api/client'
import { labelOf, useAttributes, useCategories, useDocumentTypes } from '../api/model'
import { CategorySelect } from '../components/CategorySelect'

type Condition = { attr: string | null; value: string }

/** Recherche de produits : branche de l'arborescence, type, conditions sur des attributs filtrables. */
export function Products() {
  const [params, setParams] = useSearchParams()
  const category = params.get('category')
  const type = params.get('type')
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
    if (category) all.push({ category })
    if (type) all.push({ type })
    for (const c of applied) {
      const a = filterable.find((x) => x.code === c.attr)
      if (!a || c.value === '') continue
      const value = a.dataType === 'number' ? Number(c.value.replace(',', '.')) : a.dataType === 'boolean' ? c.value === 'oui' : c.value
      all.push({ attr: a.code, op: 'eq', value })
    }
    return all.length ? { all } : undefined
  }, [category, type, applied, filterable])

  const results = useInfiniteQuery({
    queryKey: ['search', filter],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => unwrap(api.POST('/products/search', { body: { filter, size: 100, ...(pageParam ? { after: pageParam } : {}) } })),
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
        <Title order={2}>Produits</Title>
        <Group component="form" onSubmit={open} gap="xs">
          <TextInput placeholder="Code produit" value={code} onChange={(e) => setCode(e.currentTarget.value)} aria-label="Ouvrir un produit par son code" />
          <Button type="submit" variant="light" rightSection={<IconArrowRight size={16} />}>Ouvrir</Button>
        </Group>
      </Group>
      <Card withBorder>
        <Stack gap="sm">
          <Group grow align="flex-end">
            <CategorySelect label="Branche" placeholder="Toute l'arborescence" value={category} onChange={(v) => set('category', v)} />
            <Select label="Type" placeholder="Tous les types" clearable value={type} onChange={(v) => set('type', v)}
              data={types.filter((t) => t.kind === 'product').map((t) => ({ value: t.code, label: labelOf(t) }))} />
          </Group>
          {conditions.map((c, i) => (
            <Group key={i} align="flex-end" grow>
              <Select label={i === 0 ? 'Attribut' : undefined} placeholder="Attribut filtrable" searchable limit={100} value={c.attr}
                data={filterable.map((a) => ({ value: a.code, label: labelOf(a) === a.code ? a.code : `${labelOf(a)} (${a.code})` }))} onChange={(attr) => setConditions(conditions.map((x, j) => (j === i ? { ...x, attr } : x)))} />
              <Group gap="xs" align="flex-end" wrap="nowrap">
                <TextInput label={i === 0 ? 'Valeur égale à' : undefined} style={{ flex: 1 }} value={c.value}
                  onChange={(e) => { const value = e.currentTarget.value; setConditions(conditions.map((x, j) => (j === i ? { ...x, value } : x))) }} />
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
        <Text c="dimmed" size="sm">{results.data ? `${results.data.pages[0]!.total.toLocaleString('fr-FR')} produits` : 'Recherche…'}</Text>
      </Group>
      <Table striped highlightOnHover>
        <Table.Thead><Table.Tr><Table.Th>Code</Table.Th><Table.Th>Nœud</Table.Th><Table.Th>Version</Table.Th></Table.Tr></Table.Thead>
        <Table.Tbody>
          {items.map((p) => (
            <Table.Tr key={p.code}>
              <Table.Td><Anchor component={Link} to={`/products/${encodeURIComponent(p.code)}`} ff="monospace">{p.code}</Anchor></Table.Td>
              <Table.Td>{p.category ? <Text size="sm">{pathOf.get(p.category) ?? p.category}</Text> : <Badge variant="light" color="gray">non rangé</Badge>}</Table.Td>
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
