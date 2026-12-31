import { AppShell, Burger, Button, Group, NavLink, Text } from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { IconBinaryTree, IconDownload, IconPackage, IconSchema, IconUpload } from '@tabler/icons-react'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { BrowserRouter, Navigate, NavLink as RouterLink, Route, Routes } from 'react-router'
import { getToken, setToken, whenUnauthorized } from './api/client'
import { Categories } from './pages/Categories'
import { Exports } from './pages/Exports'
import { ImportDetail } from './pages/ImportDetail'
import { Imports } from './pages/Imports'
import { Login } from './pages/Login'
import { Model } from './pages/Model'
import { ProductPage } from './pages/Product'
import { Products } from './pages/Products'

const NAV = [
  { to: '/products', label: 'Produits', icon: IconPackage },
  { to: '/categories', label: 'Arborescence', icon: IconBinaryTree },
  { to: '/imports', label: 'Imports', icon: IconUpload },
  { to: '/exports', label: 'Exports', icon: IconDownload },
  { to: '/model', label: 'Modèle', icon: IconSchema }
]

export function App() {
  const [token, setLocalToken] = useState(getToken())
  const queries = useQueryClient()
  const logout = () => { setToken(null); setLocalToken(null); queries.clear() }
  useEffect(() => whenUnauthorized(logout), [])
  if (!token) return <Login onLogin={(t) => { setToken(t); setLocalToken(t) }} />
  return (
    <BrowserRouter>
      <Shell onLogout={logout}>
        <Routes>
          <Route path="/" element={<Navigate to="/products" replace />} />
          <Route path="/products" element={<Products />} />
          <Route path="/products/:code" element={<ProductPage />} />
          <Route path="/categories" element={<Categories />} />
          <Route path="/imports" element={<Imports />} />
          <Route path="/imports/:id" element={<ImportDetail />} />
          <Route path="/exports" element={<Exports />} />
          <Route path="/model" element={<Model />} />
          <Route path="*" element={<Navigate to="/products" replace />} />
        </Routes>
      </Shell>
    </BrowserRouter>
  )
}

function Shell({ children, onLogout }: { children: React.ReactNode; onLogout: () => void }) {
  const [opened, { toggle }] = useDisclosure()
  return (
    <AppShell header={{ height: 56 }} navbar={{ width: 220, breakpoint: 'sm', collapsed: { mobile: !opened } }} padding="lg">
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="sm">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <Text fw={700} size="lg">PIM</Text>
          </Group>
          <Button variant="subtle" color="gray" onClick={onLogout}>Se déconnecter</Button>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="sm">
        {NAV.map(({ to, label, icon: Icon }) => (
          <NavLink key={to} component={RouterLink} to={to} label={label} leftSection={<Icon size={18} stroke={1.6} />} />
        ))}
      </AppShell.Navbar>
      <AppShell.Main>{children}</AppShell.Main>
    </AppShell>
  )
}
