import { Alert, Anchor, Badge, Button, Card, Group, Loader, Popover, Select, Stack, Text, Title } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { api, ApiError, unwrap } from '../api/client'
import { labelOf, useDocumentType, useLocales } from '../api/model'
import { useMe } from '../session'
import { AttributeEditor, toPatch, type Edits } from '../components/AttributeEditor'
import { CategorySelect } from '../components/CategorySelect'
import { LinksEditor } from '../components/LinksEditor'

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
  const [linkEdits, setLinkEdits] = useState<Record<string, string[]>>({})
  useEffect(() => { if (!locale && locales.length) setLocale(locales.find((l) => l.code === 'fr_FR')?.code ?? locales[0]!.code) }, [locales])

  const dirty = Object.keys(edits).length > 0 || category !== undefined || Object.keys(linkEdits).length > 0
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/products/{code}', { params: { path: { code } }, body: {
      version: product.data!.version, ...toPatch(type.data!.attributes, edits), ...(category !== undefined ? { category } : {}),
      ...(Object.keys(linkEdits).length ? { links: linkEdits } : {})
    } })),
    onSuccess: (p) => {
      queries.setQueryData(['product', code], p)
      setEdits({})
      setCategory(undefined)
      setLinkEdits({})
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
            <Button variant="default" disabled={!dirty} onClick={() => { setEdits({}); setCategory(undefined); setLinkEdits({}) }}>Annuler</Button>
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
      {type.data.completeness.length > 0 && (
        <Group gap="sm">
          <Text size="sm" c="dimmed">Complétude ({locale}) :</Text>
          {type.data.completeness.map((c) => {
            const r = p.completeness[c.code]?.[locale]
            if (!r) return null
            const color = r.percent === 100 ? 'green' : r.percent >= 50 ? 'yellow' : 'red'
            const missing = r.missing.length + r.missingLinks.length
            return (
              <Popover key={c.code} width={300} withArrow disabled={!missing}>
                <Popover.Target>
                  <Badge color={color} variant="light" size="lg" style={{ cursor: missing ? 'pointer' : undefined }}>
                    {labelOf(c, locale)} {r.percent} %
                  </Badge>
                </Popover.Target>
                <Popover.Dropdown>
                  <Text size="sm" fw={600} mb={4}>À remplir</Text>
                  {r.missing.map((code) => {
                    const a = type.data!.attributes.find((x) => x.code === code)
                    return <Text key={code} size="sm">{a ? labelOf(a, locale) : code}</Text>
                  })}
                  {r.missingLinks.map((l) => {
                    const lt = type.data!.linkTypes.find((x) => x.code === l.type)
                    return <Text key={l.type} size="sm">{lt ? labelOf(lt, locale) : l.type} : {l.have} sur {l.need}</Text>
                  })}
                </Popover.Dropdown>
              </Popover>
            )
          })}
        </Group>
      )}
      {type.data.linkTypes.length > 0 && (
        <Card withBorder>
          <LinksEditor linkTypes={type.data.linkTypes} stored={p.links} edits={linkEdits} locale={locale} readOnly={readOnly}
            onChange={(t, codes) => setLinkEdits((e) => {
              const next = { ...e, [t]: codes }
              if ((p.links[t] ?? []).join() === codes.join()) delete next[t]
              return next
            })} />
        </Card>
      )}
      <Card withBorder>
        <AttributeEditor attributes={type.data.attributes} groups={type.data.groups} stored={p} edits={edits} locale={locale} readOnly={readOnly}
          onEdit={(key, v) => setEdits((e) => ({ ...e, [key]: v }))} />
      </Card>
    </Stack>
  )
}
