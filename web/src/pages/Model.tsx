import {
  ActionIcon, Alert, Badge, Button, Card, Grid, Group, Modal, MultiSelect, NavLink, ScrollArea, Select, Stack, Switch, Table, Tabs, Text,
  TextInput, Title
} from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { IconArrowDown, IconArrowUp, IconSearch, IconX } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { api, unwrap, type Attribute, type Schemas } from '../api/client'
import { labelOf, useAttributes, useDocumentType, useDocumentTypes, useLocales, usePurges } from '../api/model'

const DATA_TYPES: { value: Attribute['dataType']; label: string }[] = [
  { value: 'text', label: 'Texte' }, { value: 'option', label: 'Option' }, { value: 'number', label: 'Nombre' },
  { value: 'boolean', label: 'Oui / non' }, { value: 'date', label: 'Date' }
]
const typeName = (t: Attribute['dataType']) => DATA_TYPES.find((d) => d.value === t)!.label
const fail = (e: Error) => notifications.show({ color: 'red', message: e.message, autoClose: false })

/** Après une modification du modèle : tout ce qui en dépend est relu. */
function useRefresh() {
  const queries = useQueryClient()
  return () => {
    for (const key of ['locales', 'attributes', 'document-types', 'document-type', 'purges', 'product', 'category']) {
      queries.invalidateQueries({ queryKey: [key] })
    }
  }
}

export function Model() {
  const { data: locales = [] } = useLocales()
  const [locale, setLocale] = useState<string | null>(null)
  useEffect(() => { if (!locale && locales.length) setLocale(locales.find((l) => l.code === 'fr_FR')?.code ?? locales[0]!.code) }, [locales])
  if (!locale) return null
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Modèle de données</Title>
        <Select w={170} label="Libellés en" value={locale} onChange={(v) => v && setLocale(v)} allowDeselect={false}
          data={locales.map((l) => l.code)} />
      </Group>
      <Purges />
      <Tabs defaultValue="attributes" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="attributes">Attributs</Tabs.Tab>
          <Tabs.Tab value="types">Types de document</Tabs.Tab>
          <Tabs.Tab value="locales">Langues</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="attributes" pt="md"><Attributes locale={locale} /></Tabs.Panel>
        <Tabs.Panel value="types" pt="md"><Types locale={locale} /></Tabs.Panel>
        <Tabs.Panel value="locales" pt="md"><Locales /></Tabs.Panel>
      </Tabs>
    </Stack>
  )
}

/** Effacements de valeurs en cours : le modèle a déjà changé, les produits suivent. */
function Purges() {
  const { data = [] } = usePurges()
  const pending = data.filter((p) => p.status === 'pending')
  const failed = data.filter((p) => p.status === 'failed')
  if (!pending.length && !failed.length) return null
  return (
    <Stack gap="xs">
      {pending.length > 0 && (
        <Alert color="blue" title="Effacement de valeurs en cours">
          {pending.map((p) => <Text key={p.id} size="sm">{p.description} — {p.touched} produit(s) traité(s)</Text>)}
        </Alert>
      )}
      {failed.map((p) => <Alert key={p.id} color="red" title="Effacement interrompu">{p.description} : {p.error}</Alert>)}
    </Stack>
  )
}

// ---- Attributs ----

const SHOWN = 100

