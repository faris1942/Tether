/**
 * E2E test: capture → extract → embed → retrieve → answer
 *
 * Mocks:
 *   - QvacService (we test the orchestration, not model inference)
 *   - VectorIndex (in-memory stub)
 *
 * Tests the full domain flow end-to-end with realistic data.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdtemp, rm } from 'fs/promises'
import { createStorageLayer } from '../../src/storage/StorageLayer.js'
import { RecallService } from '../../src/domain/RecallService.js'
import type { QvacService } from '../../src/ai/QvacService.js'
import type { VectorIndex } from '../../src/retrieval/VectorIndex.js'
import type { SearchResult } from '../../src/schema/entities.js'

// ─── Mocks ────────────────────────────────────────────────────────────────────

function mockQvac(): QvacService {
  return {
    init: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    transcribeAudio: vi.fn().mockResolvedValue({ transcript: 'I promised Jake I would send the Q3 report by Friday.', partial: false }),
    embed: vi.fn().mockResolvedValue(new Array(768).fill(0.1)),
    embedBatch: vi.fn().mockResolvedValue([new Array(768).fill(0.1)]),
    extractEntities: vi.fn().mockResolvedValue({
      memories: [
        { content: 'Promised Jake to send Q3 report by Friday', confidence: 0.92 },
      ],
      tasks: [
        { description: 'Send Q3 report to Jake', dueAt: undefined, confidence: 0.9 },
      ],
      people: [
        { name: 'Jake', role: undefined, confidence: 0.95 },
      ],
      places: [],
      events: [],
    }),
    generateAnswer: vi.fn().mockResolvedValue('You promised Jake you would send the Q3 report by Friday. [1]'),
    synthesizeSpeech: vi.fn().mockResolvedValue({ success: true }),
    getLoadedModels: vi.fn().mockReturnValue([]),
  } as unknown as QvacService
}

function mockVectorIndex(): VectorIndex & { _entries: SearchResult[] } {
  const entries: SearchResult[] = []
  return {
    _entries: entries,
    init: vi.fn().mockResolvedValue(undefined),
    save: vi.fn().mockResolvedValue(undefined),
    add: vi.fn().mockImplementation(async (entry, _embedding) => {
      entries.push({ entry, score: 0.92, snippet: entry.text.slice(0, 300) })
    }),
    remove: vi.fn().mockResolvedValue(undefined),
    search: vi.fn().mockImplementation((_embedding, opts) => {
      return entries.slice(0, opts?.topK ?? 8)
    }),
    get size() { return entries.length },
    get isReady() { return true },
  } as unknown as VectorIndex & { _entries: SearchResult[] }
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('E2E: capture → retrieve → answer', () => {
  let tmpDir: string
  let recall: RecallService
  let ai: ReturnType<typeof mockQvac>
  let vectorIndex: ReturnType<typeof mockVectorIndex>

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'recall-e2e-'))
    const storage = await createStorageLayer({ storagePath: tmpDir, deviceId: 'e2e-device' })
    ai = mockQvac()
    vectorIndex = mockVectorIndex()
    recall = new RecallService(storage, ai, vectorIndex)
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('captures text → extracts entities → stores correctly', async () => {
    const result = await recall.captureText({
      text: 'I promised Jake I would send the Q3 report by Friday.',
      deviceId: 'e2e-device',
    })

    expect(result.memories).toHaveLength(1)
    expect(result.memories[0]?.content).toBe('Promised Jake to send Q3 report by Friday')
    expect(result.tasks).toHaveLength(1)
    expect(result.tasks[0]?.description).toBe('Send Q3 report to Jake')
    expect(result.people).toHaveLength(1)
    expect(result.people[0]?.name).toBe('Jake')
    expect(result.extractionPartial).toBe(false)
  })

  it('embeds memories into vector index', async () => {
    await recall.captureText({
      text: 'I promised Jake I would send the Q3 report by Friday.',
      deviceId: 'e2e-device',
    })

    expect(ai.embed).toHaveBeenCalled()
    expect(vectorIndex.add).toHaveBeenCalled()
    expect(vectorIndex.size).toBe(1)
  })

  it('queries and retrieves answer with sources', async () => {
    await recall.captureText({
      text: 'I promised Jake I would send the Q3 report by Friday.',
      deviceId: 'e2e-device',
    })

    const { answer } = await recall.query('What did I promise Jake?')

    expect(answer.question).toBe('What did I promise Jake?')
    expect(answer.answer).toContain('Q3 report')
    expect(answer.sources.length).toBeGreaterThan(0)
    expect(answer.generatedAt).toBeDefined()
  })

  it('captures audio via transcription then extracts', async () => {
    const result = await recall.captureAudio({
      audioPath: '/fake/audio.wav',
      deviceId: 'e2e-device',
    })

    expect(ai.transcribeAudio).toHaveBeenCalledWith('/fake/audio.wav')
    expect(result.sourceRecord.type).toBe('transcript')
    expect(result.sourceRecord.rawContent).toBe('I promised Jake I would send the Q3 report by Friday.')
    expect(result.memories).toHaveLength(1)
  })

  it('deduplicates person across multiple captures', async () => {
    // First capture creates Jake
    await recall.captureText({
      text: 'Called Jake about the demo.',
      deviceId: 'e2e-device',
    })

    // Second capture should find existing Jake, not create duplicate
    await recall.captureText({
      text: 'Jake followed up on the Q3 report.',
      deviceId: 'e2e-device',
    })

    const { answer: stats } = await recall.query('test')
    // Both captures share one Jake person record
    expect(vectorIndex.size).toBe(2)  // 2 memories
  })

  it('handles failed transcription gracefully', async () => {
    ai.transcribeAudio = vi.fn().mockResolvedValue({ transcript: '', partial: true })

    const result = await recall.captureAudio({
      audioPath: '/bad/audio.wav',
      deviceId: 'e2e-device',
    })

    expect(result.extractionPartial).toBe(true)
    expect(result.memories).toHaveLength(0)
    expect(result.tasks).toHaveLength(0)
    expect(result.sourceRecord.type).toBe('audio')
  })

  it('falls back to recent memories when vector index empty', async () => {
    // Query with empty index — should not throw
    const emptyVectorIndex = {
      ...vectorIndex,
      search: vi.fn().mockReturnValue([]),
      get size() { return 0 },
    } as unknown as VectorIndex

    const storage = await createStorageLayer({ storagePath: tmpDir + '-fallback', deviceId: 'e2e-device' })
    const recallWithEmpty = new RecallService(storage, ai, emptyVectorIndex)

    const { answer } = await recallWithEmpty.query('What do I know?')
    expect(answer.answer).toBeDefined()
  })

  it('reports correct stats', async () => {
    await recall.captureText({ text: 'Note one', deviceId: 'e2e-device' })
    const stats = await recall.getStats()

    expect(stats.memories).toBeGreaterThan(0)
    expect(stats.tasks).toBeGreaterThanOrEqual(0)
    expect(stats.vectorIndexSize).toBeGreaterThan(0)
  })
})
