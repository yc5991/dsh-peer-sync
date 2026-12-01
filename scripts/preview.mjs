import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, peer: { type: 'string' }, port: { type: 'string' } } })
if (!values['dry-run'] || !values.peer || !/^\d{1,5}$/.test(values.port || '') || +values.port > 65535 || +values.port < 1) {
  console.error('Usage: npm run preview -- --dry-run --peer NAME --port LOCAL_DSH_WEB_PORT')
  process.exit(2)
}
try {
  const url = new URL('/api/peer-sync/preview', 'http://127.0.0.1:' + values.port)
  url.searchParams.set('peer', values.peer)
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) })
  const body = await response.json()
  if (!response.ok || !body.ok) throw new Error(body.reason || 'Preview unavailable')
  console.log(JSON.stringify(body.differences, null, 2))
} catch (error) {
  console.error('Preview failed:', error.message)
  process.exitCode = 1
}