function Attributes({ locale }: { locale: string }) {
  const { data: attributes = [], error } = useAttributes()
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [adding, add] = useDisclosure(false)
  const visible = useMemo(() => {
    const q = search.toLowerCase()
    return attributes.filter((a) => !q || [a.code, ...Object.values(a.labels)].some((s) => s.toLowerCase().includes(q)))
  }, [attributes, search])

  if (error) return <Alert color="red">{error.message}</Alert>
  return (
    <Stack>
      <Group justify="space-between">
        <TextInput placeholder="Chercher par code ou libellé" leftSection={<IconSearch size={16} />} w={320} value={search}
          onChange={(e) => setSearch(e.currentTarget.value)} />
        <Group>
          <Text size="sm" c="dimmed">{attributes.length} / 10 000 attributs</Text>
          <Button onClick={add.open}>Nouvel attribut</Button>
        </Group>
      </Group>
      <Table striped highlightOnHover>
        <Table.Thead>
          <Table.Tr><Table.Th>Libellé</Table.Th><Table.Th>Code</Table.Th><Table.Th>Type</Table.Th><Table.Th>Traduit</Table.Th><Table.Th>Filtrable</Table.Th></Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {visible.slice(0, SHOWN).map((a) => (
            <Table.Tr key={a.code} onClick={() => setEditing(a.code)} style={{ cursor: 'pointer' }}>
              <Table.Td>{a.labels[locale] ?? <Text span c="dimmed" size="sm">—</Text>}</Table.Td>
              <Table.Td><Text size="sm" ff="monospace">{a.code}</Text></Table.Td>
              <Table.Td>{typeName(a.dataType)}</Table.Td>
              <Table.Td>{a.localizable ? 'oui' : ''}</Table.Td>
              <Table.Td>{a.filterable ? 'oui' : ''}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {visible.length > SHOWN && <Text size="sm" c="dimmed" ta="center">{visible.length - SHOWN} autres attributs : affinez la recherche.</Text>}
      {visible.length === 0 && <Text c="dimmed" ta="center">Aucun attribut</Text>}
      {editing && <EditAttribute code={editing} onClose={() => setEditing(null)} />}
      <NewAttribute opened={adding} locale={locale} onClose={add.close} />
    </Stack>
  )
}

function NewAttribute({ opened, locale, onClose }: { opened: boolean; locale: string; onClose: () => void }) {
  const refresh = useRefresh()
  const { data: types = [] } = useDocumentTypes()
  const empty = { code: '', label: '', dataType: 'text' as Attribute['dataType'], localizable: false, filterable: false, types: [] as string[] }
  const [form, setForm] = useState(empty)
  useEffect(() => { if (opened) setForm(empty) }, [opened])
  const create = useMutation({
    mutationFn: () => unwrap(api.POST('/attributes', { body: {
      code: form.code, dataType: form.dataType, localizable: form.localizable, filterable: form.filterable,
      labels: form.label ? { [locale]: form.label } : {}, types: form.types
    } })),
    onSuccess: (a) => { refresh(); onClose(); notifications.show({ color: 'green', message: `Attribut « ${a.code} » créé` }) },
    onError: fail
  })
  return (
    <Modal opened={opened} onClose={onClose} title="Nouvel attribut">
      <Stack>
        <TextInput label="Code" description="Lettres, chiffres et _ ; ne change plus ensuite" required value={form.code}
          onChange={(e) => setForm({ ...form, code: e.currentTarget.value })} />
        <TextInput label={`Libellé (${locale})`} value={form.label} onChange={(e) => setForm({ ...form, label: e.currentTarget.value })} />
        <Select label="Type de données" description="Ne change plus ensuite" data={DATA_TYPES} value={form.dataType} allowDeselect={false}
          onChange={(v) => v && setForm({ ...form, dataType: v as Attribute['dataType'] })} />
        <Switch label="Traduit (une valeur par langue)" checked={form.localizable} onChange={(e) => setForm({ ...form, localizable: e.currentTarget.checked })} />
        <Switch label="Filtrable (recherche et canaux)" checked={form.filterable} onChange={(e) => setForm({ ...form, filterable: e.currentTarget.checked })} />
        <MultiSelect label="Ajouter aux types" searchable data={types.map((t) => ({ value: t.code, label: labelOf(t, locale) }))} value={form.types}
          onChange={(v) => setForm({ ...form, types: v })} />
        <Group justify="flex-end"><Button loading={create.isPending} disabled={!form.code} onClick={() => create.mutate()}>Créer</Button></Group>
      </Stack>
    </Modal>
  )
}

function EditAttribute({ code, onClose }: { code: string; onClose: () => void }) {
  const refresh = useRefresh()
  const { data: locales = [] } = useLocales()
  const { data: attributes = [] } = useAttributes()
  const [detail, setDetail] = useState<Schemas['AttributeDetail'] | null>(null)
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [filterable, setFilterable] = useState(false)
  useEffect(() => {
    unwrap(api.GET('/attributes/{code}', { params: { path: { code } } })).then((a) => {
      setDetail(a); setLabels(a.labels); setFilterable(a.filterable)
    }, fail)
  }, [code])
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/attributes/{code}', { params: { path: { code } }, body: { labels, filterable } })),
    onSuccess: () => { refresh(); onClose(); notifications.show({ color: 'green', message: 'Attribut enregistré' }) },
    onError: fail
  })
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/attributes/{code}', { params: { path: { code } } })),
    onSuccess: () => { refresh(); onClose(); notifications.show({ message: `Attribut « ${code} » supprimé` }) },
    onError: fail
  })
  const a = attributes.find((x) => x.code === code)
  return (
    <Modal opened onClose={onClose} title={<Text fw={600} ff="monospace">{code}</Text>} size="lg">
      {detail && a && (
        <Stack>
          <Group gap="xs">
            <Badge variant="light">{typeName(a.dataType)}</Badge>
            {a.localizable && <Badge variant="light">traduit</Badge>}
            {detail.types.length ? detail.types.map((t) => <Badge key={t} variant="outline" color="gray">{t}</Badge>)
              : <Text size="sm" c="dimmed">Porté par aucun type</Text>}
          </Group>
          <Switch label="Filtrable (recherche et canaux)" checked={filterable} onChange={(e) => setFilterable(e.currentTarget.checked)}
            description={filterable !== detail.filterable ? 'Les produits des types qui portent cet attribut seront réindexés.' : undefined} />
          <Text fw={600} size="sm">Libellés</Text>
          <ScrollArea.Autosize mah={320}>
            <Stack gap={6}>
              {locales.map((l) => (
                <Group key={l.code} gap="sm" wrap="nowrap">
                  <Text size="sm" ff="monospace" w={60}>{l.code}</Text>
                  <TextInput style={{ flex: 1 }} size="xs" value={labels[l.code] ?? ''} aria-label={`Libellé ${l.code}`}
                    onChange={(e) => setLabels({ ...labels, [l.code]: e.currentTarget.value })} />
                </Group>
              ))}
            </Stack>
          </ScrollArea.Autosize>
          <Group justify="space-between">
            <Button color="red" variant="subtle" loading={remove.isPending}
              onClick={() => confirm(`Supprimer l'attribut « ${code} » ? Il sera retiré de ${detail.types.length} type(s), et ses valeurs effacées de tous les produits.`) && remove.mutate()}>
              Supprimer
            </Button>
            <Button loading={save.isPending} onClick={() => save.mutate()}>Enregistrer</Button>
          </Group>
        </Stack>
      )}
    </Modal>
  )
}

