import { Alert, Anchor, Badge, Button, Card, Group, Loader, Select, Stack, Text, Title } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { api, ApiError, unwrap } from '../api/client'
import { useDocumentType, useLocales } from '../api/model'
import { useMe } from '../session'
import { AttributeEditor, toPatch, type Edits } from '../components/AttributeEditor'
import { CategorySelect } from '../components/CategorySelect'

/** Fiche produit : valeurs dans une langue à la fois, nœud interne, enregistrement avec contrôle de version. */
export function ProductPage() {
  const me = useMe()
  const code = decodeURIComponent(useParams().code!)
  const queries = useQueryClient()
  const product = useQuery({ queryKey: ['product', code], queryFn: () => unwrap(api.GET('/products/{code}', { params: { path: { code } } })) })
  const type = useDocumentType(product.data?.type)
  const { data: locales = [] } = useLocales()
  const [locale, setLocale] = useState<string | null>(null)
  const [edits, setEdits] = useState<Edits>({})
  const [category, setCategory] = useState<string | null | undefined>(undefined)
  useEffect(() => { if (!locale && locales.length) setLocale(locales.find((l) => l.code === 'fr_FR')?.code ?? locales[0]!.code) }, [locales])

  const dirty = Object.keys(edits).length > 0 || category !== undefined
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/products/{code}', { params: { path: { code } }, body: {
      version: product.data!.version, ...toPatch(type.data!.attributes, edits), ...(category !== undefined ? { category } : {})
    } })),
    onSuccess: (p) => {
      queries.setQueryData(['product', code], p)
      setEdits({})
      setCategory(undefined)
      notifications.show({ color: 'green', message: `Enregistré (version ${p.version})` })
    },
    onError: (e) => notifications.show({
      color: 'red', autoClose: false,
      message: e instanceof ApiError && e.status === 409 ? `${e.message}. Rechargez la fiche pour voir la dernière version.` : e.message
    })
  })

  if (product.error) return <Alert color="red">{product.error.message}</Alert>
  if (!product.data || !type.data || !locale) return <Loader />
  const p = product.data
  const readOnly = me.role === 'reader'
  return (
    <Stack>
      <Group justify="space-between" align="flex-start">
        <div>
          <Anchor component={Link} to="/products" size="sm">← Produits</Anchor>
          <Title order={2} ff="monospace">{p.code}</Title>
          <Group gap="xs" mt={4}>
            <Badge variant="light">{p.type}</Badge>
            <Text size="sm" c="dimmed">version {p.version} · modifié le {new Date(p.updatedAt).toLocaleString('fr-FR')}</Text>
          </Group>
        </div>
        {readOnly ? <Badge color="gray" variant="light" size="lg">Lecture seule</Badge> : (
          <Group>
            <Button variant="default" disabled={!dirty} onClick={() => { setEdits({}); setCategory(undefined) }}>Annuler</Button>
            <Button disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>Enregistrer</Button>
          </Group>
        )}
      </Group>
      <Card withBorder>
        <Group grow align="flex-end">
          <CategorySelect label="Nœud interne" leavesOnly placeholder="Non rangé" value={category === undefined ? p.category : category}
            onChange={(v) => setCategory(v === p.category ? undefined : v)} />
          <Select label="Langue des valeurs traduites" value={locale} onChange={(v) => v && setLocale(v)} allowDeselect={false}
            data={locales.map((l) => ({ value: l.code, label: l.fallback ? `${l.code} (repli ${l.fallback})` : l.code }))} />
        </Group>
      </Card>
      <Card withBorder>
        <AttributeEditor attributes={type.data.attributes} stored={p} edits={edits} locale={locale}
          onEdit={(key, v) => setEdits((e) => ({ ...e, [key]: v }))} />
      </Card>
    </Stack>
  )
}
