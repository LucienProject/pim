import {
  ActionIcon, Alert, Badge, Button, Card, Grid, Group, Menu, Modal, MultiSelect, NavLink, NumberInput, ScrollArea, Select, Stack, Switch, Table, Tabs,
  Text, Textarea, TextInput, Title
} from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { IconArrowDown, IconArrowUp, IconLink, IconNotes, IconSearch, IconX } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { api, download, unwrap, type Attribute, type Schemas } from '../api/client'
import { groupTree, isList, labelOf, useAttributes, useDocumentType, useDocumentTypes, useLocales, useOptions, usePurges } from '../api/model'
import { LinksEditor } from '../components/LinksEditor'

const DATA_TYPES: { value: Attribute['dataType']; label: string }[] = [
  { value: 'text', label: 'Texte' }, { value: 'option', label: 'Liste (choix simple)' }, { value: 'options', label: 'Liste (choix multiple)' }, { value: 'number', label: 'Nombre' },
  { value: 'boolean', label: 'Oui / non' }, { value: 'date', label: 'Date' }
]
const typeName = (t: Attribute['dataType']) => DATA_TYPES.find((d) => d.value === t)!.label
const fail = (e: Error) => notifications.show({ color: 'red', message: e.message, autoClose: false })

/** Après une modification du modèle : tout ce qui en dépend est relu. */
/** Ce que décrit un type de document. */
/** Comme dans l'ancien PIM : un attribut ne se range que dans un groupe de niveau 3 (profondeur 2 depuis 0), ou sans groupe. */
const LEAF_DEPTH = 2
const leafGroups = (groups: { code: string; parent: string | null }[]) => new Set(groupTree(groups).filter((g) => g.depth === LEAF_DEPTH).map((g) => g.code))
const KIND_LABEL = { product: 'produits', category: 'nœuds', variant: 'variantes', value: 'valeurs de liste', asset: 'médias' } as const

