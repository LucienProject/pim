import { ActionIcon, Alert, Anchor, Badge, Button, Group, Loader, Modal, Stack, Switch, Table, Text, TextInput } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconArrowDown, IconArrowUp, IconPlus } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, unwrap, type Product, type Value } from '../api/client'
import { labelOf, useDocumentType } from '../api/model'

/** Variantes affichées : au-delà, la recherche (Produits → Variantes) prend le relais. */
const PAGE = 500
/** Colonnes d'attributs du tableau : les premiers attributs non traduits du type de variante. */
const COLUMNS = 5

const shown = (v: Value | undefined) => v === undefined ? '' : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'oui' : 'non') : String(v)

/** Variantes d'un produit : tableau dans l'ordre, ajout, réordonnancement et activation. */
export function VariantsPanel({ product, variantType, locale, readOnly }: { product: Product; variantType: string; locale: string; readOnly: boolean }) {
  const queries = useQueryClient()
  const navigate = useNavigate()
  const type = useDocumentType(variantType)
  const key = ['variants', product.code]
  const variants = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET('/products/{code}/variants', { params: { path: { code: product.code }, query: { limit: PAGE } } }))
  })
  const [adding, setAdding] = useState(false)
  const [code, setCode] = useState('')
  const refresh = () => {
    queries.invalidateQueries({ queryKey: key })
    queries.invalidateQueries({ queryKey: ['product', product.code] })
  }
  const fail = (e: Error) => notifications.show({ color: 'red', autoClose: false, message: e.message })
  const create = useMutation({
    mutationFn: () => unwrap(api.POST('/products', { body: { code: code.trim(), parent: product.code } })),
    onSuccess: (v) => { refresh(); setAdding(false); setCode(''); navigate(`/products/${encodeURIComponent(v.code)}`) },
    onError: fail
  })
  const order = useMutation({
    mutationFn: (codes: string[]) => unwrap(api.PUT('/products/{code}/variants/order', { params: { path: { code: product.code } }, body: { codes } })),
    onSuccess: refresh, onError: fail
  })
  const toggle = useMutation({
    mutationFn: (v: Product) => unwrap(api.PATCH('/products/{code}', { params: { path: { code: v.code } }, body: { version: v.version, active: !v.active } })),
    onSuccess: refresh, onError: fail
  })

  if (variants.error) return <Alert color="red">{variants.error.message}</Alert>
  if (!variants.data || !type.data) return <Loader />
  const items = variants.data.items
  const columns = type.data.attributes.filter((a) => !a.localizable).slice(0, COLUMNS)
  const move = (i: number, by: -1 | 1) => {
    const codes = items.map((v) => v.code)
    ;[codes[i], codes[i + by]] = [codes[i + by]!, codes[i]!]
    order.mutate(codes)
  }
  return (
    <Stack>
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          {variants.data.total} variante(s) de type {labelOf(type.data, locale)}
          {variants.data.total > items.length && ` (les ${items.length} premières ; toutes dans Produits → Variantes)`}
        </Text>
        {!readOnly && <Button leftSection={<IconPlus size={16} />} variant="light" onClick={() => setAdding(true)}>Nouvelle variante</Button>}
      </Group>
      {items.length > 0 && (
        <Table striped highlightOnHover aria-label="Variantes">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>#</Table.Th><Table.Th>Code</Table.Th>
              {columns.map((a) => <Table.Th key={a.code}>{labelOf(a, locale)}</Table.Th>)}
              <Table.Th>Active</Table.Th>{!readOnly && <Table.Th>Ordre</Table.Th>}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {items.map((v, i) => (
              <Table.Tr key={v.code}>
                <Table.Td>{v.position}</Table.Td>
                <Table.Td><Anchor component={Link} to={`/products/${encodeURIComponent(v.code)}`} ff="monospace">{v.code}</Anchor></Table.Td>
                {columns.map((a) => <Table.Td key={a.code}>{shown(v.values[a.code])}</Table.Td>)}
                <Table.Td>
                  {readOnly ? <Badge variant="light" color={v.active ? 'green' : 'gray'}>{v.active ? 'active' : 'inactive'}</Badge>
                    : <Switch checked={v.active} aria-label={`Variante ${v.code} active`} disabled={toggle.isPending} onChange={() => toggle.mutate(v)} />}
                </Table.Td>
                {!readOnly && (
                  <Table.Td>
                    <Group gap={4} wrap="nowrap">
                      <ActionIcon variant="subtle" color="gray" aria-label={`Monter ${v.code}`} disabled={i === 0 || order.isPending} onClick={() => move(i, -1)}><IconArrowUp size={16} /></ActionIcon>
                      <ActionIcon variant="subtle" color="gray" aria-label={`Descendre ${v.code}`} disabled={i === items.length - 1 || order.isPending} onClick={() => move(i, 1)}><IconArrowDown size={16} /></ActionIcon>
                    </Group>
                  </Table.Td>
                )}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <Modal opened={adding} onClose={() => setAdding(false)} title={`Nouvelle variante de ${product.code}`}>
        <form onSubmit={(e) => { e.preventDefault(); if (code.trim()) create.mutate() }}>
          <Stack>
            <TextInput label="Code de la variante" data-autofocus value={code} onChange={(e) => setCode(e.currentTarget.value)} />
            <Text size="sm" c="dimmed">Elle sera placée en dernière position ; ses valeurs se saisissent ensuite dans sa fiche.</Text>
            <Group justify="flex-end"><Button type="submit" loading={create.isPending} disabled={!code.trim()}>Créer</Button></Group>
          </Stack>
        </form>
      </Modal>
    </Stack>
  )
}
