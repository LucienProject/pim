import { ActionIcon, Anchor, Badge, Button, Card, Center, Group, Modal, SimpleGrid, Stack, Text, TextInput } from '@mantine/core'
import { Dropzone } from '@mantine/dropzone'
import { notifications } from '@mantine/notifications'
import { IconArrowDown, IconArrowUp, IconSearch, IconUpload, IconX } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { api, unwrap, type Schemas } from '../api/client'
import { labelOf } from '../api/model'
import { Thumb, useAssets, useUpload } from '../pages/Media'

type LinkType = Schemas['DocumentType']['linkTypes'][number]

/**
 * Liens d'une fiche, par type de lien : médias (vignettes) ou produits (codes), ordonnés. Les modifications
 * restent en brouillon jusqu'à l'enregistrement de la fiche.
 */
export function LinksEditor({ linkTypes, stored, edits, onChange, locale, readOnly }: {
  linkTypes: LinkType[]; stored: Record<string, string[]>; edits: Record<string, string[]>
  onChange: (type: string, codes: string[]) => void; locale: string; readOnly?: boolean
}) {
  return (
    <Stack gap="md">
      {linkTypes.map((lt) => {
        const codes = edits[lt.code] ?? stored[lt.code] ?? []
        return (
          <div key={lt.code}>
            <Group justify="space-between" mb={6}>
              <Group gap="xs">
                <Text fw={600} size="sm">{labelOf(lt, locale)}</Text>
                <Badge size="xs" variant="light" color="gray">{lt.target === 'asset' ? 'médias' : `produits${lt.targetType ? ` ${lt.targetType}` : ''}`}</Badge>
                <Text size="xs" c="dimmed">{codes.length}{lt.maxItems ? ` / ${lt.maxItems}` : ''}</Text>
                {lt.code in edits && <Badge size="xs" color="yellow" variant="light">modifié</Badge>}
              </Group>
            </Group>
            <Group gap="xs" align="flex-start">
              {codes.map((code, i) => (
                <Card key={code} withBorder p={6} w={lt.target === 'asset' ? 124 : undefined}>
                  {lt.target === 'asset' ? <AssetItem code={code} /> : (
                    <Anchor component={Link} to={`/products/${encodeURIComponent(code)}`} size="sm" ff="monospace">{code}</Anchor>
                  )}
                  {!readOnly && (
                    <Group gap={0} justify="center" mt={4} wrap="nowrap">
                      <ActionIcon size="sm" variant="subtle" color="gray" disabled={i === 0} aria-label={`Avancer ${code}`}
                        onClick={() => onChange(lt.code, swap(codes, i, i - 1))}><IconArrowUp size={12} style={{ transform: 'rotate(-90deg)' }} /></ActionIcon>
                      <ActionIcon size="sm" variant="subtle" color="gray" disabled={i === codes.length - 1} aria-label={`Reculer ${code}`}
                        onClick={() => onChange(lt.code, swap(codes, i, i + 1))}><IconArrowDown size={12} style={{ transform: 'rotate(-90deg)' }} /></ActionIcon>
                      <ActionIcon size="sm" variant="subtle" color="red" aria-label={`Retirer le lien ${code}`}
                        onClick={() => onChange(lt.code, codes.filter((x) => x !== code))}><IconX size={12} /></ActionIcon>
                    </Group>
                  )}
                </Card>
              ))}
              {!codes.length && <Text size="sm" c="dimmed">Aucun lien</Text>}
            </Group>
            {!readOnly && (!lt.maxItems || codes.length < lt.maxItems) && (
              <Group mt="xs">
                {lt.target === 'asset'
                  ? <AddAsset label={labelOf(lt, locale)} exclude={codes} onAdd={(add) => onChange(lt.code, [...codes, ...add].slice(0, lt.maxItems ?? Infinity))} />
                  : <AddProduct exclude={codes} onAdd={(code) => onChange(lt.code, [...codes, code])} />}
              </Group>
            )}
          </div>
        )
      })}
    </Stack>
  )
}

const swap = (list: string[], a: number, b: number) => {
  const next = [...list]
  ;[next[a], next[b]] = [next[b]!, next[a]!]
  return next
}

function AssetItem({ code }: { code: string }) {
  const a = useQuery({ queryKey: ['media-detail', code], queryFn: () => unwrap(api.GET('/media/{code}', { params: { path: { code } } })), staleTime: 60_000 })
  return (
    <Stack gap={2} align="center">
      {a.data ? <Thumb asset={a.data} size={100} /> : <Center h={100} w={100} bg="gray.1" />}
      <Text size="xs" ff="monospace" truncate maw={110}>{code}</Text>
    </Stack>
  )
}

/** Choix dans la médiathèque, ou envoi de nouveaux fichiers, aussitôt liés. */
function AddAsset({ label, exclude, onAdd }: { label: string; exclude: string[]; onAdd: (codes: string[]) => void }) {
  const [opened, setOpened] = useState(false)
  const [search, setSearch] = useState('')
  const assets = useAssets(search)
  const upload = useUpload((created) => { onAdd(created.map((a) => a.code)); setOpened(false) })
  const items = (assets.data?.pages.flatMap((p) => p.items) ?? []).filter((a) => !exclude.includes(a.code))
  return (
    <>
      <Button size="xs" variant="light" onClick={() => setOpened(true)}>Ajouter un média</Button>
      <Modal opened={opened} onClose={() => setOpened(false)} size="xl" title={`${label} : choisir un média`}>
        <Stack>
          <Group grow align="flex-start">
            <TextInput placeholder="Chercher par nom, code ou fichier" leftSection={<IconSearch size={16} />} value={search} onChange={(e) => setSearch(e.currentTarget.value)} />
            <Dropzone onDrop={(files) => upload.mutate(files)} loading={upload.isPending} p="xs">
              <Group justify="center" gap="xs" style={{ pointerEvents: 'none' }}><IconUpload size={18} /><Text size="sm">Envoyer de nouveaux fichiers</Text></Group>
            </Dropzone>
          </Group>
          <SimpleGrid cols={{ base: 3, sm: 5 }}>
            {items.map((a) => (
              <Card key={a.code} withBorder p={6} style={{ cursor: 'pointer' }} aria-label={`Choisir ${a.code}`}
                onClick={() => { onAdd([a.code]); setOpened(false) }}>
                <Center><Thumb asset={a} size={100} /></Center>
                <Text size="xs" truncate mt={4}>{a.name ?? a.fileName}</Text>
              </Card>
            ))}
          </SimpleGrid>
          {!items.length && <Text c="dimmed" ta="center">Aucun média</Text>}
        </Stack>
      </Modal>
    </>
  )
}

function AddProduct({ exclude, onAdd }: { exclude: string[]; onAdd: (code: string) => void }) {
  const [code, setCode] = useState('')
  const add = async () => {
    const target = code.trim()
    if (!target || exclude.includes(target)) return
    const { response } = await api.GET('/products/{code}', { params: { path: { code: target } } })
    if (!response.ok) return notifications.show({ color: 'red', message: `Produit « ${target} » introuvable` })
    onAdd(target)
    setCode('')
  }
  return (
    <Group gap="xs" component="form" onSubmit={(e: React.FormEvent) => { e.preventDefault(); add() }}>
      <TextInput size="xs" placeholder="Code produit" value={code} onChange={(e) => setCode(e.currentTarget.value)} aria-label="Code du produit à lier" />
      <Button size="xs" variant="light" type="submit">Lier</Button>
    </Group>
  )
}
