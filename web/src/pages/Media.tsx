import { Alert, Anchor, Badge, Button, Card, Center, Group, Image, Loader, Modal, SimpleGrid, Stack, Table, Text, TextInput, Title } from '@mantine/core'
import { Dropzone } from '@mantine/dropzone'
import { notifications } from '@mantine/notifications'
import { IconFile, IconSearch, IconUpload } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { api, raw, unwrap, type Schemas } from '../api/client'
import { useMe } from '../session'

export type Asset = Schemas['Asset']
const fail = (e: Error) => notifications.show({ color: 'red', message: e.message, autoClose: false })
export const humanSize = (n: number) => n < 1024 ? `${n} o` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} Ko` : `${(n / 1024 ** 2).toFixed(1)} Mo`

/** Médias par pages, avec recherche ; relus tant que des vignettes sont en cours de fabrication. */
export function useAssets(search: string) {
  return useInfiniteQuery({
    queryKey: ['media', search],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => unwrap(api.GET('/media', { params: { query: { limit: 60, ...(search ? { search } : {}), ...(pageParam ? { after: pageParam } : {}) } } })),
    getNextPageParam: (last) => last.next ?? undefined,
    refetchInterval: (q) => (q.state.data?.pages.some((p) => p.items.some((a) => a.status === 'processing')) ? 1500 : false)
  })
}

/** Envoie des fichiers à la médiathèque, un par un ; rend les médias créés. */
export function useUpload(onDone?: (assets: Asset[]) => void) {
  const queries = useQueryClient()
  return useMutation({
    mutationFn: async (files: File[]) => {
      const created: Asset[] = []
      for (const file of files) {
        const r = await raw(`/media?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } })
        created.push(await r.json())
      }
      return created
    },
    onSuccess: (assets) => {
      queries.invalidateQueries({ queryKey: ['media'] })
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

export function MediaLibrary() {
  const me = useMe()
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const assets = useAssets(search)
  const upload = useUpload()
  const items = assets.data?.pages.flatMap((p) => p.items) ?? []
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Médias</Title>
        <TextInput placeholder="Chercher par nom, code ou fichier" leftSection={<IconSearch size={16} />} w={320} value={search}
          onChange={(e) => setSearch(e.currentTarget.value)} />
      </Group>
      {me.role !== 'reader' && (
        <Dropzone onDrop={(files) => upload.mutate(files)} loading={upload.isPending} maxSize={2 * 1024 ** 3}>
          <Group justify="center" gap="sm" mih={70} style={{ pointerEvents: 'none' }}>
            <IconUpload size={28} stroke={1.5} />
            <Text>Déposez des images ou des fichiers, ou cliquez pour les choisir</Text>
          </Group>
        </Dropzone>
      )}
      {assets.error && <Alert color="red">{assets.error.message}</Alert>}
      <SimpleGrid cols={{ base: 2, sm: 4, md: 6 }}>
        {items.map((a) => (
          <Card key={a.code} withBorder p="xs" onClick={() => setOpen(a.code)} style={{ cursor: 'pointer' }} aria-label={`Média ${a.code}`}>
            <Center><Thumb asset={a} /></Center>
            <Text size="sm" mt={6} truncate>{a.name ?? a.fileName}</Text>
            <Group gap={4} justify="space-between">
              <Text size="xs" c="dimmed" ff="monospace" truncate>{a.code}</Text>
              {a.status === 'failed' && <Badge size="xs" color="red">illisible</Badge>}
            </Group>
          </Card>
        ))}
      </SimpleGrid>
      {!items.length && !assets.isPending && <Text c="dimmed" ta="center">Aucun média</Text>}
      {assets.hasNextPage && <Group justify="center"><Button variant="light" loading={assets.isFetchingNextPage} onClick={() => assets.fetchNextPage()}>Afficher plus</Button></Group>}
      {open && <MediaDetail code={open} onClose={() => setOpen(null)} />}
    </Stack>
  )
}

function MediaDetail({ code, onClose }: { code: string; onClose: () => void }) {
  const me = useMe()
  const queries = useQueryClient()
  const detail = useQuery({ queryKey: ['media-detail', code], queryFn: () => unwrap(api.GET('/media/{code}', { params: { path: { code } } })) })
  const [name, setName] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/media/{code}', { params: { path: { code } }, body: { name } })),
    onSuccess: () => { queries.invalidateQueries({ queryKey: ['media'] }); queries.invalidateQueries({ queryKey: ['media-detail', code] }); notifications.show({ color: 'green', message: 'Média enregistré' }) },
    onError: fail
  })
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/media/{code}', { params: { path: { code } } })),
    onSuccess: () => { queries.invalidateQueries({ queryKey: ['media'] }); onClose(); notifications.show({ message: `Média « ${code} » supprimé` }) },
    onError: fail
  })
  const a = detail.data
  return (
    <Modal opened onClose={onClose} size="lg" title={<Text fw={600} ff="monospace">{code}</Text>}>
      {!a ? <Loader /> : (
        <Stack>
          <Center bg="gray.0" p="sm" style={{ borderRadius: 4 }}>
            {a.thumbnail ? <Image src={a.thumbnail.replace(/small$/, 'medium')} alt={a.code} mah={360} fit="contain" /> : <Thumb asset={a} size={160} />}
          </Center>
          <TextInput label="Nom" value={name ?? a.name ?? ''} disabled={me.role === 'reader'} onChange={(e) => setName(e.currentTarget.value)} />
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
            {me.role !== 'reader' && <Button disabled={name === null} loading={save.isPending} onClick={() => save.mutate()}>Enregistrer</Button>}
          </Group>
        </Stack>
      )}
    </Modal>
  )
}
