import { ActionIcon, Alert, Anchor, Badge, Button, Card, Group, Modal, NumberInput, ScrollArea, Select, Stack, Switch, Table, Text, TextInput, Title, Tooltip, Tree, useTree, type TreeNodeData } from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import { IconCaretDownFilled, IconCaretRightFilled, IconChevronLeft, IconChevronRight, IconEye, IconFolderFilled, IconPencil, IconPlus, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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
  const [editing, edit] = useDisclosure(false)
  const [panel, setPanel] = useState(true)
  useEffect(() => { if (data[0] && !tree.expandedState[data[0].value]) tree.expand(data[0].value) }, [data])
  const queries = useQueryClient()
  const current = categories.find((c) => c.code === selected) ?? null
  // Nœud affiché : celui choisi, sinon la racine (comme le PIM Quable, qui ouvre l'arbre sur sa racine).
  const children = categories.filter((c) => c.parent === (current?.code ?? null))
    .sort((a, b) => a.position - b.position || a.code.localeCompare(b.code))
  const remove = useMutation({
    mutationFn: (code: string) => unwrap(api.DELETE('/categories/{code}', { params: { path: { code } } })),
    onSuccess: (_, code) => { queries.invalidateQueries({ queryKey: ['categories'] }); setSelected(null); notifications.show({ message: `Nœud « ${code} » supprimé` }) },
    onError: (e) => notifications.show({ color: 'red', message: e.message })
  })

  if (error) return <Alert color="red">{error.message}</Alert>
  return (
    <Group align="stretch" gap="lg" wrap="nowrap" className="q-tree-page">
      {/* Arbre, dans un panneau qui se replie (flèche), comme dans le PIM Quable. */}
      {panel ? (
        <Card withBorder radius="sm" p={0} className="q-tree-panel">
          <Group justify="space-between" px="md" py="md" wrap="nowrap">
            <Title order={2} size={20}>Arborescence</Title>
            <ActionIcon variant="subtle" color="gray" onClick={() => setPanel(false)} aria-label="Replier l'arbre"><IconChevronLeft size={18} /></ActionIcon>
          </Group>
          <ScrollArea.Autosize mah="calc(100vh - 190px)" px={8} pb={8}>
            <Tree data={data} tree={tree} levelOffset={22} renderNode={({ node, expanded, hasChildren, elementProps }) => (
              <div {...elementProps} className={`${elementProps.className} q-tree-node`} data-selected={selected === node.value || undefined}
                onClick={(e) => { elementProps.onClick(e); setSelected(node.value) }}>
                <span className="q-tree-node__caret">{hasChildren && (expanded ? <IconCaretDownFilled size={14} /> : <IconCaretRightFilled size={14} />)}</span>
                <IconFolderFilled size={18} className={hasChildren ? 'q-tree-node__folder' : 'q-tree-node__leaf'} />
                <span className="q-tree-node__title">{node.label}</span>
              </div>
            )} />
          </ScrollArea.Autosize>
        </Card>
      ) : (
        <Tooltip label="Déplier l'arbre" position="right">
          <ActionIcon variant="default" size="lg" onClick={() => setPanel(true)} aria-label="Déplier l'arbre"><IconChevronRight size={18} /></ActionIcon>
        </Tooltip>
      )}
      <Stack style={{ flex: 1, minWidth: 0 }} gap="md">
        <Group justify="space-between" wrap="nowrap" mih={36}>
          <Group gap="xs" wrap="nowrap">
            <Title order={2}>{current ? categoryLabel(current) : 'Arborescence interne'}</Title>
            {current && admin && (
              <>
                <ActionIcon variant="subtle" color="gray" onClick={edit.open} aria-label="Modifier le nœud"><IconPencil size={18} /></ActionIcon>
                <ActionIcon variant="subtle" color="red" loading={remove.isPending} aria-label="Supprimer le nœud"
                  onClick={() => confirm(`Supprimer le nœud « ${current.code} » ? Il doit être vide (ni enfant, ni produit).`) && remove.mutate(current.code)}><IconTrash size={18} /></ActionIcon>
              </>
            )}
            {current && !admin && <ActionIcon variant="subtle" color="gray" onClick={edit.open} aria-label="Voir le nœud"><IconEye size={18} /></ActionIcon>}
          </Group>
          <Group gap="md" wrap="nowrap">
            {current && <Text size="sm" c="dimmed" className="q-breadcrumb">{current.path.split('/').join(' / ')}</Text>}
            {admin && <Button leftSection={<IconPlus size={14} />} onClick={add.open}>Nouveau nœud</Button>}
          </Group>
        </Group>
        {/* Un nœud parent liste ses sous-nœuds ; une feuille, ses produits. */}
        {!current || children.length ? (
          <Card withBorder radius="sm" p={0}>
            <Table highlightOnHover verticalSpacing="md" className="q-table-flat">
              <Table.Thead><Table.Tr><Table.Th>Nom</Table.Th><Table.Th>Code</Table.Th><Table.Th w={200}>Nombre de produits</Table.Th></Table.Tr></Table.Thead>
              <Table.Tbody>
                {children.map((c) => (
                  <Table.Tr key={c.code} onClick={() => { setSelected(c.code); if (c.parent) tree.expand(c.parent) }} style={{ cursor: 'pointer' }}>
                    <Table.Td fw={500}>{categoryLabel(c)}</Table.Td>
                    <Table.Td><Text size="xs" ff="monospace" c="dimmed">{c.code}</Text></Table.Td>
                    <Table.Td><ProductCount code={c.code} /></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            <Group className="q-table-footer"><Text size="md">{children.length} {children.length > 1 ? 'nœuds' : 'nœud'}</Text></Group>
          </Card>
        ) : <NodeProducts code={current.code} />}
      </Stack>
      <NewNode opened={adding} parent={selected} onClose={add.close} onCreated={setSelected} />
      <Modal opened={editing && !!current} onClose={edit.close} size="xl" title={<Text fw={600}>{current ? categoryLabel(current) : ''}</Text>}>
        {current && <NodePanel key={current.code} code={current.code} onDeleted={() => { edit.close(); setSelected(null) }} />}
      </Modal>
    </Group>
  )
}

/** Nombre de produits d'un nœud, sous-nœuds compris (la recherche le compte). */
function ProductCount({ code }: { code: string }) {
  const r = useQuery({ queryKey: ['category-count', code], staleTime: 30_000,
    queryFn: () => unwrap(api.POST('/products/search', { body: { filter: { category: code }, size: 1 } })) })
  return <Text size="md">{r.data ? r.data.total.toLocaleString('fr-FR') : '…'}</Text>
}

/** Produits d'une feuille, par pages de 50. */
function NodeProducts({ code }: { code: string }) {
  const results = useInfiniteQuery({
    queryKey: ['category-products', code],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => unwrap(api.POST('/products/search', { body: { filter: { category: code }, size: 50, ...(pageParam ? { after: pageParam } : {}) } })),
    getNextPageParam: (last) => last.next ?? undefined
  })
  const items = results.data?.pages.flatMap((p) => p.items) ?? []
  const total = results.data?.pages[0]?.total ?? 0
  return (
    <Card withBorder radius="sm" p={0}>
      <Table highlightOnHover verticalSpacing="md" className="q-table-flat">
        <Table.Thead><Table.Tr><Table.Th>Code</Table.Th><Table.Th w={160}>Version</Table.Th></Table.Tr></Table.Thead>
        <Table.Tbody>
          {items.map((p) => (
            <Table.Tr key={p.code}>
              <Table.Td><Anchor component={Link} to={`/products/${encodeURIComponent(p.code)}`} ff="monospace" size="sm">{p.code}</Anchor></Table.Td>
              <Table.Td>{p.version}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {!items.length && !results.isPending && <Text c="dimmed" ta="center" py="xl">Aucun produit dans ce nœud</Text>}
      <Group className="q-table-footer" justify="space-between">
        <Text size="md">{total.toLocaleString('fr-FR')} {total > 1 ? 'produits' : 'produit'}</Text>
        {results.hasNextPage && <Button variant="light" loading={results.isFetchingNextPage} onClick={() => results.fetchNextPage()}>Afficher plus</Button>}
      </Group>
    </Card>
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
