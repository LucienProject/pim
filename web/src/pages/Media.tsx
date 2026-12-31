import { ActionIcon, Alert, Anchor, Badge, Button, Card, Center, Grid, Group, Image, Loader, Menu, Modal, NavLink, ScrollArea, SegmentedControl, Select, SimpleGrid, Stack, Table, TagsInput, Text, TextInput, Title, Tooltip } from '@mantine/core'
import { Dropzone } from '@mantine/dropzone'
import { notifications } from '@mantine/notifications'
import { IconFile, IconFolder, IconPlus, IconSearch, IconTrash, IconUpload } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { api, download, raw, unwrap, type Schemas, type Value } from '../api/client'
import { labelOf, useDocumentType, useDocumentTypes, useLocales } from '../api/model'
import { AttributeEditor, toPatch, type Edits } from '../components/AttributeEditor'
import { LinksEditor } from '../components/LinksEditor'
import { ValueInput } from '../components/ValueInput'
import { useMe } from '../session'

export type Asset = Schemas['Asset']
const fail = (e: Error) => notifications.show({ color: 'red', message: e.message, autoClose: false })
export const humanSize = (n: number) => n < 1024 ? `${n} o` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} Ko` : `${(n / 1024 ** 2).toFixed(1)} Mo`

/**
 * Filtres de la médiathèque : nœud de l'arbre des médias (« - » = non rangés), étiquettes, type (« - » = sans type),
 * et valeurs d'attributs (même syntaxe que la recherche des produits).
 */
export type AssetFilters = { folder?: string | null; tags?: string[]; type?: string | null; filter?: Schemas['Filter'] }

/** Critères de la liste, communs à la recherche et à l'export. */
const criteria = (search: string, f: AssetFilters) => ({
  ...(search ? { search } : {}), ...(f.folder ? { folder: f.folder } : {}), ...(f.tags?.length ? { tags: f.tags } : {}), ...(f.type ? { type: f.type } : {})
})

/** Médias par pages, avec recherche et filtres ; relus tant que des vignettes sont en cours de fabrication. */
export function useAssets(search: string, filters: AssetFilters = {}) {
  const body = { ...criteria(search, filters), ...(filters.filter ? { filter: filters.filter } : {}) }
  return useInfiniteQuery({
    queryKey: ['media', body],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => unwrap(api.POST('/media/search', { body: { limit: 60, ...body, ...(pageParam ? { after: pageParam } : {}) } })),
    getNextPageParam: (last) => last.next ?? undefined,
    refetchInterval: (q) => (q.state.data?.pages.some((p) => p.items.some((a) => a.status === 'processing')) ? 1500 : false)
  })
}

/** Envoie des fichiers à la médiathèque, un par un, éventuellement dans un nœud de l'arbre des médias ; rend les médias créés. */
export function useUpload(onDone?: (assets: Asset[]) => void, folder?: string | null) {
  const queries = useQueryClient()
  return useMutation({
    mutationFn: async (files: File[]) => {
      const created: Asset[] = []
      for (const file of files) {
        const into = folder && folder !== '-' ? `&folder=${encodeURIComponent(folder)}` : ''
        const r = await raw(`/media?name=${encodeURIComponent(file.name)}${into}`, { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } })
        created.push(await r.json())
      }
      return created
    },
    onSuccess: (assets) => {
      queries.invalidateQueries({ queryKey: ['media'] })
      queries.invalidateQueries({ queryKey: ['media-folders'] })
      notifications.show({ color: 'green', message: `${assets.length} fichier(s) ajouté(s)` })
      onDone?.(assets)
    },
    onError: fail
  })
}

/** Vignette d'un média ; une icône et l'extension pour ce qui n'est pas une image. */
export function Thumb({ asset, size = 120 }: { asset: Pick<Asset, 'thumbnail' | 'status' | 'fileName' | 'code'>; size?: number }) {
  if (asset.thumbnail) return <Image src={asset.thumbnail} alt={asset.code} h={size} w={size} fit="contain" radius="sm" bg="gray.0" />
  return (
    <Center h={size} w={size} bg="gray.1" style={{ borderRadius: 4 }}>
      {asset.status === 'processing' ? <Loader size="sm" /> : (
        <Stack gap={2} align="center">
          <IconFile size={size / 3} stroke={1.2} />
          <Text size="xs" c="dimmed">{asset.fileName.split('.').pop()?.toUpperCase()}</Text>
        </Stack>
      )}
    </Center>
  )
}

export const useFolders = () => useQuery({ queryKey: ['media-folders'], queryFn: () => unwrap(api.GET('/media-folders')) })

export function MediaLibrary() {
  const me = useMe()
  const [search, setSearch] = useState('')
  const [folder, setFolder] = useState<string | null>(null)
  const [tags, setTags] = useState<string[]>([])
  const [type, setType] = useState<string | null>(null)
  const [valueFilter, setValueFilter] = useState<{ attribute: string | null; value: Value | null; filled: boolean }>({ attribute: null, value: null, filled: false })
  const [open, setOpen] = useState<string | null>(null)
  const { data: types = [] } = useDocumentTypes()
  const assetTypeDetails = useQueries({ queries: types.filter((t) => t.kind === 'asset').map((t) => ({
    queryKey: ['document-type', t.code], staleTime: 5 * 60_000, queryFn: () => unwrap(api.GET('/document-types/{code}', { params: { path: { code: t.code } } }))
  })) })
  // Attributs des types de média : ceux sur lesquels filtrer.
  const mediaAttributes = [...new Map(assetTypeDetails.flatMap((q) => q.data?.attributes ?? []).map((a) => [a.code, a])).values()]
  const filterAttribute = mediaAttributes.find((a) => a.code === valueFilter.attribute)
  const filter = filterAttribute && (valueFilter.filled
    ? { attr: filterAttribute.code, op: 'exists' as const }
    : valueFilter.value !== null && valueFilter.value !== '' ? { attr: filterAttribute.code, op: 'eq' as const, value: Array.isArray(valueFilter.value) ? valueFilter.value[0]! : valueFilter.value } : undefined)
  const assets = useAssets(search, { folder, tags, type, filter })
  const exportAs = (format: 'csv' | 'xlsx') => {
    const q = new URLSearchParams({
      format, ...Object.fromEntries(Object.entries(criteria(search, { folder, tags, type })).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : String(v)])),
      ...(filter ? { filter: JSON.stringify(filter) } : {})
    })
    download(`/media/export?${q}`, `medias.${format}`).catch(fail)
  }
  const upload = useUpload(undefined, folder)
  const items = assets.data?.pages.flatMap((p) => p.items) ?? []
  const assetTypes = types.filter((t) => t.kind === 'asset')
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Médias</Title>
        <Group>
          <TextInput placeholder="Chercher par nom, code, fichier ou étiquette" leftSection={<IconSearch size={16} />} w={340} value={search}
            onChange={(e) => setSearch(e.currentTarget.value)} />
          {/* Les médias affichés, au format de leur import (Imports › Médias). */}
          <Menu>
            <Menu.Target><Button variant="default">Exporter</Button></Menu.Target>
            <Menu.Dropdown>
              <Menu.Item onClick={() => exportAs('csv')}>CSV</Menu.Item>
              <Menu.Item onClick={() => exportAs('xlsx')}>Excel</Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Group>
      </Group>
      <Grid>
        <Grid.Col span={{ base: 12, md: 3 }}>
          <Folders selected={folder} onSelect={setFolder} admin={me.role === 'admin'} />
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 9 }}>
          <Stack>
            <Group grow align="flex-end">
              <TagsInput label="Étiquettes" placeholder="Toutes requises" value={tags} onChange={setTags} clearable />
              <Select label="Type de média" placeholder="Tous les types" clearable value={type} onChange={setType}
                data={[{ value: '-', label: 'Sans type' }, ...assetTypes.map((t) => ({ value: t.code, label: labelOf(t) }))]} />
            </Group>
            {mediaAttributes.length > 0 && (
              <Group align="flex-end" wrap="nowrap">
                <Select label="Attribut" placeholder="Filtrer sur un attribut" clearable searchable w={240} value={valueFilter.attribute}
                  data={mediaAttributes.map((a) => ({ value: a.code, label: labelOf(a) === a.code ? a.code : `${labelOf(a)} (${a.code})` }))}
                  onChange={(v) => setValueFilter({ attribute: v, value: null, filled: false })} />
                {filterAttribute && (
                  <>
                    <SegmentedControl size="xs" value={valueFilter.filled ? 'filled' : 'eq'} aria-label="Condition sur l'attribut"
                      data={[{ value: 'eq', label: 'égal à' }, { value: 'filled', label: 'renseigné' }]}
                      onChange={(v) => setValueFilter({ ...valueFilter, filled: v === 'filled' })} />
                    {!valueFilter.filled && (
                      <div style={{ flex: 1 }}>
                        <ValueInput attribute={{ ...filterAttribute, dataType: filterAttribute.dataType === 'options' ? 'option' : filterAttribute.dataType }}
                          value={valueFilter.value} label={`Valeur de ${filterAttribute.code}`} onChange={(v) => setValueFilter({ ...valueFilter, value: v })} />
                      </div>
                    )}
                  </>
                )}
              </Group>
            )}
            {me.role !== 'reader' && (
              <Dropzone onDrop={(files) => upload.mutate(files)} loading={upload.isPending} maxSize={2 * 1024 ** 3}>
                <Group justify="center" gap="sm" mih={60} style={{ pointerEvents: 'none' }}>
                  <IconUpload size={26} stroke={1.5} />
                  <Text>Déposez des images ou des fichiers{folder && folder !== '-' ? ` dans « ${folder} »` : ''}, ou cliquez pour les choisir</Text>
                </Group>
              </Dropzone>
            )}
            {assets.error && <Alert color="red">{assets.error.message}</Alert>}
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 5 }}>
              {items.map((a) => (
                <Card key={a.code} withBorder p="xs" onClick={() => setOpen(a.code)} style={{ cursor: 'pointer' }} aria-label={`Média ${a.code}`}>
                  <Center><Thumb asset={a} /></Center>
                  <Text size="sm" mt={6} truncate>{a.name ?? a.fileName}</Text>
                  <Group gap={4} justify="space-between" wrap="nowrap">
                    <Text size="xs" c="dimmed" ff="monospace" truncate>{a.code}</Text>
                    {a.status === 'failed' && <Badge size="xs" color="red">illisible</Badge>}
                  </Group>
                  {(a.tags.length > 0 || a.autoTags.length > 0) && (
                    <Group gap={2} mt={4}>
                      {[...a.tags, ...a.autoTags.map((x) => x.tag)].slice(0, 3).map((tag) => <Badge key={tag} size="xs" variant="light" color="gray">{tag}</Badge>)}
                    </Group>
                  )}
                </Card>
              ))}
            </SimpleGrid>
            {!items.length && !assets.isPending && <Text c="dimmed" ta="center">Aucun média</Text>}
            {assets.hasNextPage && <Group justify="center"><Button variant="light" loading={assets.isFetchingNextPage} onClick={() => assets.fetchNextPage()}>Afficher plus</Button></Group>}
          </Stack>
        </Grid.Col>
      </Grid>
      {open && <MediaDetail code={open} onClose={() => setOpen(null)} />}
    </Stack>
  )
}

/** Arbre des médias : choix d'une branche (sous-nœuds compris) ; l'administrateur y ajoute et supprime des nœuds. */
function Folders({ selected, onSelect, admin }: { selected: string | null; onSelect: (code: string | null) => void; admin: boolean }) {
  const queries = useQueryClient()
  const folders = useFolders()
  const [code, setCode] = useState('')
  const parent = selected && selected !== '-' ? selected : null
  const reload = () => queries.invalidateQueries({ queryKey: ['media-folders'] })
  const create = useMutation({
    mutationFn: () => unwrap(api.POST('/media-folders', { body: { code: code.trim(), parent } })),
    onSuccess: (f) => { reload(); setCode(''); onSelect(f.code) }, onError: fail
  })
  const remove = useMutation({
    mutationFn: (folder: string) => unwrap(api.DELETE('/media-folders/{code}', { params: { path: { code: folder } } })),
    onSuccess: () => { reload(); onSelect(null) }, onError: fail
  })
  return (
    <Card withBorder p="xs">
      <Group justify="space-between" mb={4}>
        <Text fw={600} size="sm">Arbre des médias</Text>
        {admin && parent && (
          <Tooltip label={`Supprimer le nœud « ${parent} » (vide seulement)`}>
            <ActionIcon size="sm" variant="subtle" color="red" aria-label={`Supprimer le nœud ${parent}`}
              onClick={() => confirm(`Supprimer le nœud « ${parent} » ? Il doit être vide.`) && remove.mutate(parent)}><IconTrash size={14} /></ActionIcon>
          </Tooltip>
        )}
      </Group>
      <ScrollArea.Autosize mah="55vh">
        <NavLink label="Tous les médias" active={selected === null} onClick={() => onSelect(null)} />
        <NavLink label="Non rangés" active={selected === '-'} onClick={() => onSelect('-')} c="dimmed" />
        {(folders.data ?? []).map((f) => (
          <NavLink key={f.code} active={selected === f.code} onClick={() => onSelect(f.code)} pl={12 + 16 * (f.path.split('/').length - 1)}
            leftSection={<IconFolder size={14} />} label={labelOf(f)} rightSection={f.media ? <Text size="xs" c="dimmed">{f.media}</Text> : null}
            aria-label={`Nœud ${f.code}`} />
        ))}
      </ScrollArea.Autosize>
      {admin && (
        <Group gap={4} mt="xs" wrap="nowrap" component="form" onSubmit={(e: React.FormEvent) => { e.preventDefault(); if (code.trim()) create.mutate() }}>
          <TextInput size="xs" style={{ flex: 1 }} placeholder={parent ? `Sous-nœud de ${parent}` : 'Nouveau nœud'} value={code}
            onChange={(e) => setCode(e.currentTarget.value)} aria-label="Code du nouveau nœud" />
          <ActionIcon type="submit" variant="light" loading={create.isPending} aria-label="Créer le nœud"><IconPlus size={14} /></ActionIcon>
        </Group>
      )}
    </Card>
  )
}

function MediaDetail({ code, onClose }: { code: string; onClose: () => void }) {
  const me = useMe()
  const queries = useQueryClient()
  const detail = useQuery({ queryKey: ['media-detail', code], queryFn: () => unwrap(api.GET('/media/{code}', { params: { path: { code } } })) })
  const { data: types = [] } = useDocumentTypes()
  const { data: locales = [] } = useLocales()
  const folders = useFolders()
  const [name, setName] = useState<string | null>(null)
  const [type, setType] = useState<string | null | undefined>(undefined)
  const [folder, setFolder] = useState<string | null | undefined>(undefined)
  const [tags, setTags] = useState<string[] | null>(null)
  const [edits, setEdits] = useState<Edits>({})
  const [links, setLinks] = useState<Record<string, string[]>>({})
  const [locale, setLocale] = useState<string | null>(null)
  useEffect(() => { if (!locale && locales[0]) setLocale(locales[0].code) }, [locales])
  const a = detail.data
  const currentType = type === undefined ? a?.type ?? null : type
  const typeDetail = useDocumentType(currentType)
  const changed = name !== null || type !== undefined || folder !== undefined || tags !== null || Object.keys(edits).length > 0 || Object.keys(links).length > 0
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/media/{code}', { params: { path: { code } }, body: {
      ...(name !== null ? { name } : {}), ...(type !== undefined ? { type } : {}), ...(folder !== undefined ? { folder } : {}), ...(tags ? { tags } : {}),
      ...(Object.keys(edits).length && typeDetail.data ? toPatch(typeDetail.data.attributes, edits) : {}),
      ...(Object.keys(links).length ? { links } : {})
    } })),
    onSuccess: () => {
      for (const key of ['media', 'media-detail', 'media-folders']) queries.invalidateQueries({ queryKey: [key] })
      setName(null); setType(undefined); setFolder(undefined); setTags(null); setEdits({}); setLinks({})
      notifications.show({ color: 'green', message: 'Média enregistré' })
    },
    onError: fail
  })
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/media/{code}', { params: { path: { code } } })),
    onSuccess: () => { queries.invalidateQueries({ queryKey: ['media'] }); onClose(); notifications.show({ message: `Média « ${code} » supprimé` }) },
    onError: fail
  })
  const readOnly = me.role === 'reader'
  return (
    <Modal opened onClose={onClose} size="xl" title={<Text fw={600} ff="monospace">{code}</Text>}>
      {!a ? <Loader /> : (
        <Stack>
          <Center bg="gray.0" p="sm" style={{ borderRadius: 4 }}>
            {a.thumbnail ? <Image src={a.thumbnail.replace(/small$/, 'medium')} alt={a.code} mah={360} fit="contain" /> : <Thumb asset={a} size={160} />}
          </Center>
          <TextInput label="Nom" value={name ?? a.name ?? ''} disabled={readOnly} onChange={(e) => setName(e.currentTarget.value)} />
          <Group grow>
            <Select label="Type de média" placeholder="Sans type" clearable disabled={readOnly} value={currentType}
              description={type !== undefined && a.type ? 'Les valeurs des attributs que le nouveau type ne porte pas seront retirées.' : undefined}
              data={types.filter((t) => t.kind === 'asset').map((t) => ({ value: t.code, label: labelOf(t) }))}
              onChange={(v) => { setType(v); setEdits({}); setLinks({}) }} />
            <Select label="Nœud de l'arbre des médias" placeholder="Non rangé" clearable searchable disabled={readOnly}
              value={folder === undefined ? a.folder : folder} onChange={setFolder}
              data={(folders.data ?? []).map((f) => ({ value: f.code, label: f.path }))} />
          </Group>
          <TagsInput label="Étiquettes" placeholder={readOnly ? undefined : 'Ajouter une étiquette (Entrée)'} disabled={readOnly}
            value={tags ?? a.tags} onChange={(v) => setTags(v.map((x) => x.trim().toLowerCase()).filter(Boolean))} />
          {a.autoTags.length > 0 && (
            <Group gap={4}>
              <Text size="xs" c="dimmed">Étiquettes automatiques :</Text>
              {a.autoTags.map((x) => <Badge key={x.tag} size="sm" variant="outline" color="gray">{x.tag}{x.confidence !== null ? ` · ${Math.round(x.confidence * 100)} %` : ''}</Badge>)}
            </Group>
          )}
          {currentType && typeDetail.data && locale && (
            <Stack gap="xs">
              <Group justify="space-between">
                <Text fw={600} size="sm">Attributs</Text>
                <Select size="xs" w={120} allowDeselect={false} data={locales.map((l) => l.code)} value={locale} onChange={setLocale} aria-label="Langue des attributs" />
              </Group>
              <AttributeEditor attributes={typeDetail.data.attributes} groups={typeDetail.data.groups} locale={locale} readOnly={readOnly}
                stored={type === undefined ? { values: a.values, translations: a.translations } : { values: {}, translations: {} }}
                edits={edits} onEdit={(key: string, v: Value | null) => setEdits({ ...edits, [key]: v })} />
            </Stack>
          )}
          {currentType && typeDetail.data && typeDetail.data.linkTypes.length > 0 && (
            <Stack gap="xs">
              <Text fw={600} size="sm">Liens</Text>
              <LinksEditor linkTypes={typeDetail.data.linkTypes} locale={locale ?? ''} readOnly={readOnly} edits={links}
                stored={type === undefined ? a.links : {}} onChange={(lt, codes) => setLinks({ ...links, [lt]: codes })} />
            </Stack>
          )}
          <Table>
            <Table.Tbody>
              <Table.Tr><Table.Td c="dimmed">Fichier</Table.Td><Table.Td>{a.fileName}</Table.Td></Table.Tr>
              <Table.Tr><Table.Td c="dimmed">Type</Table.Td><Table.Td>{a.mimeType} · {humanSize(a.size)}{a.width ? ` · ${a.width} × ${a.height} px` : ''}</Table.Td></Table.Tr>
              <Table.Tr><Table.Td c="dimmed">Empreinte</Table.Td><Table.Td><Text size="xs" ff="monospace">{a.checksum.slice(0, 16)}…</Text></Table.Td></Table.Tr>
              {a.error && <Table.Tr><Table.Td c="dimmed">Erreur</Table.Td><Table.Td c="red">{a.error}</Table.Td></Table.Tr>}
              <Table.Tr>
                <Table.Td c="dimmed">Lié à</Table.Td>
                <Table.Td>
                  {a.usedBy.total === 0 ? <Text size="sm" c="dimmed">aucun produit</Text> : (
                    <Group gap={6}>
                      {a.usedBy.products.map((p) => <Anchor key={`${p.product}-${p.link}`} component={Link} to={`/products/${encodeURIComponent(p.product)}`} size="sm">{p.product}</Anchor>)}
                      {a.usedBy.total > a.usedBy.products.length && <Text size="sm" c="dimmed">et {a.usedBy.total - a.usedBy.products.length} autres</Text>}
                    </Group>
                  )}
                </Table.Td>
              </Table.Tr>
            </Table.Tbody>
          </Table>
          <Group justify="space-between">
            <Group>
              <Button component="a" href={a.file} target="_blank" variant="default">Ouvrir le fichier</Button>
              {me.role === 'admin' && (
                <Button color="red" variant="subtle" loading={remove.isPending}
                  onClick={() => confirm(`Supprimer le média « ${code} » ? Il sera retiré des ${a.usedBy.total} produit(s) qui le lient.`) && remove.mutate()}>Supprimer</Button>
              )}
            </Group>
            {!readOnly && <Button disabled={!changed} loading={save.isPending} onClick={() => save.mutate()}>Enregistrer</Button>}
          </Group>
        </Stack>
      )}
    </Modal>
  )
}
