/**
 * StorageLayer
 *
 * Wraps Autobase + Hyperbee (the "Autobee" pattern) with a typed API.
 *
 * Key design decisions:
 * - All writes are appends to the local writer core (never mutate)
 * - Updates are new put ops; the apply function uses last-writer-wins by key
 * - The vector index is NOT stored here — it's a local derived artifact
 * - Audio/image file paths are stored as refs only; binary files stay local
 *
 * Key structure: "<entityType>/<uuid>"
 * Secondary indexes:
 *   "idx/ts/<entityType>/<isoTimestamp>/<uuid>"  — for time-range queries
 *   "idx/src/<sourceRecordId>/<entityType>/<uuid>" — for provenance lookups
 */

import Corestore from 'corestore'
import Autobase from 'autobase'
import Hyperbee from 'hyperbee'
import Hyperswarm from 'hyperswarm'
import { pack, unpack } from 'msgpackr'
import { v4 as uuidv4 } from 'uuid'
import {
  type Memory, type Person, type Place,
  type Event, type Task, type SourceRecord,
  type Relationship, type EntityType,
  MemorySchema, PersonSchema, PlaceSchema,
  EventSchema, TaskSchema, SourceRecordSchema, RelationshipSchema,
  WriteOpSchema, type WriteOp,
} from '../schema/entities.js'

// ─── Types ───────────────────────────────────────────────────────────────────

type EntityMap = {
  memory: Memory
  person: Person
  place: Place
  event: Event
  task: Task
  sourceRecord: SourceRecord
  relationship: Relationship
}

type AnyEntity = EntityMap[keyof EntityMap]

interface StorageOptions {
  storagePath: string
  deviceId: string
}

// ─── Apply function for Autobase ──────────────────────────────────────────────
// This runs on every device to reconstruct the linearized view.

async function applyBatch(
  batch: Array<{ value: Buffer }>,
  view: Hyperbee,
  _base: unknown,
): Promise<void> {
  const b = view.batch({ update: false })

  for (const node of batch) {
    try {
      const op = WriteOpSchema.parse(unpack(node.value))

      if (op.op === 'put' && op.value !== undefined) {
        await b.put(op.key, pack(op.value))

        // Write secondary timestamp index
        const tsKey = `idx/ts/${op.entityType}/${op.timestamp}/${op.key}`
        await b.put(tsKey, pack({ ref: op.key }))

      } else if (op.op === 'del') {
        await b.del(op.key)
        // Note: secondary indexes are left as orphans (acceptable for now)
      }
    } catch (err) {
      // Malformed or unrecognized op — skip gracefully
      console.warn('[storage] Skipping malformed op:', err)
    }
  }

  await b.flush()
}

// ─── StorageLayer ─────────────────────────────────────────────────────────────

export class StorageLayer {
  private store!: Corestore
  private autobase!: Autobase
  private view!: Hyperbee
  private swarm: Hyperswarm | null = null
  readonly deviceId: string
  private ready = false

  constructor(private readonly opts: StorageOptions) {
    this.deviceId = opts.deviceId
  }

  async init(): Promise<void> {
    this.store = new Corestore(this.opts.storagePath)
    await this.store.ready()

    this.autobase = new Autobase(this.store, null, {
      apply: applyBatch,
      open: (store: Corestore) => {
        const core = store.get({ name: 'view' })
        return new Hyperbee(core, {
          keyEncoding: 'utf-8',
          valueEncoding: 'binary',
          extension: false,
        })
      },
    })

    await this.autobase.ready()
    this.view = this.autobase.view as Hyperbee
    this.ready = true
  }

  // ── P2P Sync ───────────────────────────────────────────────────────────────

  async startSync(): Promise<{ key: string }> {
    this.swarm = new Hyperswarm()

    this.swarm.on('connection', (conn: unknown) => {
      this.store.replicate(conn)
    })

    // Join the autobase bootstrap key as the swarm topic
    const topic = this.autobase.key
    await this.swarm.join(topic, { server: true, client: true })

    return { key: topic.toString('hex') }
  }

