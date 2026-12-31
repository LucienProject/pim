import { Alert, Anchor, Badge, Button, Card, Grid, Group, Modal, NumberInput, Select, Stack, Switch, Text, TextInput, Title, Tree, useTree, type TreeNodeData } from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { api, unwrap, type Category } from '../api/client'
import { categoryLabel, useCategories, useDocumentType, useDocumentTypes, useLocales } from '../api/model'
import { AttributeEditor, toPatch, type Edits } from '../components/AttributeEditor'
import { CategorySelect } from '../components/CategorySelect'
import { LinksEditor } from '../components/LinksEditor'
import { useMe } from '../session'

/** Liste à plat -> arbre, enfants triés par position puis code. */
function toTree(list: Category[]): TreeNodeData[] {
  const children = new Map<string | null, Category[]>()
  for (const c of list) (children.get(c.parent) ?? children.set(c.parent, []).get(c.parent)!).push(c)
  const build = (parent: string | null): TreeNodeData[] => (children.get(parent) ?? [])
    .sort((a, b) => a.position - b.position || a.code.localeCompare(b.code))
    .map((c) => ({ value: c.code, label: categoryLabel(c), children: build(c.code) }))
  return build(null)
}

export function Categories() {
  const admin = useMe().role === 'admin'
  const { data: categories = [], error } = useCategories()
  const tree = useTree()
  const data = useMemo(() => toTree(categories), [categories])
  const [selected, setSelected] = useState<string | null>(null)
  const [adding, add] = useDisclosure(false)
  useEffect(() => { if (data[0] && !tree.expandedState[data[0].value]) tree.expand(data[0].value) }, [data])

  if (error) return <Alert color="red">{error.message}</Alert>
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Arborescence interne</Title>
        {admin && <Button onClick={add.open}>Nouveau nœud</Button>}
      </Group>
      <Grid>
        <Grid.Col span={{ base: 12, md: 5 }}>
          <Card withBorder mah="75vh" style={{ overflow: 'auto' }}>
            <Tree data={data} tree={tree} levelOffset={18} renderNode={({ node, expanded, hasChildren, elementProps }) => (
              <Group gap={4} {...elementProps} onClick={(e) => { elementProps.onClick(e); setSelected(node.value) }}
                bg={selected === node.value ? 'indigo.0' : undefined} py={2} pr={4} style={{ ...elementProps.style, borderRadius: 4 }}>
                {/* pas de padding à gauche : Mantine y place le décalage de chaque niveau */}
                {hasChildren ? (expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />) : <span style={{ width: 14 }} />}
                <Text size="sm">{node.label}</Text>
                <Text size="xs" c="dimmed" ff="monospace">{node.value}</Text>
              </Group>
            )} />
          </Card>
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 7 }}>
          {selected ? <NodePanel key={selected} code={selected} onDeleted={() => setSelected(null)} />
            : <Text c="dimmed">Choisissez un nœud dans l'arbre.</Text>}
        </Grid.Col>
      </Grid>
      <NewNode opened={adding} parent={selected} onClose={add.close} onCreated={setSelected} />
    </Stack>
  )
}

