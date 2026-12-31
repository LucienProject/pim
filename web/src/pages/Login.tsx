import { Alert, Button, Center, Paper, PasswordInput, Stack, Text, Title } from '@mantine/core'
import { useState } from 'react'

/** Connexion par jeton d'API : vérifié par un premier appel avant d'être gardé dans le navigateur. */
export function Login({ onLogin }: { onLogin: (token: string) => void }) {
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const r = await fetch('/v1/locales', { headers: { Authorization: `Bearer ${token.trim()}` } })
      if (r.ok) onLogin(token.trim())
      else setError(r.status === 401 ? 'Jeton invalide ou révoqué.' : `L'API répond ${r.status}.`)
    } catch {
      setError("L'API ne répond pas.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Center h="100vh" bg="gray.0">
      <Paper withBorder shadow="sm" p="xl" w={420} component="form" onSubmit={submit}>
        <Stack>
          <Title order={2}>PIM</Title>
          <Text c="dimmed" size="sm">Collez un jeton d'API, créé par <code>node src/cli.ts token --name …</code></Text>
          <PasswordInput label="Jeton" placeholder="pim_…" value={token} onChange={(e) => setToken(e.currentTarget.value)} required autoFocus />
          {error && <Alert color="red">{error}</Alert>}
          <Button type="submit" loading={busy}>Se connecter</Button>
        </Stack>
      </Paper>
    </Center>
  )
}