  async joinPeer(peerKey: string): Promise<void> {
    if (!this.swarm) throw new Error('Call startSync first')
    const key = Buffer.from(peerKey, 'hex')
    await this.autobase.addWriter(key)
  }

  async stopSync(): Promise<void> {
    if (this.swarm) {
      await this.swarm.destroy()
      this.swarm = null
    }
  }

  // ── Writes ─────────────────────────────────────────────────────────────────

  private async append(op: WriteOp): Promise<void> {
    this.assertReady()
    const buf = pack(WriteOpSchema.parse(op))
    await this.autobase.append(buf)
  }

  async put<T extends keyof EntityMap>(
    entityType: T,
    entity: EntityMap[T],
  ): Promise<void> {
    const key = `${entityType}/${(entity as AnyEntity & { id: string }).id}`
    await this.append({
      op: 'put',
      entityType: entityType as EntityType,
      key,
      value: entity,
      deviceId: this.deviceId,
      timestamp: new Date().toISOString(),
    })
  }

  async del(entityType: EntityType, id: string): Promise<void> {
    const key = `${entityType}/${id}`
    await this.append({
      op: 'del',
      entityType,
      key,
      deviceId: this.deviceId,
      timestamp: new Date().toISOString(),
    })
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  private assertReady(): void {
    if (!this.ready) throw new Error('StorageLayer not initialized')
  }

  async get<T extends keyof EntityMap>(
    entityType: T,
    id: string,
  ): Promise<EntityMap[T] | null> {
    this.assertReady()
    const key = `${entityType}/${id}`
    const node = await this.view.get(key)
    if (!node) return null
    return this.parseEntity(entityType, unpack(node.value as Buffer))
  }

  async list<T extends keyof EntityMap>(
    entityType: T,
    opts: { limit?: number; since?: string } = {},
  ): Promise<EntityMap[T][]> {
    this.assertReady()
    const results: EntityMap[T][] = []
    const prefix = `${entityType}/`

    for await (const node of this.view.createReadStream({
      gte: prefix,
      lt: `${entityType}0`,  // lexicographic upper bound
      limit: opts.limit,
    })) {
      try {
        const entity = this.parseEntity(entityType, unpack((node as { value: Buffer }).value))
        if (entity) results.push(entity)
      } catch {
        // Skip malformed records
      }
    }

    return results
  }

  async findBySourceRecord<T extends keyof EntityMap>(
    entityType: T,
    sourceRecordId: string,
  ): Promise<EntityMap[T][]> {
    // Uses secondary index: idx/src/<sourceRecordId>/<entityType>/<id>
    const entities = await this.list(entityType)
    return entities.filter(
      (e) => (e as AnyEntity & { sourceRecordId?: string }).sourceRecordId === sourceRecordId
    )
  }

  async getRelationships(entityType: EntityType, id: string): Promise<Relationship[]> {
    const all = await this.list('relationship')
    return all.filter(
      (r) => (r.fromType === entityType && r.fromId === id) ||
              (r.toType === entityType && r.toId === id)
    )
  }

  // ── Entity Parsing (with graceful degradation) ────────────────────────────

  private parseEntity<T extends keyof EntityMap>(
    entityType: T,
    raw: unknown,
  ): EntityMap[T] | null {
    const schemaMap = {
      memory: MemorySchema,
      person: PersonSchema,
      place: PlaceSchema,
      event: EventSchema,
      task: TaskSchema,
      sourceRecord: SourceRecordSchema,
      relationship: RelationshipSchema,
    }
    const schema = schemaMap[entityType]
    const result = schema.safeParse(raw)
    if (!result.success) {
      console.warn(`[storage] Failed to parse ${entityType}:`, result.error.issues)
      return null
    }
    return result.data as EntityMap[T]
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  get writerKey(): string {
    return this.autobase.local.key.toString('hex')
  }

  async close(): Promise<void> {
    await this.stopSync()
    await this.store.close()
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export async function createStorageLayer(opts: StorageOptions): Promise<StorageLayer> {
  const layer = new StorageLayer(opts)
  await layer.init()
  return layer
}

export { uuidv4 as generateId }
