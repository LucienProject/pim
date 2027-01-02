import {
  Accordion, ActionIcon, Alert, Anchor, Badge, Box, Button, Card, Center, CopyButton, Group, Loader, Popover, Progress, Select, SimpleGrid,
  Stack, Switch, Tabs, Text, TextInput, Tooltip
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconCheck, IconCopy, IconPhoto, IconSearch } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router'
import { api, ApiError, unwrap, type Attribute, type Schemas, type Value } from '../api/client'
import { groupTree, labelOf, useCategories, useDocumentType, useLocales } from '../api/model'
import { useMe } from '../session'
import { AttributeEditor, editKey, toPatch, type Edits } from '../components/AttributeEditor'
import { CategorySelect } from '../components/CategorySelect'
import { LinksEditor } from '../components/LinksEditor'
import { ValueInput } from '../components/ValueInput'
import { VariantsPanel } from '../components/VariantsPanel'
import { Thumb } from './Media'

type Product = Schemas['Product']
type TypeDetail = Schemas['DocumentType']
type Grouped = TypeDetail['attributes'][number]

/**
 * Fiche produit, comme celle du PIM Quable : en-tête avec les médias et le code, panneau d'informations à droite,
 * et les attributs rangés comme le modèle les groupe — groupes de niveau 1 en onglets, de niveau 2 en sous-onglets,
 * de niveau 3 en sections sur deux colonnes. Les attributs sans groupe restent dans un onglet à part (jusqu'à
 * 2 000 par type : recherche et pages). Chaque type de lien a son onglet, et les variantes aussi.
 * Valeurs dans une langue à la fois ; enregistrement avec contrôle de version.
 */
