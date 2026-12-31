import { Alert, Anchor, Button, Card, Code, Grid, Group, Loader, Select, SimpleGrid, Stack, Table, Text, Title } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router'
import { api, download, unwrap, type Import, type ImportTarget } from '../api/client'
import { labelOf, useAttributes, useDocumentTypes, useLocales } from '../api/model'
import { StatusBadge } from '../components/Status'

type Options = NonNullable<Import['options']>
const FIELDS: Record<Import['kind'], [string, string][]> = {
  products: [['code', 'Code produit'], ['type', 'Type'], ['category', 'Nœud interne'], ['parent', 'Produit parent (variantes)'], ['active', 'Active (variantes)']],
  categories: [['code', 'Code du nœud'], ['parent', 'Parent'], ['position', 'Position'], ['active', 'Actif'], ['type', 'Type du nœud'], ['label', 'Libellé']],
  options: [['attribute', 'Attribut (liste)'], ['code', 'Code de la valeur'], ['label', 'Libellé'], ['description', 'Description']],
  media: [['code', 'Code du média'], ['url', 'URL du fichier'], ['file_name', 'Nom du fichier'], ['name', 'Nom affiché'], ['type', 'Type de média'],
    ['folder', "Nœud de l'arbre des médias"], ['tags', 'Étiquettes (séparées par « | »)']]
}
export const KIND_NAMES: Record<Import['kind'], string> = { products: 'Produits', categories: 'Arborescence', options: 'Listes de valeurs', media: 'Médias' }

/** Cible d'une colonne, décomposée pour l'écran : quoi (champ ou attribut) et, si besoin, la langue. */
const what = (t: ImportTarget) => ('link' in t ? `link:${t.link}` : 'attribute' in t ? `attr:${t.attribute}` : t.field)
const localeOf = (t: ImportTarget) => ('locale' in t ? t.locale ?? null : null)