function useRefresh() {
  const queries = useQueryClient()
  return () => {
    for (const key of ['locales', 'attributes', 'document-types', 'document-type', 'purges', 'product', 'category', 'options']) {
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
          {/* Toutes les listes de valeurs, au format de leur import (Imports › Listes de valeurs). */}
          <Menu>
            <Menu.Target><Button variant="default">Exporter les listes</Button></Menu.Target>
            <Menu.Dropdown>
              <Menu.Item onClick={() => download('/value-lists/export?format=csv', 'listes-de-valeurs.csv').catch(fail)}>CSV</Menu.Item>
              <Menu.Item onClick={() => download('/value-lists/export?format=xlsx', 'listes-de-valeurs.xlsx').catch(fail)}>Excel</Menu.Item>
            </Menu.Dropdown>
          </Menu>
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
      {editing && <EditAttribute code={editing} locale={locale} onClose={() => setEditing(null)} />}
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

function EditAttribute({ code, locale, onClose }: { code: string; locale: string; onClose: () => void }) {
  const refresh = useRefresh()
  const { data: locales = [] } = useLocales()
  const { data: attributes = [] } = useAttributes()
  const [detail, setDetail] = useState<Schemas['AttributeDetail'] | null>(null)
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [filterable, setFilterable] = useState(false)
  const [rules, setRules] = useState<Rules>({})
  const [valueType, setValueType] = useState<string | null>(null)
  const { data: types = [] } = useDocumentTypes()
  useEffect(() => {
    unwrap(api.GET('/attributes/{code}', { params: { path: { code } } })).then((a) => {
      setDetail(a); setLabels(a.labels); setFilterable(a.filterable); setRules(a.rules); setValueType(a.valueType)
    }, fail)
  }, [code])
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/attributes/{code}', { params: { path: { code } }, body: {
      labels, filterable,
      ...(detail && isList(detail) ? { valueType } : {}),
      // Une règle vidée est envoyée à null : elle est retirée.
      rules: Object.fromEntries((['maxLength', 'decimals', 'min', 'max'] as const).map((k) => [k, rules[k] ?? null]))
    } })),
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
          <Tabs defaultValue={isList(a) ? 'values' : 'general'} keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="general">Général</Tabs.Tab>
              <Tabs.Tab value="labels">Libellés</Tabs.Tab>
              {isList(a) && <Tabs.Tab value="values">Valeurs</Tabs.Tab>}
            </Tabs.List>
            <Tabs.Panel value="general" pt="md">
              <Stack>
                <Switch label="Filtrable (recherche et canaux)" checked={filterable} onChange={(e) => setFilterable(e.currentTarget.checked)}
                  description={filterable !== detail.filterable ? 'Les produits des types qui portent cet attribut seront réindexés.' : undefined} />
                <RulesForm dataType={a.dataType} rules={rules} onChange={setRules} />
                {isList(a) && (
                  <Select label="Type de valeur" placeholder="Aucun : les valeurs ne portent pas de liens" clearable value={valueType} onChange={setValueType}
                    data={types.filter((t) => t.kind === 'value').map((t) => ({ value: t.code, label: labelOf(t, locale) }))}
                    description={valueType !== detail.valueType && detail.valueType
                      ? 'Les liens actuels des valeurs seront retirés à l’enregistrement.'
                      : 'Ses types de lien s’appliquent à chaque valeur de la liste (échantillon, pictogramme…).'} />
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="labels" pt="md">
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
            </Tabs.Panel>
            {isList(a) && <Tabs.Panel value="values" pt="md"><OptionsEditor attribute={code} valueType={detail.valueType} locale={locale} /></Tabs.Panel>}
          </Tabs>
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

type Rules = Schemas['Attribute']['rules']

/** Règles selon le type de données, comme dans l'ancien PIM. Elles valent pour les écritures suivantes. */
function RulesForm({ dataType, rules, onChange }: { dataType: Attribute['dataType']; rules: Rules; onChange: (r: Rules) => void }) {
  const num = (key: 'maxLength' | 'decimals' | 'min' | 'max', label: string, o: { min?: number; integer?: boolean } = {}) => (
    <NumberInput label={label} value={typeof rules[key] === 'number' ? rules[key] : ''} min={o.min} allowDecimal={!o.integer}
      decimalSeparator="," onChange={(v) => onChange({ ...rules, [key]: v === '' ? undefined : Number(v) })} />
  )
  const day = (key: 'min' | 'max', label: string) => (
    <TextInput type="date" label={label} value={typeof rules[key] === 'string' ? rules[key] : ''}
      onChange={(e) => onChange({ ...rules, [key]: e.currentTarget.value || undefined })} />
  )
  if (dataType === 'text') return <Group grow>{num('maxLength', 'Longueur maximale', { min: 1, integer: true })}</Group>
  if (dataType === 'number') return <Group grow>{num('min', 'Minimum')}{num('max', 'Maximum')}{num('decimals', 'Décimales', { min: 0, integer: true })}</Group>
  if (dataType === 'date') return <Group grow>{day('min', 'Au plus tôt')}{day('max', 'Au plus tard')}</Group>
  return <Text size="sm" c="dimmed">Pas de règle pour ce type de données{isList({ dataType }) ? ' : seules les valeurs de la liste sont acceptées' : ''}.</Text>
}

/** Valeurs d'une liste : code (fixe), libellé dans la langue choisie, ordre ; une valeur supprimée quitte les fiches. */
function OptionsEditor({ attribute, valueType, locale }: { attribute: string; valueType: string | null; locale: string }) {
  const queries = useQueryClient()
  const { data: options = [] } = useOptions(attribute)
  const linkTypes = useDocumentType(valueType).data?.linkTypes ?? []
  const [linking, setLinking] = useState<string | null>(null)
  const [form, setForm] = useState({ code: '', label: '' })
  const [filter, setFilter] = useState('')
  const reload = () => { queries.invalidateQueries({ queryKey: ['options', attribute] }); queries.invalidateQueries({ queryKey: ['purges'] }) }
  const add = useMutation({
    mutationFn: () => unwrap(api.POST('/attributes/{code}/options', { params: { path: { code: attribute } },
      body: { code: form.code.trim(), labels: form.label ? { [locale]: form.label } : {} } })),
    onSuccess: () => { reload(); setForm({ code: '', label: '' }) }, onError: fail
  })
  const patch = useMutation({
    mutationFn: (v: { option: string; labels?: Record<string, string>; position?: number }) =>
      unwrap(api.PATCH('/attributes/{code}/options/{option}', { params: { path: { code: attribute, option: v.option } }, body: { labels: v.labels, position: v.position } })),
    onSuccess: reload, onError: fail
  })
  const remove = useMutation({
    mutationFn: (option: string) => unwrap(api.DELETE('/attributes/{code}/options/{option}', { params: { path: { code: attribute, option } } })),
    onSuccess: reload, onError: fail
  })
  const q = filter.toLowerCase()
  const shown = options.map((o, i) => ({ o, i })).filter(({ o }) => !q || [o.code, ...Object.values(o.labels)].some((x) => x.toLowerCase().includes(q)))
  return (
    <Stack gap="xs">
      {options.length > 20 && <TextInput size="xs" placeholder="Chercher une valeur" leftSection={<IconSearch size={14} />} value={filter} onChange={(e) => setFilter(e.currentTarget.value)} />}
      <ScrollArea.Autosize mah={300}>
        <Table verticalSpacing={2}>
          <Table.Tbody>
            {shown.slice(0, 200).map(({ o, i }) => (
              <Table.Tr key={o.code}>
                <Table.Td w={130}><Text size="xs" ff="monospace">{o.code}</Text></Table.Td>
                <Table.Td>
                  <TextInput size="xs" defaultValue={o.labels[locale] ?? ''} placeholder={`Libellé (${locale})`} aria-label={`Libellé de ${o.code}`}
                    onBlur={(e) => e.currentTarget.value !== (o.labels[locale] ?? '') && patch.mutate({ option: o.code, labels: { ...o.labels, [locale]: e.currentTarget.value } })} />
                </Table.Td>
                <Table.Td w={linkTypes.length ? 150 : 120}>
                  <Group gap={2} wrap="nowrap" justify="flex-end">
                    {/* Description et liens de la valeur. */}
                    {linkTypes.length > 0 ? (
                      <Button size="compact-xs" variant="subtle" leftSection={<IconLink size={12} />} onClick={() => setLinking(o.code)} aria-label={`Détails de ${o.code}`}>
                        {Object.values(o.links).reduce((n, x) => n + x.length, 0)}
                      </Button>
                    ) : (
                      <ActionIcon size="sm" variant="subtle" color={o.descriptions[locale] ? 'blue' : 'gray'} onClick={() => setLinking(o.code)} aria-label={`Détails de ${o.code}`}>
                        <IconNotes size={12} />
                      </ActionIcon>
                    )}
                    <ActionIcon size="sm" variant="subtle" color="gray" disabled={i === 0} onClick={() => patch.mutate({ option: o.code, position: i })} aria-label={`Monter ${o.code}`}><IconArrowUp size={12} /></ActionIcon>
                    <ActionIcon size="sm" variant="subtle" color="gray" disabled={i === options.length - 1} onClick={() => patch.mutate({ option: o.code, position: i + 2 })} aria-label={`Descendre ${o.code}`}><IconArrowDown size={12} /></ActionIcon>
                    <ActionIcon size="sm" variant="subtle" color="red" aria-label={`Supprimer ${o.code}`}
                      onClick={() => confirm(`Supprimer la valeur « ${o.code} » ? Elle sera effacée des fiches qui la portent.`) && remove.mutate(o.code)}><IconX size={12} /></ActionIcon>
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </ScrollArea.Autosize>
      {shown.length > 200 && <Text size="xs" c="dimmed">{shown.length - 200} autres valeurs : affinez la recherche.</Text>}
      {!options.length && <Text size="sm" c="dimmed">Aucune valeur : ajoutez-en pour que l'attribut puisse être rempli.</Text>}
      {linking && (
        <OptionLinks attribute={attribute} option={options.find((o) => o.code === linking)!} linkTypes={linkTypes} locale={locale}
          onClose={() => setLinking(null)} onSaved={reload} />
      )}
      <Group align="flex-end" gap="xs">
        <TextInput size="xs" label="Nouvelle valeur (code)" value={form.code} onChange={(e) => setForm({ ...form, code: e.currentTarget.value })} />
        <TextInput size="xs" label={`Libellé (${locale})`} value={form.label} onChange={(e) => setForm({ ...form, label: e.currentTarget.value })} />
        <Button size="xs" disabled={!form.code.trim()} loading={add.isPending} onClick={() => add.mutate()}>Ajouter</Button>
      </Group>
    </Stack>
  )
}

/** Description (dans la langue choisie) et liens d'une valeur, selon les types de lien du type de valeur de l'attribut. */
function OptionLinks({ attribute, option, linkTypes, locale, onClose, onSaved }: {
  attribute: string; option: Schemas['Option']; linkTypes: Schemas['DocumentType']['linkTypes']; locale: string; onClose: () => void; onSaved: () => void
}) {
  const [edits, setEdits] = useState<Record<string, string[]>>({})
  const [description, setDescription] = useState(option.descriptions[locale] ?? '')
  const describedChanged = description !== (option.descriptions[locale] ?? '')
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/attributes/{code}/options/{option}', { params: { path: { code: attribute, option: option.code } }, body: {
      ...(Object.keys(edits).length ? { links: edits } : {}),
      // Les descriptions envoyées remplacent toutes les autres : celles des autres langues sont renvoyées telles quelles.
      ...(describedChanged ? { descriptions: { ...option.descriptions, [locale]: description } } : {})
    } })),
    onSuccess: () => { onSaved(); onClose(); notifications.show({ color: 'green', message: `Valeur « ${option.code} » enregistrée` }) },
    onError: fail
  })
  return (
    <Modal opened onClose={onClose} size="lg" title={<Text fw={600}>Valeur <Text span ff="monospace">{option.code}</Text></Text>}>
      <Stack>
        <Textarea label={`Description (${locale})`} autosize minRows={2} maxRows={6} value={description} onChange={(e) => setDescription(e.currentTarget.value)} />
        {linkTypes.length > 0 && (
          <LinksEditor linkTypes={linkTypes} stored={option.links} edits={edits} locale={locale}
            onChange={(type, codes) => setEdits({ ...edits, [type]: codes })} />
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Annuler</Button>
          <Button loading={save.isPending} disabled={!Object.keys(edits).length && !describedChanged} onClick={() => save.mutate()}>Enregistrer</Button>
        </Group>
      </Stack>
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
              description={`${t.code} · ${KIND_LABEL[t.kind]}${t.variantType ? ` (variantes ${t.variantType})` : ''} · ${t.attributes} attributs`} />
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

type Draft = { code: string; label: string; labels: Record<string, string> }
type GroupDraft = Draft & { parent: string | null }
type CompletenessDraft = Draft & { attributes: string[]; links: { type: string; minimum: number }[] }
type LinkTypeDraft = Draft & { target: 'product' | 'asset'; targetType: string | null; maxItems: number | null }

function TypeEditor({ code, locale, onDeleted }: { code: string; locale: string; onDeleted: () => void }) {
  const refresh = useRefresh()
  const type = useDocumentType(code)
  const { data: attributes = [] } = useAttributes()
  const [label, setLabel] = useState('')
  const [variantType, setVariantType] = useState<string | null>(null)
  const [list, setList] = useState<string[]>([])
  const [groupOf, setGroupOf] = useState<Record<string, string | null>>({})
  const [groups, setGroups] = useState<GroupDraft[]>([])
  const [completeness, setCompleteness] = useState<CompletenessDraft[]>([])
  const [linkTypes, setLinkTypes] = useState<LinkTypeDraft[]>([])
  const { data: allTypes = [] } = useDocumentTypes()
  const [adding, setAdding] = useState<string | null>(null)
  // Brouillon repris de l'API ; les libellés des autres langues sont gardés tels quels.
  const reset = () => {
    const d = type.data!
    setLabel(d.labels[locale] ?? '')
    setVariantType(d.variantType)
    setList(d.attributes.map((a) => a.code))
    setGroupOf(Object.fromEntries(d.attributes.map((a) => [a.code, a.group])))
    setGroups(d.groups.map((g) => ({ code: g.code, labels: g.labels, label: g.labels[locale] ?? '', parent: g.parent })))
    setCompleteness(d.completeness.map((c) => ({ code: c.code, labels: c.labels, label: c.labels[locale] ?? '', attributes: c.attributes, links: c.links })))
    setLinkTypes(d.linkTypes.map((l) => ({ code: l.code, labels: l.labels, label: l.labels[locale] ?? '', target: l.target, targetType: l.targetType, maxItems: l.maxItems })))
  }
  useEffect(() => { if (type.data) reset() }, [type.data, locale])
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
  const withLabel = (d: Draft) => ({ code: d.code, labels: { ...d.labels, [locale]: d.label } })
  const body = () => ({
    labels: { ...type.data!.labels, [locale]: label },
    ...(type.data!.kind === 'product' ? { variantType } : {}),
    groups: groups.map((g) => ({ ...withLabel(g), parent: g.parent })),
    // Un attribut dont le groupe n'est plus au niveau 3 (groupe supprimé ou déplacé) repart sans groupe.
    attributes: list.map((c) => ({ code: c, group: groupOf[c] && leafGroups(groups).has(groupOf[c]!) ? groupOf[c]! : null })),
    linkTypes: linkTypes.map((l) => ({ ...withLabel(l), target: l.target, targetType: l.target === 'product' ? l.targetType : null, maxItems: l.maxItems })),
    completeness: completeness.map((c) => ({
      ...withLabel(c), attributes: c.attributes.filter((a) => list.includes(a)),
      links: c.links.filter((x) => linkTypes.some((l) => l.code === x.type) && x.minimum > 0)
    }))
  })
  const original = () => {
    const d = type.data!
    return {
      labels: { ...d.labels, [locale]: d.labels[locale] ?? '' },
      ...(d.kind === 'product' ? { variantType: d.variantType } : {}),
      groups: d.groups.map((g) => ({ code: g.code, labels: { ...g.labels, [locale]: g.labels[locale] ?? '' }, parent: g.parent })),
      attributes: d.attributes.map((a) => ({ code: a.code, group: a.group })),
      linkTypes: d.linkTypes.map((l) => ({ code: l.code, labels: { ...l.labels, [locale]: l.labels[locale] ?? '' }, target: l.target, targetType: l.targetType, maxItems: l.maxItems })),
      completeness: d.completeness.map((c) => ({ code: c.code, labels: { ...c.labels, [locale]: c.labels[locale] ?? '' }, attributes: c.attributes, links: c.links }))
    }
  }
  const changed = !!type.data && JSON.stringify(body()) !== JSON.stringify(original())
  const options = useMemo(() => {
    const taken = new Set(list)
    return attributes.filter((a) => !taken.has(a.code)).map((a) => ({ value: a.code, label: labelOf(a, locale) === a.code ? a.code : `${labelOf(a, locale)} (${a.code})` }))
  }, [attributes, list, locale])
  const typeOptions = useMemo(() => list.map((c) => {
    const a = byCode.get(c)
    return { value: c, label: a && labelOf(a, locale) !== c ? `${labelOf(a, locale)} (${c})` : c }
  }), [list, byCode, locale])
  const tree = groupTree(groups)
  const groupName = (code: string) => { const g = groups.find((x) => x.code === code); return g?.label || code }
  const groupData = tree.filter((g) => g.depth === LEAF_DEPTH).map((g) => ({ value: g.code, label: g.path.map(groupName).join(' › ') }))
  const leaves = new Set(groupData.map((g) => g.value))
  const ungrouped = list.filter((c) => groupOf[c] && !leaves.has(groupOf[c]!))
  // Parents possibles : ni le groupe, ni ses descendants, et l'enfant doit rester à 3 niveaux au plus.
  const heightOf = (code: string): number => 1 + Math.max(0, ...groups.filter((x) => x.parent === code).map((x) => heightOf(x.code)))
  const parentsFor = (code: string) => tree
    .filter((p) => !p.path.includes(code) && p.depth + 1 + heightOf(code) <= 3)
    .map((p) => ({ value: p.code, label: p.path.map(groupName).join(' › ') }))
  /** Un groupe supprimé : ses sous-groupes remontent d'un niveau, ses attributs restent sans groupe. */
  const removeGroup = (code: string) => {
    const parent = groups.find((g) => g.code === code)?.parent ?? null
    setGroups(groups.filter((g) => g.code !== code).map((g) => (g.parent === code ? { ...g, parent } : g)))
  }

  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/document-types/{code}', { params: { path: { code } }, body: body() })),
    onSuccess: () => { refresh(); notifications.show({ color: 'green', message: 'Type enregistré' }) },
    onError: fail
  })
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/document-types/{code}', { params: { path: { code } } })),
    onSuccess: () => { refresh(); onDeleted(); notifications.show({ message: `Type « ${code} » supprimé` }) },
    onError: fail
  })
  const move = <T,>(items: T[], set: (x: T[]) => void, i: number, by: number) => {
    const next = [...items]
    const [x] = next.splice(i, 1)
    next.splice(i + by, 0, x!)
    set(next)
  }
  const submit = () => {
    if (removed.length && !confirm(`${removed.length} attribut(s) retiré(s) du type (${removed.slice(0, 5).join(', ')}${removed.length > 5 ? '…' : ''}) : leurs valeurs seront effacées des ${KIND_LABEL[type.data!.kind]} de ce type. Continuer ?`)) return
    save.mutate()
  }

  if (type.error) return <Alert color="red">{type.error.message}</Alert>
  if (!type.data) return null
  const isValueType = type.data.kind === 'value'
  // Un type de média porte des attributs et des groupes, pas (encore) de liens ni de complétudes.
  const isAssetType = type.data.kind === 'asset'
  return (
    <Card withBorder>
      <Stack>
        <Group justify="space-between">
          <Title order={4} ff="monospace">{code}</Title>
          <Badge variant="light">{KIND_LABEL[type.data.kind]}</Badge>
        </Group>
        <Group grow align="flex-end">
          <TextInput label={`Libellé (${locale})`} value={label} onChange={(e) => setLabel(e.currentTarget.value)} />
          {type.data.kind === 'product' && (
            <Select label="Variantes acceptées" placeholder="Aucune" clearable value={variantType} onChange={setVariantType}
              description="Type de variante des produits de ce type ; ne change plus une fois des variantes créées"
              data={allTypes.filter((t) => t.kind === 'variant').map((t) => ({ value: t.code, label: labelOf(t, locale) }))} />
          )}
        </Group>
        {/* Un type de valeur ne porte que des types de lien : chaque valeur des listes qui l'utilisent les reçoit. */}
        <Tabs key={type.data.kind} defaultValue={isValueType ? 'links' : 'attributes'}>
          <Tabs.List>
            {!isValueType && <Tabs.Tab value="attributes">Attributs ({list.length})</Tabs.Tab>}
            {!isValueType && <Tabs.Tab value="groups">Groupes ({groups.length})</Tabs.Tab>}
            {!isAssetType && <Tabs.Tab value="links">Liens ({linkTypes.length})</Tabs.Tab>}
            {!isValueType && !isAssetType && <Tabs.Tab value="completeness">Complétudes ({completeness.length})</Tabs.Tab>}
          </Tabs.List>
          <Tabs.Panel value="attributes" pt="md">
            <Stack>
              <Select label={`Attributs (${list.length} / 2 000)`} placeholder="Ajouter un attribut" searchable limit={100}
                data={options} value={adding} onChange={(v) => { if (v) { setList([...list, v]); setAdding(null) } }} />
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
                          <Table.Td w={170}>
                            {groupData.length > 0 && <Select size="xs" data={groupData} value={groupOf[c] ?? null} clearable placeholder="Sans groupe"
                              aria-label={`Groupe de ${c}`} onChange={(g) => setGroupOf({ ...groupOf, [c]: g })} />}
                          </Table.Td>
                          <Table.Td w={110}>
                            <Group gap={2} justify="flex-end" wrap="nowrap">
                              <ActionIcon variant="subtle" color="gray" disabled={i === 0} onClick={() => move(list, setList, i, -1)} aria-label={`Monter ${c}`}><IconArrowUp size={14} /></ActionIcon>
                              <ActionIcon variant="subtle" color="gray" disabled={i === list.length - 1} onClick={() => move(list, setList, i, 1)} aria-label={`Descendre ${c}`}><IconArrowDown size={14} /></ActionIcon>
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
              {ungrouped.length > 0 && <Text size="sm" c="orange">{ungrouped.length} attribut(s) ({ungrouped.slice(0, 5).join(', ')}{ungrouped.length > 5 ? '…' : ''}) dans un groupe qui n'est plus au niveau 3 : ils seront sans groupe à l'enregistrement.</Text>}
              {groups.length > 0 && !groupData.length && <Text size="sm" c="dimmed">Les attributs se rangent dans les groupes de niveau 3 (par exemple onglet › section › bloc) : créez-en dans l'onglet Groupes.</Text>}
            </Stack>
          </Tabs.Panel>
          <Tabs.Panel value="groups" pt="md">
            <Stack gap="xs">
              <Text size="sm" c="dimmed">Sections de la fiche, sur 3 niveaux (par exemple onglet › section › bloc). Comme dans l'ancien PIM, les attributs se rangent dans les groupes de niveau 3. Un groupe supprimé fait remonter ses sous-groupes ; les attributs qui ne sont plus au niveau 3 repartent sans groupe.</Text>
              {tree.map((g) => {
                const i = groups.findIndex((x) => x.code === g.code)
                return (
                <Group key={g.code} gap="xs" wrap="nowrap" pl={g.depth * 24}>
                  <Text size="xs" ff="monospace" w={130}>{g.code}</Text>
                  <TextInput size="xs" style={{ flex: 1 }} value={g.label} placeholder={`Libellé (${locale})`} aria-label={`Libellé du groupe ${g.code}`}
                    onChange={(e) => setGroups(groups.map((x) => (x.code === g.code ? { ...x, label: e.currentTarget.value } : x)))} />
                  <Select size="xs" w={200} data={parentsFor(g.code)} value={g.parent} clearable placeholder="Sous le type" aria-label={`Parent du groupe ${g.code}`}
                    onChange={(parent) => setGroups(groups.map((x) => (x.code === g.code ? { ...x, parent } : x)))} />
                  <ActionIcon variant="subtle" color="gray" disabled={i === 0} onClick={() => move(groups, setGroups, i, -1)} aria-label={`Monter le groupe ${g.code}`}><IconArrowUp size={14} /></ActionIcon>
                  <ActionIcon variant="subtle" color="gray" disabled={i === groups.length - 1} onClick={() => move(groups, setGroups, i, 1)} aria-label={`Descendre le groupe ${g.code}`}><IconArrowDown size={14} /></ActionIcon>
                  <ActionIcon variant="subtle" color="red" onClick={() => removeGroup(g.code)} aria-label={`Supprimer le groupe ${g.code}`}><IconX size={14} /></ActionIcon>
                </Group>
                )
              })}
              <NewItem what="groupe" taken={groups.map((g) => g.code)} locale={locale}
                onAdd={(d) => setGroups([...groups, { ...d, labels: {}, parent: null }])} />
            </Stack>
          </Tabs.Panel>
          <Tabs.Panel value="links" pt="md">
            <Stack gap="xs">
              <Text size="sm" c="dimmed">{isValueType
                ? "Liens de chaque valeur des listes qui utilisent ce type de valeur (échantillon, pictogramme, produits associés…). Un type de lien supprimé retire ses liens des valeurs."
                : "Liens des fiches de ce type : vers des produits (d'un type, ou de tous) ou vers des médias. Un type de lien supprimé retire ses liens des fiches."}</Text>
              {linkTypes.map((l) => (
                <Group key={l.code} gap="xs" wrap="nowrap">
                  <Text size="xs" ff="monospace" w={110}>{l.code}</Text>
                  <TextInput size="xs" style={{ flex: 1 }} value={l.label} placeholder={`Libellé (${locale})`} aria-label={`Libellé du lien ${l.code}`}
                    onChange={(e) => setLinkTypes(linkTypes.map((x) => (x.code === l.code ? { ...x, label: e.currentTarget.value } : x)))} />
                  <Select size="xs" w={120} allowDeselect={false} value={l.target} aria-label={`Cible du lien ${l.code}`}
                    data={[{ value: 'asset', label: 'Médias' }, { value: 'product', label: 'Produits' }]}
                    onChange={(v) => v && setLinkTypes(linkTypes.map((x) => (x.code === l.code ? { ...x, target: v as 'product' | 'asset' } : x)))} />
                  <Select size="xs" w={150} clearable placeholder="Tous les types" disabled={l.target !== 'product'} value={l.targetType} aria-label={`Type cible du lien ${l.code}`}
                    data={allTypes.filter((t) => t.kind === 'product' || t.kind === 'variant').map((t) => ({ value: t.code, label: `${labelOf(t, locale)}${t.kind === 'variant' ? ' (variantes)' : ''}` }))}
                    onChange={(v) => setLinkTypes(linkTypes.map((x) => (x.code === l.code ? { ...x, targetType: v } : x)))} />
                  <NumberInput size="xs" w={90} min={1} placeholder="max" value={l.maxItems ?? ''} aria-label={`Maximum de liens ${l.code}`}
                    onChange={(v) => setLinkTypes(linkTypes.map((x) => (x.code === l.code ? { ...x, maxItems: v === '' ? null : Number(v) } : x)))} />
                  <ActionIcon variant="subtle" color="red" onClick={() => setLinkTypes(linkTypes.filter((x) => x.code !== l.code))} aria-label={`Supprimer le lien ${l.code}`}><IconX size={14} /></ActionIcon>
                </Group>
              ))}
              <NewItem what="lien" taken={linkTypes.map((l) => l.code)} locale={locale}
                onAdd={(d) => setLinkTypes([...linkTypes, { ...d, labels: {}, target: 'asset', targetType: null, maxItems: null }])} />
            </Stack>
          </Tabs.Panel>
          <Tabs.Panel value="completeness" pt="md">
            <Stack gap="sm">
              <Text size="sm" c="dimmed">Chaque complétude liste les attributs à remplir ; un produit reçoit un taux par langue, filtrable dans la recherche.</Text>
              {completeness.map((c) => (
                <Card key={c.code} withBorder p="sm">
                  <Group gap="xs" wrap="nowrap" mb="xs">
                    <Text size="xs" ff="monospace" w={130}>{c.code}</Text>
                    <TextInput size="xs" style={{ flex: 1 }} value={c.label} placeholder={`Libellé (${locale})`} aria-label={`Libellé de la complétude ${c.code}`}
                      onChange={(e) => setCompleteness(completeness.map((x) => (x.code === c.code ? { ...x, label: e.currentTarget.value } : x)))} />
                    <ActionIcon variant="subtle" color="red" onClick={() => setCompleteness(completeness.filter((x) => x.code !== c.code))} aria-label={`Supprimer la complétude ${c.code}`}><IconX size={14} /></ActionIcon>
                  </Group>
                  <MultiSelect size="xs" searchable limit={100} data={typeOptions} value={c.attributes.filter((a) => list.includes(a))}
                    placeholder="Attributs à remplir" aria-label={`Attributs de la complétude ${c.code}`}
                    onChange={(v) => setCompleteness(completeness.map((x) => (x.code === c.code ? { ...x, attributes: v } : x)))} />
                  {linkTypes.length > 0 && (
                    <Group gap="sm" mt="xs">
                      <Text size="xs" c="dimmed">Liens requis :</Text>
                      {linkTypes.map((l) => (
                        <NumberInput key={l.code} size="xs" w={150} min={0} label={l.label || l.code} aria-label={`Minimum de liens ${l.code} pour ${c.code}`}
                          value={c.links.find((x) => x.type === l.code)?.minimum ?? 0}
                          onChange={(v) => setCompleteness(completeness.map((x) => x.code !== c.code ? x : {
                            ...x, links: [...x.links.filter((y) => y.type !== l.code), ...(Number(v) > 0 ? [{ type: l.code, minimum: Number(v) }] : [])]
                          }))} />
                      ))}
                    </Group>
                  )}
                </Card>
              ))}
              <NewItem what="complétude" taken={completeness.map((c) => c.code)} locale={locale}
                onAdd={(d) => setCompleteness([...completeness, { ...d, labels: {}, attributes: [], links: [] }])} />
            </Stack>
          </Tabs.Panel>
        </Tabs>
        <Group justify="space-between">
          <Button color="red" variant="subtle" loading={remove.isPending}
            onClick={() => confirm(`Supprimer le type « ${code} » ? ${isValueType ? 'Aucune liste ne doit l’utiliser.' : 'Il ne doit porter aucun produit ni nœud.'}`) && remove.mutate()}>Supprimer</Button>
          <Group>
            <Button variant="default" disabled={!changed} onClick={reset}>Annuler</Button>
            <Button loading={save.isPending} disabled={!changed} onClick={submit}>Enregistrer</Button>
          </Group>
        </Group>
      </Stack>
    </Card>
  )
}

/** Ajout d'un groupe ou d'une complétude au brouillon (enregistré avec le type). */
function NewItem({ what, taken, locale, onAdd }: { what: 'groupe' | 'complétude' | 'lien'; taken: string[]; locale: string; onAdd: (d: { code: string; label: string }) => void }) {
  const [code, setCode] = useState('')
  const [label, setLabel] = useState('')
  const valid = /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(code) && !taken.includes(code)
  return (
    <Group align="flex-end" gap="xs">
      <TextInput size="xs" label={`${what === 'groupe' ? 'Nouveau groupe' : what === 'lien' ? 'Nouveau type de lien' : 'Nouvelle complétude'} (code)`} value={code} onChange={(e) => setCode(e.currentTarget.value)}
        error={code && !valid ? (taken.includes(code) ? 'déjà pris' : 'lettres, chiffres et _') : undefined} />
      <TextInput size="xs" label={`Libellé (${locale})`} value={label} onChange={(e) => setLabel(e.currentTarget.value)} />
      <Button size="xs" variant="light" disabled={!valid} onClick={() => { onAdd({ code, label }); setCode(''); setLabel('') }}>Ajouter</Button>
    </Group>
  )
}

function NewType({ opened, locale, onClose, onCreated }: { opened: boolean; locale: string; onClose: () => void; onCreated: (code: string) => void }) {
  const refresh = useRefresh()
  const [form, setForm] = useState({ code: '', label: '', kind: 'product' as 'product' | 'category' | 'variant' | 'value' | 'asset' })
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
          data={[{ value: 'product', label: 'Produits' }, { value: 'variant', label: 'Variantes de produits' }, { value: 'category', label: "Nœuds de l'arborescence" }, { value: 'value', label: 'Valeurs de liste (liens seulement)' }, { value: 'asset', label: 'Médias' }]} />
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