export function ProductPage() {
  const me = useMe()
  const code = decodeURIComponent(useParams().code!)
  const queries = useQueryClient()
  const product = useQuery({ queryKey: ['product', code], queryFn: () => unwrap(api.GET('/products/{code}', { params: { path: { code } } })) })
  const type = useDocumentType(product.data?.type)
  const { data: locales = [] } = useLocales()
  const { data: categories = [] } = useCategories()
  const [locale, setLocale] = useState<string | null>(null)
  const [edits, setEdits] = useState<Edits>({})
  const [category, setCategory] = useState<string | null | undefined>(undefined)
  const [linkEdits, setLinkEdits] = useState<Record<string, string[]>>({})
  const [active, setActive] = useState<boolean | undefined>(undefined)
  // Changer de fiche (lien vers une variante ou son produit) repart sans modification en cours.
  useEffect(() => { setEdits({}); setCategory(undefined); setLinkEdits({}); setActive(undefined) }, [code])
  useEffect(() => { if (!locale && locales.length) setLocale(locales.find((l) => l.code === 'fr_FR')?.code ?? locales[0]!.code) }, [locales])

  const dirty = Object.keys(edits).length > 0 || category !== undefined || Object.keys(linkEdits).length > 0 || active !== undefined
  const reset = () => { setEdits({}); setCategory(undefined); setLinkEdits({}); setActive(undefined) }
  const save = useMutation({
    mutationFn: () => unwrap(api.PATCH('/products/{code}', { params: { path: { code } }, body: {
      version: product.data!.version, ...toPatch(type.data!.attributes, edits), ...(category !== undefined ? { category } : {}),
      ...(Object.keys(linkEdits).length ? { links: linkEdits } : {}), ...(active !== undefined ? { active } : {})
    } })),
    onSuccess: (p) => {
      queries.setQueryData(['product', code], p)
      reset()
      if (p.parent) queries.invalidateQueries({ queryKey: ['variants', p.parent] })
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
  const t = type.data
  const readOnly = me.role === 'reader'
  const onEdit = (key: string, v: Value | null) => setEdits((e) => ({ ...e, [key]: v }))
  const onLinks = (lt: string, codes: string[]) => setLinkEdits((e) => {
    const next = { ...e, [lt]: codes }
    if ((p.links[lt] ?? []).join() === codes.join()) delete next[lt]
    return next
  })
  return (
    <Stack gap="md">
      <Group justify="space-between" align="center" mih={32}>
        {p.parent ? <Anchor component={Link} to={`/products/${encodeURIComponent(p.parent)}`} size="sm">← Produit {p.parent}</Anchor>
          : <Text size="sm" c="dimmed" className="q-breadcrumb">
              {/* Chemin du nœud interne, comme le fil d'Ariane du PIM Quable. */}
              {p.category ? (categories.find((c) => c.code === p.category)?.path ?? p.category).split('/').join(' / ') : <Anchor component={Link} to="/products" size="sm">← Produits</Anchor>}
            </Text>}
        {readOnly ? <Badge color="gray" variant="light" size="lg">Lecture seule</Badge> : (
          <Group gap="xs">
            <Button variant="default" disabled={!dirty} onClick={reset}>Annuler</Button>
            <Button disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>Enregistrer</Button>
          </Group>
        )}
      </Group>
      <Group align="flex-start" gap="lg" wrap="nowrap">
        <Stack style={{ flex: 1, minWidth: 0 }} gap="lg">
          <ProductHeader product={p} type={t} links={{ ...p.links, ...linkEdits }} />
          <Sheet product={p} type={t} locale={locale} edits={edits} onEdit={onEdit} linkEdits={linkEdits} onLinks={onLinks} readOnly={readOnly} />
        </Stack>
        <SidePanel product={p} type={t} locale={locale} locales={locales} onLocale={setLocale} readOnly={readOnly}
          category={category} onCategory={setCategory} active={active} onActive={setActive} />
      </Group>
    </Stack>
  )
}

/** Médias liés (premier type de lien vers des médias) : une grande vignette, des miniatures ; puis le code. */
function ProductHeader({ product: p, type, links }: { product: Product; type: TypeDetail; links: Record<string, string[]> }) {
  const assets = type.linkTypes.filter((l) => l.target === 'asset').flatMap((l) => links[l.code] ?? [])
  return (
    <Group align="flex-start" gap="md" wrap="nowrap">
      {assets.length > 1 && (
        <Stack gap={8}>
          {assets.slice(1, 3).map((code) => <Card key={code} withBorder p={6} radius="md"><AssetThumb code={code} size={56} /></Card>)}
          {assets.length > 3 && <Card withBorder p={6} radius="md" w={70} h={70}><Center h="100%"><Text size="xs" c="dimmed">+{assets.length - 3}</Text></Center></Card>}
        </Stack>
      )}
      <Card withBorder p={12} radius="md" className="q-product-media">
        {assets[0] ? <AssetThumb code={assets[0]} size={192} /> : <Center w={192} h={192} bg="gray.0" style={{ borderRadius: 4 }}><IconPhoto size={48} color="#98a2b3" stroke={1.2} /></Center>}
        {assets.length > 0 && <span className="q-product-media__count">{assets.length}</span>}
      </Card>
      <Stack gap={6} pt={4} style={{ minWidth: 0 }}>
        <Group gap={6} wrap="nowrap">
          {/* Le code, titre de la fiche (en italique bleu, comme dans le PIM Quable). */}
          <Text component="h1" className="q-product-code">{p.code}</Text>
          <CopyButton value={p.code}>
            {({ copied, copy }) => (
              <Tooltip label={copied ? 'Copié' : 'Copier le code'}>
                <ActionIcon variant="default" size="sm" onClick={copy} aria-label="Copier le code">{copied ? <IconCheck size={14} /> : <IconCopy size={14} />}</ActionIcon>
              </Tooltip>
            )}
          </CopyButton>
        </Group>
        <Group gap="xs">
          <Badge variant="light">{labelOf(type)}</Badge>
          {p.parent && <Badge variant="light" color="grape">variante n° {p.position}</Badge>}
          {!p.parent && type.variantType && <Badge variant="light" color="gray">{p.variants} variante{p.variants > 1 ? 's' : ''}</Badge>}
        </Group>
      </Stack>
    </Group>
  )
}

function AssetThumb({ code, size }: { code: string; size: number }) {
  const a = useQuery({ queryKey: ['media-detail', code], queryFn: () => unwrap(api.GET('/media/{code}', { params: { path: { code } } })), staleTime: 60_000 })
  return a.data ? <Thumb asset={a.data} size={size} /> : <Center w={size} h={size} bg="gray.0" />
}

/** Onglets de la fiche : groupes de niveau 1, liens, variantes, attributs sans groupe. */
function Sheet({ product: p, type, locale, edits, onEdit, linkEdits, onLinks, readOnly }: {
  product: Product; type: TypeDetail; locale: string; edits: Edits; onEdit: (key: string, v: Value | null) => void
  linkEdits: Record<string, string[]>; onLinks: (lt: string, codes: string[]) => void; readOnly: boolean
}) {
  const tree = useMemo(() => groupTree(type.groups), [type.groups])
  const tops = tree.filter((g) => g.depth === 0)
  // Seuls les groupes de niveau 3 rangent des attributs (règle du modèle) ; les autres sont « sans groupe ».
  const leaves = new Set(tree.filter((g) => g.depth === 2).map((g) => g.code))
  const loose = type.attributes.filter((a) => !a.group || !leaves.has(a.group))
  const tabs = [
    ...tops.map((g) => ({ value: `g:${g.code}`, label: labelOf(g, locale) })),
    ...(loose.length ? [{ value: 'loose', label: tops.length ? 'Autres attributs' : 'Attributs' }] : []),
    ...type.linkTypes.map((l) => ({ value: `l:${l.code}`, label: `${labelOf(l, locale)} (${(linkEdits[l.code] ?? p.links[l.code] ?? []).length})` })),
    ...(type.variantType && !p.parent ? [{ value: 'variants', label: `Variantes (${p.variants})` }] : [])
  ]
  const [tab, setTab] = useState<string | null>(tabs[0]?.value ?? null)
  if (!tabs.length) return <Text c="dimmed">Ce type ne porte encore aucun attribut.</Text>
  return (
    <Tabs value={tab} onChange={setTab} keepMounted={false} variant="outline" classNames={{ root: 'q-product-tabs' }}>
      <Tabs.List>
        {tabs.map((x) => <Tabs.Tab key={x.value} value={x.value}>{x.label}</Tabs.Tab>)}
      </Tabs.List>
      {tops.map((g) => (
        <Tabs.Panel key={g.code} value={`g:${g.code}`}>
          <GroupTab top={g.code} tree={tree} attributes={type.attributes} product={p} locale={locale} edits={edits} onEdit={onEdit} readOnly={readOnly} />
        </Tabs.Panel>
      ))}
      {loose.length > 0 && (
        <Tabs.Panel value="loose">
          <Box p="lg"><AttributeEditor attributes={loose} stored={p} edits={edits} locale={locale} readOnly={readOnly} onEdit={onEdit} /></Box>
        </Tabs.Panel>
      )}
      {type.linkTypes.map((l) => (
        <Tabs.Panel key={l.code} value={`l:${l.code}`}>
          <Box p="lg"><LinksEditor linkTypes={[l]} stored={p.links} edits={linkEdits} locale={locale} readOnly={readOnly} onChange={onLinks} /></Box>
        </Tabs.Panel>
      ))}
      {type.variantType && !p.parent && (
        <Tabs.Panel value="variants">
          <Box p="lg"><VariantsPanel product={p} variantType={type.variantType} locale={locale} readOnly={readOnly} /></Box>
        </Tabs.Panel>
      )}
    </Tabs>
  )
}

/** Un groupe de niveau 1 : ses groupes de niveau 2 en sous-onglets, avec une recherche ; leurs groupes de niveau 3 en sections. */
function GroupTab({ top, tree, attributes, product, locale, edits, onEdit, readOnly }: {
  top: string; tree: ReturnType<typeof groupTree<TypeDetail['groups'][number]>>; attributes: Grouped[]; product: Product; locale: string
  edits: Edits; onEdit: (key: string, v: Value | null) => void; readOnly: boolean
}) {
  const subs = tree.filter((g) => g.depth === 1 && g.parent === top)
  const [sub, setSub] = useState<string | null>(subs[0]?.code ?? null)
  const [search, setSearch] = useState('')
  const q = search.trim().toLowerCase()
  const sections = tree.filter((g) => g.depth === 2 && g.parent === sub)
  const fieldsOf = (group: string) => attributes.filter((a) => a.group === group && (!q || [a.code, ...Object.values(a.labels)].some((x) => x.toLowerCase().includes(q))))
  return (
    <Stack gap="lg" p="lg">
      <Group justify="space-between" wrap="nowrap">
        <Tabs value={sub} onChange={setSub} classNames={{ root: 'q-product-subtabs' }}>
          <Tabs.List>{subs.map((g) => <Tabs.Tab key={g.code} value={g.code}>{labelOf(g, locale)}</Tabs.Tab>)}</Tabs.List>
        </Tabs>
        <TextInput placeholder="Chercher un attribut" leftSection={<IconSearch size={16} />} w={290} value={search} onChange={(e) => setSearch(e.currentTarget.value)} />
      </Group>
      {!subs.length && <Text c="dimmed">Ce groupe n'a pas encore de sous-groupe.</Text>}
      <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="xl" verticalSpacing="xl">
        {sections.map((s) => {
          const fields = fieldsOf(s.code)
          if (q && !fields.length) return null
          return (
            <Stack key={s.code} gap="md">
              <Text className="q-section-title">{labelOf(s, locale)}</Text>
              {fields.map((a) => <Field key={a.code} attribute={a} product={product} locale={locale} edits={edits} onEdit={onEdit} readOnly={readOnly} />)}
              {!fields.length && <Text size="sm" c="dimmed">Aucun attribut dans cette section.</Text>}
            </Stack>
          )
        })}
      </SimpleGrid>
      {sub && !sections.length && <Text c="dimmed">Ce sous-groupe n'a pas encore de section.</Text>}
    </Stack>
  )
}

/** Un champ : libellé au-dessus (avec la langue pour un attribut traduit), saisie de 32 px. */
function Field({ attribute: a, product: p, locale, edits, onEdit, readOnly }: {
  attribute: Attribute; product: Product; locale: string; edits: Edits; onEdit: (key: string, v: Value | null) => void; readOnly: boolean
}) {
  const key = editKey(a, locale)
  const value = key in edits ? edits[key] : a.localizable ? p.translations[locale]?.[a.code] : p.values[a.code]
  return (
    <Stack gap={6}>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Text component="label" className="q-field-label">{labelOf(a, locale)}</Text>
        <Group gap={4}>
          {key in edits && <Badge size="xs" color="yellow" variant="light">modifié</Badge>}
          {a.localizable && <Badge size="xs" variant="outline" color="gray">{locale}</Badge>}
        </Group>
      </Group>
      <ValueInput attribute={a} value={value} locale={locale} size="sm" readOnly={readOnly} label={a.code} onChange={(v) => onEdit(key, v)} />
    </Stack>
  )
}

/** Panneau de droite : informations du produit, langue, complétudes, dernière modification. */
function SidePanel({ product: p, type, locale, locales, onLocale, readOnly, category, onCategory, active, onActive }: {
  product: Product; type: TypeDetail; locale: string; locales: Schemas['Locale'][]; onLocale: (l: string) => void; readOnly: boolean
  category: string | null | undefined; onCategory: (c: string | null | undefined) => void; active: boolean | undefined; onActive: (a: boolean | undefined) => void
}) {
  return (
    <Card withBorder radius="lg" p={0} className="q-side-panel">
      <Accordion multiple defaultValue={['info', 'locale', 'completeness', 'edited']} classNames={{ control: 'q-side-panel__control', label: 'q-side-panel__title' }}>
        <Accordion.Item value="info">
          <Accordion.Control>Informations produit</Accordion.Control>
          <Accordion.Panel>
            <Stack gap="sm">
              <Group gap={6}><Text size="sm" c="dimmed">Type :</Text><Text size="sm" fw={700} c="#475467">{p.type}</Text></Group>
              {p.parent ? (
                <>
                  <Group gap={6}><Text size="sm" c="dimmed">Produit :</Text><Anchor component={Link} to={`/products/${encodeURIComponent(p.parent)}`} size="sm" ff="monospace">{p.parent}</Anchor></Group>
                  <Switch label="Active" checked={active ?? p.active} disabled={readOnly}
                    onChange={(e) => onActive(e.currentTarget.checked === p.active ? undefined : e.currentTarget.checked)} />
                </>
              ) : (
                <CategorySelect label="Nœud interne" leavesOnly placeholder="Non rangé" value={category === undefined ? p.category : category}
                  onChange={(v) => onCategory(v === p.category ? undefined : v)} />
              )}
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
        <Accordion.Item value="locale">
          <Accordion.Control>Langue des valeurs</Accordion.Control>
          <Accordion.Panel>
            <Select value={locale} onChange={(v) => v && onLocale(v)} allowDeselect={false} aria-label="Langue des valeurs traduites"
              data={locales.map((l) => ({ value: l.code, label: l.fallback ? `${l.code} (repli ${l.fallback})` : l.code }))} />
          </Accordion.Panel>
        </Accordion.Item>
        <Accordion.Item value="completeness">
          <Accordion.Control>Complétude</Accordion.Control>
          <Accordion.Panel>
            {!type.completeness.length && <Text size="xs" c="dimmed">Aucune complétude pour ce type.</Text>}
            <Stack gap="md">
              {type.completeness.map((c) => {
                const r = p.completeness[c.code]?.[locale]
                if (!r) return null
                const color = r.percent === 100 ? 'green' : r.percent >= 50 ? 'yellow' : 'red'
                const missing = r.missing.length + r.missingLinks.length
                return (
                  <Popover key={c.code} width={280} withArrow position="left" disabled={!missing}>
                    <Popover.Target>
                      <Stack gap={4} style={{ cursor: missing ? 'pointer' : undefined }} aria-label={`Complétude ${labelOf(c, locale)} ${r.percent} %`}>
                        <Text size="sm" c="#475467">{labelOf(c, locale)}</Text>
                        <Group gap="sm" wrap="nowrap">
                          <Progress value={r.percent} color={color} size="sm" style={{ flex: 1 }} />
                          <Text size="lg" fw={500} w={44} ta="right">{r.percent} %</Text>
                        </Group>
                      </Stack>
                    </Popover.Target>
                    <Popover.Dropdown>
                      <Text size="sm" fw={600} mb={4}>À remplir</Text>
                      {r.missing.map((code) => {
                        const a = type.attributes.find((x) => x.code === code)
                        return <Text key={code} size="sm">{a ? labelOf(a, locale) : code}</Text>
                      })}
                      {r.missingLinks.map((l) => {
                        const lt = type.linkTypes.find((x) => x.code === l.type)
                        return <Text key={l.type} size="sm">{lt ? labelOf(lt, locale) : l.type} : {l.have} sur {l.need}</Text>
                      })}
                    </Popover.Dropdown>
                  </Popover>
                )
              })}
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
        <Accordion.Item value="edited">
          <Accordion.Control>Dernière modification</Accordion.Control>
          <Accordion.Panel>
            <Text size="sm">Version {p.version}</Text>
            <Text size="xs" c="dimmed">modifié le {new Date(p.updatedAt).toLocaleString('fr-FR')}</Text>
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </Card>
  )
}