function NodePanel({ code, onDeleted }: { code: string; onDeleted: () => void }) {
  const admin = useMe().role === 'admin'
  const queries = useQueryClient()
  const node = useQuery({ queryKey: ['category', code], queryFn: () => unwrap(api.GET('/categories/{code}', { params: { path: { code } } })) })
  const { data: types = [] } = useDocumentTypes()
  const { data: locales = [] } = useLocales()
  const [form, setForm] = useState<{ label: string; position: number; active: boolean; type: string | null; parent: string | null } | null>(null)
  const [edits, setEdits] = useState<Edits>({})
  const [linkEdits, setLinkEdits] = useState<Record<string, string[]>>({})
  const [locale, setLocale] = useState('fr_FR')
  const type = useDocumentType(form?.type ?? node.data?.type)
  useEffect(() => {
    if (node.data) setForm({ label: node.data.labels.fr_FR ?? '', position: node.data.position, active: node.data.active, type: node.data.type, parent: node.data.parent })
  }, [node.data])

  const refresh = (c: Category) => {
    queries.setQueryData(['category', code], c)
    queries.invalidateQueries({ queryKey: ['categories'] })
  }
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/categories/{code}', { params: { path: { code } }, body: {
      labels: { ...node.data!.labels, fr_FR: form!.label }, position: form!.position, active: form!.active, type: form!.type, parent: form!.parent,
      ...(type.data ? toPatch(type.data.attributes, edits) : {}),
      // Les liens ne valent que pour le type actuel du nœud : changer de type les retire.
      ...(Object.keys(linkEdits).length && form!.type === node.data!.type ? { links: linkEdits } : {})
    } })),
    onSuccess: (c) => { refresh(c); setEdits({}); setLinkEdits({}); notifications.show({ color: 'green', message: 'Nœud enregistré' }) },
    onError: (e) => notifications.show({ color: 'red', message: e.message, autoClose: false })
  })
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/categories/{code}', { params: { path: { code } } })),
    onSuccess: () => { queries.invalidateQueries({ queryKey: ['categories'] }); onDeleted(); notifications.show({ message: `Nœud « ${code} » supprimé` }) },
    onError: (e) => notifications.show({ color: 'red', message: e.message })
  })

  if (node.error) return <Alert color="red">{node.error.message}</Alert>
  if (!node.data || !form) return null
  return (
    <Stack>
      <Card withBorder>
        <Stack gap="sm">
          <Group justify="space-between">
            <div>
              <Title order={4} ff="monospace">{code}</Title>
              <Text size="sm" c="dimmed">{node.data.path}</Text>
            </div>
            <Anchor component={Link} to={`/products?category=${encodeURIComponent(code)}`} size="sm">Voir les produits →</Anchor>
          </Group>
          <TextInput label="Libellé (fr_FR)" value={form.label} onChange={(e) => setForm({ ...form, label: e.currentTarget.value })} />
          <Group grow>
            <CategorySelect label="Parent" placeholder="Racine" value={form.parent} exclude={code}
              onChange={(parent) => setForm({ ...form, parent })} />
            <NumberInput label="Position" value={form.position} onChange={(v) => setForm({ ...form, position: Number(v) || 0 })} />
          </Group>
          <Group grow align="flex-end">
            <Select label="Type du nœud" placeholder="Sans attributs" clearable value={form.type} onChange={(t) => setForm({ ...form, type: t })}
              data={types.filter((t) => t.kind === 'category').map((t) => t.code)} />
            <Switch label="Actif" checked={form.active} onChange={(e) => setForm({ ...form, active: e.currentTarget.checked })} mb={8} />
          </Group>
          {admin && <Group justify="space-between" mt="xs">
            <Button color="red" variant="subtle" loading={remove.isPending}
              onClick={() => confirm(`Supprimer le nœud « ${code} » ? Il doit être vide (ni enfant, ni produit).`) && remove.mutate()}>Supprimer</Button>
            <Button loading={save.isPending} onClick={() => save.mutate()}>Enregistrer</Button>
          </Group>}
        </Stack>
      </Card>
      {type.data && (
        <Card withBorder>
          <Group justify="space-between" mb="sm">
            <Text fw={600}>Attributs du nœud <Badge variant="light" ml={4}>{type.data.code}</Badge></Text>
            <Select size="xs" w={140} value={locale} onChange={(v) => v && setLocale(v)} allowDeselect={false} data={locales.map((l) => l.code)} aria-label="Langue" />
          </Group>
          <AttributeEditor attributes={type.data.attributes} groups={type.data.groups} readOnly={!admin} stored={{ values: node.data.values ?? {}, translations: node.data.translations ?? {} }}
            edits={edits} locale={locale} onEdit={(key, v) => setEdits((e) => ({ ...e, [key]: v }))} />
        </Card>
      )}
      {type.data && type.data.linkTypes.length > 0 && form.type === node.data.type && (
        <Card withBorder>
          <Text fw={600} mb="sm">Liens du nœud</Text>
          <LinksEditor linkTypes={type.data.linkTypes} stored={node.data.links ?? {}} edits={linkEdits} locale={locale} readOnly={!admin}
            onChange={(t, codes) => setLinkEdits((e) => {
              const next = { ...e, [t]: codes }
              if ((node.data!.links?.[t] ?? []).join() === codes.join()) delete next[t]
              return next
            })} />
        </Card>
      )}
      <Text size="xs" c="dimmed">Un nœud qui contient des produits ne peut pas recevoir de sous-nœud ; seules les feuilles reçoivent des produits.</Text>
    </Stack>
  )
}

function NewNode({ opened, parent, onClose, onCreated }: { opened: boolean; parent: string | null; onClose: () => void; onCreated: (code: string) => void }) {
  const queries = useQueryClient()
  const [code, setCode] = useState('')
  const [label, setLabel] = useState('')
  const [under, setUnder] = useState<string | null>(parent)
  useEffect(() => { if (opened) { setUnder(parent); setCode(''); setLabel('') } }, [opened])
  const create = useMutation({
    mutationFn: () => unwrap(api.POST('/categories', { body: { code, parent: under, labels: label ? { fr_FR: label } : {} } })),
    onSuccess: (c) => { queries.invalidateQueries({ queryKey: ['categories'] }); onCreated(c.code); onClose() },
    onError: (e) => notifications.show({ color: 'red', message: e.message, autoClose: false })
  })
  return (
    <Modal opened={opened} onClose={onClose} title="Nouveau nœud">
      <Stack component="form" onSubmit={(e) => { e.preventDefault(); create.mutate() }}>
        <TextInput label="Code" description="Lettres, chiffres, _ et -" required value={code} onChange={(e) => setCode(e.currentTarget.value)} data-autofocus />
        <TextInput label="Libellé (fr_FR)" value={label} onChange={(e) => setLabel(e.currentTarget.value)} />
        <CategorySelect label="Parent" placeholder="Racine" value={under} onChange={setUnder} />
        <Button type="submit" loading={create.isPending}>Créer</Button>
      </Stack>
    </Modal>
  )
}
