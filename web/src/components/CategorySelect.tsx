import { Select, type SelectProps } from '@mantine/core'
import { useMemo } from 'react'
import { categoryLabel, leaves, useCategories } from '../api/model'

/** Choix d'un nœud de l'arborescence interne, par chemin. `leavesOnly` : seuls les nœuds qui peuvent recevoir des produits. */
export function CategorySelect({ value, onChange, leavesOnly, exclude, ...props }: Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null; onChange: (code: string | null) => void; leavesOnly?: boolean; exclude?: string
}) {
  const { data = [] } = useCategories()
  const options = useMemo(() => {
    const allowed = leavesOnly ? leaves(data) : null
    return data
      .filter((c) => (!allowed || allowed.has(c.code)) && (!exclude || (c.code !== exclude && !c.path.split('/').includes(exclude))))
      .map((c) => ({ value: c.code, label: `${c.path}${c.labels.fr_FR ? ` — ${categoryLabel(c)}` : ''}` }))
  }, [data, leavesOnly, exclude])
  return <Select searchable clearable limit={200} nothingFoundMessage="Aucun nœud" data={options} value={value} onChange={onChange} {...props} />
}
