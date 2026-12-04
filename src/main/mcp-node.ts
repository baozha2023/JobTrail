import { DiscoveryBrokerClient } from './discovery/broker'
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio'
import { ConfigLoadError, ConfigService, type AppPaths } from './config'
import { createJobTrailMcpServer } from './mcp/server'
import { createServiceContainer } from './service-container'
import { DatabaseVersionError, INCOMPATIBLE_DATA_EXIT_CODE } from './database'
import { mcpSessionDirectory, updateFreezePath } from './update-freeze'
import { restoreDirectory } from './backup-restore'
import { captureError, recordEvent } from './diagnostics'

function requiredEnvironment(name: 'JOBTRAIL_MCP_ROOT' | 'JOBTRAIL_MCP_VERSION'): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required MCP environment: ${name}`)
  return value
}

function appPaths(root: string): AppPaths {
  return {
    root,
    config: path.join(root, 'config.json'),
    data: path.join(root, 'data'),
    database: path.join(root, 'data', 'zhiji.db'),
    resumes: path.join(root, 'resumes'),
    chatUploads: path.join(root, 'chat-uploads'),
  }
}

const version = requiredEnvironment('JOBTRAIL_MCP_VERSION')
const paths = appPaths(path.resolve(requiredEnvironment('JOBTRAIL_MCP_ROOT')))
const freezePath = updateFreezePath(paths.root)
if (fs.existsSync(freezePath) || fs.existsSync(restoreDirectory(paths.root))) process.exit(75)
const leaseDirectory = mcpSessionDirectory(paths.root)
fs.mkdirSync(leaseDirectory, { recursive: true })
const leasePath = path.join(leaseDirectory, `${process.pid}-${randomUUID()}`)
fs.writeFileSync(leasePath, '', { flag: 'wx' })
process.once('exit', () => {
  try {
    fs.rmSync(leasePath, { force: true })
  } catch (error) {
    captureError(error, { operation: 'mcp.lease-cleanup' })
  }
})
if (fs.existsSync(freezePath) || fs.existsSync(restoreDirectory(paths.root))) process.exit(75)
let config: ConfigService
let container: ReturnType<typeof createServiceContainer>
try {
  config = new ConfigService(paths)
  container = createServiceContainer(paths, false, { config })
} catch (error) {
  if (error instanceof ConfigLoadError || error instanceof DatabaseVersionError) {
    captureError(error, { operation: 'mcp.initialize' })
    process.exit(INCOMPATIBLE_DATA_EXIT_CODE)
  }
  throw error
}
const discoveryClient = new DiscoveryBrokerClient(paths.root)
container.services.discovery.live = discoveryClient
let handle: StdioServerHandle | undefined
let closing = false
let freezeTimer: ReturnType<typeof setInterval> | undefined

async function close(exitCode = 0): Promise<void> {
  if (closing) return
  closing = true
  discoveryClient.close()
  if (freezeTimer) clearInterval(freezeTimer)
  try {
    await handle?.close()
  } catch (error) {
    captureError(error, { operation: 'mcp.transport-close' })
    exitCode = 1
  }
  try {
    await container.services.web.dispose()
  } catch (error) {
    captureError(error, { operation: 'mcp.web-close' })
    exitCode = 1
  }
  try {
    container.database.close()
  } catch (error) {
    captureError(error, { operation: 'mcp.database-close' })
    exitCode = 1
  }
  try {
    fs.rmSync(leasePath, { force: true })
  } catch (error) {
    captureError(error, { operation: 'mcp.lease-cleanup' })
    exitCode = 1
  }
  process.exitCode = exitCode
}

try {
  handle = serveStdio(
    () =>
      createJobTrailMcpServer({
        version,
        unitOfWork: container.unitOfWork,
        services: container.services,
        config,
      }),
    {
      legacy: 'serve',
      onerror: (error) => captureError(error, { operation: 'mcp.protocol' }),
    },
  )
} catch (error) {
  container.database.close()
  throw error
}

process.stdin.once('end', () => void close(0))
process.once('SIGINT', () => void close(0))
process.once('SIGTERM', () => void close(0))
process.once('uncaughtException', (error) => {
  captureError(error, { operation: 'process.uncaught', level: 'fatal' })
  void close(1)
})
process.once('unhandledRejection', (error) => {
  captureError(error, { operation: 'process.unhandled-rejection', level: 'fatal' })
  void close(1)
})
freezeTimer = setInterval(() => {
  if (fs.existsSync(freezePath)) void close(75)
}, 500)
freezeTimer.unref?.()
recordEvent({ operation: 'startup.mcp', outcome: 'succeeded' })