export function ImportDetail() {
  const id = Number(useParams().id)
  const queries = useQueryClient()
  const run = useQuery({
    queryKey: ['import', id], queryFn: () => unwrap(api.GET('/imports/{id}', { params: { path: { id } } })),
    refetchInterval: (q) => (q.state.data?.status === 'running' || q.state.data?.status === 'queued' ? 1000 : false)
  })
  const { data: attributes = [] } = useAttributes()
  const { data: locales = [] } = useLocales()
  const { data: types = [] } = useDocumentTypes()
  const [mapping, setMapping] = useState<Record<string, ImportTarget>>({})
  const [options, setOptions] = useState<Options>({})
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => { if (run.data && run.data.status !== 'running' && run.data.status !== 'queued') { setMapping(run.data.mapping); setOptions(run.data.options) } }, [run.data?.status, run.data?.id])

  const byCode = useMemo(() => new Map(attributes.map((a) => [a.code, a])), [attributes])
  // Types de lien des types de produit et de variante (ou de nœud, selon l'import) : cibles possibles d'une colonne link[…].
  const wanted = { products: ['product', 'variant'], categories: ['category'], options: ['value'], media: ['asset'] }[run.data?.kind ?? 'products']
  const kindTypes = types.filter((x) => wanted.includes(x.kind))
  const details = useQueries({ queries: kindTypes.map((x) => ({
    queryKey: ['document-type', x.code], staleTime: 5 * 60_000,
    queryFn: () => unwrap(api.GET('/document-types/{code}', { params: { path: { code: x.code } } }))
  })) })
  const linkCodes = [...new Set(details.flatMap((d) => d.data?.linkTypes.map((l) => l.code) ?? []))].sort()
  const targets = useMemo(() => run.data ? [
    { group: 'Champs', items: [{ value: 'ignore', label: 'Ignorer la colonne' }, ...FIELDS[run.data.kind].map(([value, label]) => ({ value, label }))] },
    // Une valeur de liste n'a pas d'attributs.
    ...(run.data.kind === 'options' ? [] : [{ group: 'Attributs', items: attributes.map((a) => ({ value: `attr:${a.code}`, label: labelOf(a) === a.code ? a.code : `${labelOf(a)} (${a.code})` })) }]),
    ...(linkCodes.length ? [{ group: 'Liens (codes séparés par « | »)', items: linkCodes.map((code) => ({ value: `link:${code}`, label: `Liens ${code}` })) }] : [])
  ] : [], [attributes, run.data?.kind, linkCodes.join()])

  const saveMapping = async () => {
    setProblem(null)
    try {
      const saved = await unwrap(api.PATCH('/imports/{id}', { params: { path: { id } }, body: { mapping, options } }))
      queries.setQueryData(['import', id], saved)
      return true
    } catch (e) {
      setProblem((e as Error).message)
      return false
    }
  }
  const start = useMutation({
    mutationFn: async (dryRun: boolean) => {
      if (!(await saveMapping())) return
      await unwrap(api.POST('/imports/{id}/run', { params: { path: { id } }, body: { dryRun } }))
      await queries.invalidateQueries({ queryKey: ['import', id] })
    },
    onError: (e) => notifications.show({ color: 'red', message: e.message, autoClose: false })
  })

  if (run.error) return <Alert color="red">{run.error.message}</Alert>
  if (!run.data) return <Loader />
  const r = run.data
  const running = r.status === 'running' || r.status === 'queued'
  const setTarget = (column: string, value: string | null, locale: string | null) => {
    let t: ImportTarget = { field: 'ignore' }
    if (value?.startsWith('link:')) t = { link: value.slice(5) }
    else if (value?.startsWith('attr:')) {
      const a = byCode.get(value.slice(5))!
      t = a.localizable ? { attribute: a.code, locale: locale ?? locales[0]?.code ?? '' } : { attribute: a.code }
    } else if (value === 'label' || value === 'description') t = { field: value, locale: locale ?? locales[0]?.code ?? '' }
    else if (value) t = { field: value as 'code' }
    setMapping({ ...mapping, [column]: t })
  }

  return (
    <Stack>
      <div>
        <Anchor component={Link} to="/imports" size="sm">← Imports</Anchor>
        <Group gap="sm">
          <Title order={2}>{r.fileName}</Title>
          <StatusBadge status={r.status} dryRun={r.dryRun} />
        </Group>
        <Text size="sm" c="dimmed">
          {KIND_NAMES[r.kind]} · {r.format.toUpperCase()}
          {r.analysis.separator && ` · séparateur « ${r.analysis.separator === '\t' ? 'tabulation' : r.analysis.separator} » · ${r.analysis.encoding}`}
        </Text>
      </div>

      {r.counts && (
        <SimpleGrid cols={{ base: 2, sm: 5 }}>
          {([['rows', 'Lignes lues'], ['created', 'Créés'], ['updated', 'Modifiés'], ['unchanged', 'Inchangés'], ['failed', 'En erreur']] as const).map(([k, label]) => (
            <Card withBorder key={k} p="sm">
              <Text size="xs" c="dimmed">{label}</Text>
              <Text size="xl" fw={700} c={k === 'failed' && r.counts![k] ? 'red' : undefined}>{r.counts![k].toLocaleString('fr-FR')}</Text>
            </Card>
          ))}
        </SimpleGrid>
      )}
      {running && <Group><Loader size="sm" /><Text>Import en cours…</Text></Group>}
      {r.error && <Alert color="red" title="Import interrompu">{r.error}</Alert>}
      {r.status !== 'draft' && !running && r.dryRun && <Alert color="blue">Vérification seulement : rien n'a été enregistré.</Alert>}

      {r.errors && r.errors.length > 0 && (
        <Card withBorder>
          <Group justify="space-between" mb="sm">
            <Text fw={600}>Erreurs ({r.counts?.failed.toLocaleString('fr-FR')} lignes)</Text>
            <Button variant="light" size="xs" onClick={() => download(`/imports/${id}/errors`, `import-${id}-erreurs.csv`)}>Télécharger le rapport complet</Button>
          </Group>
          <Table striped>
            <Table.Thead><Table.Tr><Table.Th>Ligne</Table.Th><Table.Th>Colonne</Table.Th><Table.Th>Code</Table.Th><Table.Th>Message</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {r.errors.map((e, i) => (
                <Table.Tr key={i}><Table.Td>{e.line}</Table.Td><Table.Td>{e.column ?? '—'}</Table.Td><Table.Td ff="monospace">{e.code ?? '—'}</Table.Td><Table.Td>{e.message}</Table.Td></Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Card>
      )}

      <Grid>
        <Grid.Col span={{ base: 12, lg: 8 }}>
          <Card withBorder>
            <Text fw={600} mb="xs">Correspondance des colonnes</Text>
            {r.analysis.unknown.length > 0 && <Text size="sm" c="orange" mb="xs">Colonnes non reconnues, ignorées sauf si vous leur donnez une cible : {r.analysis.unknown.join(', ')}</Text>}
            <Table verticalSpacing={6}>
              <Table.Thead><Table.Tr><Table.Th>Colonne</Table.Th><Table.Th>Exemples</Table.Th><Table.Th w="45%">Cible</Table.Th></Table.Tr></Table.Thead>
              <Table.Tbody>
                {r.analysis.header.map((column, i) => {
                  const t = mapping[column] ?? { field: 'ignore' }
                  const value = what(t)
                  const needsLocale = value === 'label' || value === 'description' || (value.startsWith('attr:') && byCode.get(value.slice(5))?.localizable)
                  return (
                    <Table.Tr key={column}>
                      <Table.Td ff="monospace" fz="sm">{column}</Table.Td>
                      <Table.Td><Text size="xs" c="dimmed" lineClamp={2}>{r.analysis.samples.map((s) => s[i]).filter(Boolean).slice(0, 3).join(' · ')}</Text></Table.Td>
                      <Table.Td>
                        <Group gap="xs" wrap="nowrap">
                          <Select size="xs" searchable limit={100} data={targets} value={value} disabled={running} style={{ flex: 1 }} aria-label={`Cible de ${column}`}
                            onChange={(v) => setTarget(column, v, localeOf(t))} c={value === 'ignore' ? 'dimmed' : undefined} />
                          {needsLocale && <Select size="xs" w={110} data={locales.map((l) => l.code)} value={localeOf(t)} disabled={running} aria-label={`Langue de ${column}`}
                            onChange={(l) => setTarget(column, value, l)} />}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  )
                })}
              </Table.Tbody>
            </Table>
          </Card>
        </Grid.Col>
        <Grid.Col span={{ base: 12, lg: 4 }}>
          <Card withBorder>
            <Stack gap="sm">
              <Text fw={600}>Options</Text>
              {r.kind === 'products' && <Select label="Type des produits créés" description="Si le fichier n'a pas de colonne type" clearable disabled={running}
                data={types.filter((t) => t.kind !== 'category').map((t) => ({ value: t.code, label: `${labelOf(t)}${t.kind === 'variant' ? ' (variantes)' : ''}` }))} value={options.type ?? null}
                onChange={(v) => setOptions({ ...options, type: v ?? undefined })} />}
              <Select label="Cellules vides" disabled={running} allowDeselect={false} value={options.emptyValues ?? 'ignore'}
                data={[{ value: 'ignore', label: 'Ne rien changer' }, { value: 'erase', label: 'Effacer la valeur' }]}
                onChange={(v) => setOptions({ ...options, emptyValues: v as Options['emptyValues'] })} />
              {r.kind !== 'options' && <><Select label="Séparateur décimal" disabled={running} allowDeselect={false} value={options.decimalSeparator ?? '.'}
                data={[{ value: '.', label: 'Point (12.5)' }, { value: ',', label: 'Virgule (12,5)' }]}
                onChange={(v) => setOptions({ ...options, decimalSeparator: v as Options['decimalSeparator'] })} />
              <Select label="Format des dates" disabled={running} allowDeselect={false} value={options.dateFormat ?? 'YYYY-MM-DD'}
                data={['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY']} onChange={(v) => setOptions({ ...options, dateFormat: v as Options['dateFormat'] })} /></>}
              {problem && <Alert color="red" title="Correspondance refusée"><Code block>{problem}</Code></Alert>}
              <Group grow mt="xs">
                <Button variant="light" disabled={running} loading={start.isPending && start.variables} onClick={() => start.mutate(true)}>Vérifier</Button>
                <Button disabled={running} loading={start.isPending && !start.variables} onClick={() => start.mutate(false)}>Importer</Button>
              </Group>
              <Text size="xs" c="dimmed">« Vérifier » applique toutes les règles, puis annule : rien n'est enregistré.</Text>
            </Stack>
          </Card>
        </Grid.Col>
      </Grid>
    </Stack>
  )
}
