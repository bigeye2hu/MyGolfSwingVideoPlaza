import {primary} from './station-config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const channel = primary.url
const sample = primary.manualSample

function authorizedIds(home) {
  const ids = new Set(sample?[sample]:[])
  const statePath = path.join(home, 'channel-state.json')
  if (channel && fs.existsSync(statePath)) {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (state.channel !== channel) throw Error('频道检查点来源不符')
    for (const id of [...state.frontier, ...state.pending.map(row => row.id)]) {
      if (/^[a-zA-Z0-9_-]{11}$/.test(id)) ids.add(id)
    }
  }
  return [...ids]
}

function local(p) {
  return typeof p === 'string' && /^[a-z]:[\\/]/i.test(p)
}

function outputFor(row) {
  // A bare filename is meaningful only with an explicit absolute directory.
  // Never walk the user's video library or match on a display title.
  const filename = row.finishfilename && path.basename(row.finishfilename).toLowerCase()
  const candidates = [row.finishfilename].filter(local)
  if (local(row.savepath) && (!filename || path.basename(row.savepath).toLowerCase() === filename))
    candidates.push(row.savepath)
  if (row.finishfilename && path.basename(row.finishfilename) === row.finishfilename &&
      path.extname(row.finishfilename).toLowerCase() === '.mp4') {
    for (const dir of [row.dlfolder, row.savepath].filter(local)) {
      if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
        candidates.push(path.join(dir, row.finishfilename))
    }
  }
  const matches = new Map()
  for (const p of candidates) {
    if (path.extname(p).toLowerCase() !== '.mp4' || !fs.lstatSync(p, { throwIfNoEntry: false })?.isFile()) continue
    const real = fs.realpathSync(p)
    matches.set(real.toLowerCase(), real)
  }
  return matches.size === 1 ? matches.values().next().value : null
}

export function readCompleted(database, home) {
  const ids = authorizedIds(home)
  const matches = []
  const unresolved = []
  if (!fs.existsSync(database)) return { matches, unresolved, available: false }
  const app = new DatabaseSync(database, { readOnly: true })
  try {
    app.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=3000')
    for (let i = 0; i < ids.length; i += 100) {
      const allowed = new Map()
      for (const id of ids.slice(i, i + 100)) {
        for (const prefix of ['https://www.youtube.com/watch?v=', 'https://youtube.com/watch?v=',
          'https://youtu.be/', 'https://www.youtube.com/shorts/', 'https://www.youtube.com/live/']) {
          allowed.set(prefix + id, id)
        }
      }
      const placeholders = Array.from(allowed, () => '?').join(',')
      const rows = app.prepare(`SELECT url,dlfolder,savepath,finishfilename FROM dldata
        WHERE isfinished=1 AND url IN (${placeholders})`).all(...allowed.keys())
      for (const row of rows) {
        const id = allowed.get(row.url)
        const p = outputFor(row)
        if (p) matches.push({ p, source: 'youtube:' + id })
        else unresolved.push(id)
      }
    }
    return { matches, unresolved, available: true }
  } finally { app.close() }
}