// ---- Types de document ----

function Types({ locale }: { locale: string }) {
  const { data: types = [], error } = useDocumentTypes()
  const [selected, setSelected] = useState<string | null>(null)
  const [adding, add] = useDisclosure(false)
  useEffect(() => { if (!selected && types[0]) setSelected(types[0].code) }, [types])
  if (error) return <Alert color="red">{error.message}</Alert>
  return (
    <Grid>
      <Grid.Col span={{ base: 12, md: 3 }}>
        <Stack gap={4}>
          {types.map((t) => (
            <NavLink component="button" key={t.code} active={t.code === selected} onClick={() => setSelected(t.code)} label={labelOf(t, locale)}
              description={`${t.code} · ${t.kind === 'product' ? 'produits' : 'nœuds'} · ${t.attributes} attributs`} />
          ))}
          <Button variant="light" mt="sm" onClick={add.open}>Nouveau type</Button>
        </Stack>
      </Grid.Col>
      <Grid.Col span={{ base: 12, md: 9 }}>
        {selected && <TypeEditor key={selected} code={selected} locale={locale} onDeleted={() => setSelected(null)} />}
      </Grid.Col>
      <NewType opened={adding} locale={locale} onClose={add.close} onCreated={setSelected} />
    </Grid>
  )
}

const ROWS = 100

