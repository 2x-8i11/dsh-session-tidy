// Test-only read-only observer. It records real Host state; it never emulates
// the plugin, injects a DOM response, or changes the candidate package.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

export const name = 'session-tidy-integration-observer'
export const inject = []

const PACKAGE_NAME = '@2x-8i11/dsh-session-tidy'

function headerValue(req, field) {
  const headers = req && req.headers
  if (!headers || typeof headers !== 'object') return undefined
  const value = headers[field]
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
}

function fallbackRejection(req) {
  if (headerValue(req, 'sec-fetch-site') === 'cross-site') return 403
  const host = headerValue(req, 'host')
  if (host === undefined || host === '') return 403
  const origin = headerValue(req, 'origin')
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== host) return 403
    } catch {
      return 403
    }
  }
  const hostname = host.replace(/:\d+$/, '').toLowerCase()
  const loopback = hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
  return loopback ? undefined : 403
}

function rejectionFor(ctx, req) {
  try {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    if (connection && typeof connection.requestRejection === 'function') return connection.requestRejection(req)
  } catch {
    /* fall through to the same local loopback fence as the plugin */
  }
  return fallbackRejection(req)
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.headersSent) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

export function apply(ctx) {
  ctx.inject(['tools', 'webServer'], (sub) => {
    const web = (typeof sub.get === 'function' ? sub.get('webServer') : undefined) ?? sub.webServer
    if (!web || typeof web.register !== 'function') {
      ctx.logger?.warn?.('session-tidy-integration-observer: no webServer')
      return
    }
    const route = (routePath, fn) => sub.effect(() => web.register({
      kind: 'exact',
      path: routePath,
      handler: async (req, res) => {
        const rejection = rejectionFor(ctx, req)
        if (rejection !== undefined) {
          if (!res.writableEnded && !res.headersSent) {
            res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          }
          return
        }
        try {
          await fn(req, res)
        } catch (error) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }))

    route('/__session-tidy-integration__/state', async (_req, res) => {
      const profile = (typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined) ?? ctx.profileContext
      if (!profile) throw new Error('profileContext is unavailable')
      const entries = sub.tools.getAll()
      const names = entries.map((entry) => String(entry?.name ?? ''))
      const cleanupEntries = entries.filter((entry) => entry?.name === 'cleanup_files')
      // The observer itself may be linked from the test tools directory; the
      // candidate must still resolve from this isolated profile's own install.
      const requireFromProfile = createRequire(path.join(profile.dir, 'package.json'))
      const manifestPath = requireFromProfile.resolve(PACKAGE_NAME + '/package.json')
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      const realPackageDir = fs.realpathSync.native(path.dirname(manifestPath))
      sendJson(res, 200, {
        schema: 1,
        process: {
          platform: process.platform,
          arch: process.arch,
          node: process.versions.node,
          pid: process.pid,
        },
        profile: {
          name: profile.name,
          dir: profile.dir,
          home: profile.home,
          cwd: profile.cwd,
          runtimeVersion: profile.runtimeVersion,
          startedBundles: [...profile.startedBundles],
          installAnchor: profile.installAnchor,
          overlayPaths: [...(profile.overlayPaths ?? [])],
        },
        candidate: {
          resolvedManifestPath: manifestPath,
          realPackageDir,
          name: manifest.name,
          version: manifest.version,
          dependencies: manifest.dependencies ?? {},
          optionalDependencies: manifest.optionalDependencies ?? {},
          peerDependencies: manifest.peerDependencies ?? {},
          dsh: manifest.dsh ?? null,
        },
        tools: {
          count: entries.length,
          names,
          cleanupFiles: {
            present: cleanupEntries.length > 0,
            count: cleanupEntries.length,
            description: cleanupEntries[0]?.description ?? null,
          },
        },
      })
    })
  })
}
