import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdtemp, rm } from 'fs/promises'
import { createStorageLayer } from '../../src/storage/StorageLayer.js'
import type { Memory, Task, Person } from '../../src/schema/entities.js'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMemory(overrides: Partial<Memory> = {}): Memory {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    content: 'Default test memory',
    tags: [],
    confidence: 0.9,
    lowConfidence: false,
    createdAt: now,
    updatedAt: now,
    capturedAt: now,
    deviceId: 'test-device',
    ...overrides,
  }
}

function makeTask(overrides: Partial<Task> = {}): Task {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    description: 'Default test task',
    status: 'open',
    confidence: 0.9,
    lowConfidence: false,
    createdAt: now,
    updatedAt: now,
    capturedAt: now,
    deviceId: 'test-device',
    ...overrides,
  }
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('StorageLayer', () => {
  let tmpDir: string
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'recall-test-'))
    cleanup = () => rm(tmpDir, { recursive: true, force: true })
  })

  afterEach(async () => { await cleanup() })

  it('persists and retrieves a memory', async () => {
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'test-device' })
    const memory = makeMemory({ content: 'Met with Karim about the contract' })

    await storage.put('memory', memory)
    const retrieved = await storage.get('memory', memory.id)

    expect(retrieved).not.toBeNull()
    expect(retrieved?.content).toBe('Met with Karim about the contract')
    await storage.close()
  })

  it('lists all memories', async () => {
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'test-device' })
    const m1 = makeMemory({ content: 'Memory one' })
    const m2 = makeMemory({ content: 'Memory two' })

    await storage.put('memory', m1)
    await storage.put('memory', m2)
    const list = await storage.list('memory')

    expect(list.length).toBe(2)
    const contents = list.map(m => m.content)
    expect(contents).toContain('Memory one')
    expect(contents).toContain('Memory two')
    await storage.close()
  })

  it('persists tasks and supports status reads', async () => {
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'test-device' })
    const task = makeTask({ description: 'Review the proposal', status: 'open' })

    await storage.put('task', task)
    const retrieved = await storage.get('task', task.id)

    expect(retrieved?.status).toBe('open')
    expect(retrieved?.description).toBe('Review the proposal')
    await storage.close()
  })

  it('handles update via new put (append-only model)', async () => {
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'test-device' })
    const task = makeTask({ status: 'open' })

    await storage.put('task', task)

    const updated: Task = { ...task, status: 'done', updatedAt: new Date().toISOString() }
    await storage.put('task', updated)

    const retrieved = await storage.get('task', task.id)
    expect(retrieved?.status).toBe('done')
    await storage.close()
  })

  it('returns null for missing entity', async () => {
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'test-device' })
    const result = await storage.get('memory', crypto.randomUUID())
    expect(result).toBeNull()
    await storage.close()
  })

  it('soft delete — entity no longer retrievable', async () => {
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'test-device' })
    const memory = makeMemory()

    await storage.put('memory', memory)
    await storage.del('memory', memory.id)
    const retrieved = await storage.get('memory', memory.id)

    expect(retrieved).toBeNull()
    await storage.close()
  })

  it('list respects limit option', async () => {
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'test-device' })

    for (let i = 0; i < 10; i++) {
      await storage.put('memory', makeMemory({ content: `Memory ${i}` }))
    }

    const list = await storage.list('memory', { limit: 3 })
    expect(list.length).toBeLessThanOrEqual(3)
    await storage.close()
  })

  it('stores different entity types without collision', async () => {
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'test-device' })
    const memory = makeMemory()
    const task = makeTask()

    await storage.put('memory', memory)
    await storage.put('task', task)

    const memList = await storage.list('memory')
    const taskList = await storage.list('task')

    expect(memList).toHaveLength(1)
    expect(taskList).toHaveLength(1)
    await storage.close()
  })
})