function TypeEditor({ code, locale, onDeleted }: { code: string; locale: string; onDeleted: () => void }) {
  const refresh = useRefresh()
  const type = useDocumentType(code)
  const { data: attributes = [] } = useAttributes()
  const [label, setLabel] = useState('')
  const [list, setList] = useState<string[]>([])
  const [adding, setAdding] = useState<string | null>(null)
  useEffect(() => {
    if (type.data) { setLabel(type.data.labels[locale] ?? ''); setList(type.data.attributes.map((a) => a.code)) }
  }, [type.data, locale])
  const byCode = useMemo(() => new Map(attributes.map((a) => [a.code, a])), [attributes])
  // Jusqu'à 2 000 attributs par type : la liste s'affiche par tranches, avec une recherche.
  const [filter, setFilter] = useState('')
  const [shown, setShown] = useState(ROWS)
  const position = useMemo(() => new Map(list.map((c, i) => [c, i])), [list])
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return list
    return list.filter((c) => {
      const a = byCode.get(c)
      return [c, ...Object.values(a?.labels ?? {})].some((x) => x.toLowerCase().includes(q))
    })
  }, [list, filter, byCode])
  const removed = type.data ? type.data.attributes.filter((a) => !list.includes(a.code)).map((a) => a.code) : []
  const changed = type.data && (removed.length > 0 || list.join() !== type.data.attributes.map((a) => a.code).join()
    || label !== (type.data.labels[locale] ?? ''))
  const options = useMemo(() => {
    const taken = new Set(list)
    return attributes.filter((a) => !taken.has(a.code)).map((a) => ({ value: a.code, label: labelOf(a, locale) === a.code ? a.code : `${labelOf(a, locale)} (${a.code})` }))
  }, [attributes, list, locale])

  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/document-types/{code}', { params: { path: { code } }, body: {
      labels: { ...type.data!.labels, [locale]: label }, attributes: list
    } })),
    onSuccess: () => { refresh(); notifications.show({ color: 'green', message: 'Type enregistré' }) },
    onError: fail
  })
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/document-types/{code}', { params: { path: { code } } })),
    onSuccess: () => { refresh(); onDeleted(); notifications.show({ message: `Type « ${code} » supprimé` }) },
    onError: fail
  })
  const move = (i: number, by: number) => {
    const next = [...list]
    const [x] = next.splice(i, 1)
    next.splice(i + by, 0, x!)
    setList(next)
  }
  const submit = () => {
    if (removed.length && !confirm(`${removed.length} attribut(s) retiré(s) du type (${removed.slice(0, 5).join(', ')}${removed.length > 5 ? '…' : ''}) : leurs valeurs seront effacées des ${type.data!.kind === 'product' ? 'produits' : 'nœuds'} de ce type. Continuer ?`)) return
    save.mutate()
  }

  if (type.error) return <Alert color="red">{type.error.message}</Alert>
  if (!type.data) return null
  return (
    <Card withBorder>
      <Stack>
        <Group justify="space-between">
          <Title order={4} ff="monospace">{code}</Title>
          <Badge variant="light">{type.data.kind === 'product' ? 'produits' : 'nœuds'}</Badge>
        </Group>
        <TextInput label={`Libellé (${locale})`} value={label} onChange={(e) => setLabel(e.currentTarget.value)} />
        <Group align="flex-end">
          <Select style={{ flex: 1 }} label={`Attributs (${list.length} / 2 000)`} placeholder="Ajouter un attribut" searchable limit={100}
            data={options} value={adding} onChange={(v) => { if (v) { setList([...list, v]); setAdding(null) } }} />
        </Group>
        {list.length > ROWS && (
          <TextInput placeholder="Chercher dans les attributs du type" leftSection={<IconSearch size={16} />} value={filter}
            onChange={(e) => { setFilter(e.currentTarget.value); setShown(ROWS) }} />
        )}
        <ScrollArea.Autosize mah="50vh">
          <Table striped verticalSpacing={4}>
            <Table.Tbody>
              {visible.slice(0, shown).map((c) => {
                const a = byCode.get(c)
                const i = position.get(c)!
                return (
                  <Table.Tr key={c}>
                    <Table.Td w={40}><Text size="xs" c="dimmed">{i + 1}</Text></Table.Td>
                    <Table.Td>{a ? labelOf(a, locale) : c}</Table.Td>
                    <Table.Td><Text size="xs" ff="monospace" c="dimmed">{c}</Text></Table.Td>
                    <Table.Td>{a && <Text size="xs">{typeName(a.dataType)}{a.localizable ? ', traduit' : ''}</Text>}</Table.Td>
                    <Table.Td w={110}>
                      <Group gap={2} justify="flex-end" wrap="nowrap">
                        <ActionIcon variant="subtle" color="gray" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Monter ${c}`}><IconArrowUp size={14} /></ActionIcon>
                        <ActionIcon variant="subtle" color="gray" disabled={i === list.length - 1} onClick={() => move(i, 1)} aria-label={`Descendre ${c}`}><IconArrowDown size={14} /></ActionIcon>
                        <ActionIcon variant="subtle" color="red" onClick={() => setList(list.filter((x) => x !== c))} aria-label={`Retirer ${c}`}><IconX size={14} /></ActionIcon>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                )
              })}
            </Table.Tbody>
          </Table>
        </ScrollArea.Autosize>
        {visible.length > shown && (
          <Group justify="center">
            <Button variant="light" size="xs" onClick={() => setShown(shown + ROWS)}>Afficher plus ({visible.length - shown} restants)</Button>
          </Group>
        )}
        {removed.length > 0 && <Text size="sm" c="orange">{removed.length} attribut(s) retiré(s) : leurs valeurs seront effacées à l'enregistrement.</Text>}
        <Group justify="space-between">
          <Button color="red" variant="subtle" loading={remove.isPending}
            onClick={() => confirm(`Supprimer le type « ${code} » ? Il ne doit porter aucun produit ni nœud.`) && remove.mutate()}>Supprimer</Button>
          <Group>
            <Button variant="default" disabled={!changed} onClick={() => { setList(type.data!.attributes.map((a) => a.code)); setLabel(type.data!.labels[locale] ?? '') }}>Annuler</Button>
            <Button loading={save.isPending} disabled={!changed} onClick={submit}>Enregistrer</Button>
          </Group>
        </Group>
      </Stack>
    </Card>
  )
}

function NewType({ opened, locale, onClose, onCreated }: { opened: boolean; locale: string; onClose: () => void; onCreated: (code: string) => void }) {
  const refresh = useRefresh()
  const [form, setForm] = useState({ code: '', label: '', kind: 'product' as 'product' | 'category' })
  useEffect(() => { if (opened) setForm({ code: '', label: '', kind: 'product' }) }, [opened])
  const create = useMutation({
    mutationFn: () => unwrap(api.POST('/document-types', { body: { code: form.code, kind: form.kind, labels: form.label ? { [locale]: form.label } : {} } })),
    onSuccess: (t) => { refresh(); onCreated(t.code); onClose() },
    onError: fail
  })
  return (
    <Modal opened={opened} onClose={onClose} title="Nouveau type de document">
      <Stack>
        <TextInput label="Code" required value={form.code} onChange={(e) => setForm({ ...form, code: e.currentTarget.value })} />
        <TextInput label={`Libellé (${locale})`} value={form.label} onChange={(e) => setForm({ ...form, label: e.currentTarget.value })} />
        <Select label="Nature" allowDeselect={false} value={form.kind} onChange={(v) => v && setForm({ ...form, kind: v as typeof form.kind })}
          data={[{ value: 'product', label: 'Produits' }, { value: 'category', label: "Nœuds de l'arborescence" }]} />
        <Group justify="flex-end"><Button loading={create.isPending} disabled={!form.code} onClick={() => create.mutate()}>Créer</Button></Group>
      </Stack>
    </Modal>
  )
}

// ---- Langues ----

function Locales() {
  const refresh = useRefresh()
  const { data: locales = [], error } = useLocales()
  const [code, setCode] = useState('')
  const [fallback, setFallback] = useState<string | null>(null)
  const roots = locales.filter((l) => !l.fallback)
  const usedAsFallback = new Set(locales.map((l) => l.fallback).filter(Boolean))

  const create = useMutation({
    mutationFn: () => unwrap(api.POST('/locales', { body: { code, fallback } })),
    onSuccess: () => { refresh(); setCode(''); setFallback(null) },
    onError: fail
  })
  const patch = useMutation({
    mutationFn: (v: { code: string; fallback: string | null }) => unwrap(api.PATCH('/locales/{code}', { params: { path: { code: v.code } }, body: { fallback: v.fallback } })),
    onSuccess: refresh,
    onError: fail
  })
  const remove = useMutation({
    mutationFn: (c: string) => unwrap(api.DELETE('/locales/{code}', { params: { path: { code: c } } })),
    onSuccess: refresh,
    onError: fail
  })

  if (error) return <Alert color="red">{error.message}</Alert>
  return (
    <Stack maw={640}>
      <Text size="sm" c="dimmed">
        Une langue sans valeur propre reprend celle de sa langue de repli (un seul niveau). {locales.length} / 30 langues.
      </Text>
      <Table striped>
        <Table.Thead><Table.Tr><Table.Th>Code</Table.Th><Table.Th>Langue de repli</Table.Th><Table.Th /></Table.Tr></Table.Thead>
        <Table.Tbody>
          {locales.map((l) => (
            <Table.Tr key={l.code}>
              <Table.Td><Text ff="monospace" size="sm">{l.code}</Text></Table.Td>
              <Table.Td>
                <Select size="xs" w={160} clearable placeholder="Aucune" value={l.fallback} aria-label={`Langue de repli de ${l.code}`}
                  disabled={usedAsFallback.has(l.code)} data={roots.filter((r) => r.code !== l.code).map((r) => r.code)}
                  onChange={(v) => patch.mutate({ code: l.code, fallback: v })} />
              </Table.Td>
              <Table.Td ta="right">
                <Button size="xs" color="red" variant="subtle"
                  onClick={() => confirm(`Supprimer la langue « ${l.code} » ? Les valeurs saisies dans cette langue seront effacées de tous les produits.`) && remove.mutate(l.code)}>
                  Supprimer
                </Button>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Group align="flex-end">
        <TextInput label="Nouvelle langue" placeholder="ex. it_CH" value={code} onChange={(e) => setCode(e.currentTarget.value)} />
        <Select label="Langue de repli" placeholder="Aucune" clearable value={fallback} onChange={setFallback} data={roots.map((r) => r.code)} />
        <Button disabled={!code} loading={create.isPending} onClick={() => create.mutate()}>Ajouter</Button>
      </Group>
    </Stack>
  )
}
