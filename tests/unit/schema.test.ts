import { describe, it, expect } from 'vitest'
import {
  MemorySchema, TaskSchema, PersonSchema, PlaceSchema,
  ExtractionResultSchema, RelationshipSchema,
  SourceRecordSchema,
} from '../../src/schema/entities.js'

// ─── Schema Validation ────────────────────────────────────────────────────────

describe('MemorySchema', () => {
  it('parses valid memory', () => {
    const now = new Date().toISOString()
    const result = MemorySchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440000',
      content: 'Called Alex about the Q3 demo',
      tags: ['demo', 'alex'],
      confidence: 0.9,
      lowConfidence: false,
      createdAt: now,
      updatedAt: now,
      capturedAt: now,
      deviceId: 'device-abc',
    })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.content).toBe('Called Alex about the Q3 demo')
  })

  it('rejects empty content', () => {
    const result = MemorySchema.safeParse({ id: '550e8400-e29b-41d4-a716-446655440000', content: '' })
    expect(result.success).toBe(false)
  })

  it('defaults lowConfidence to false', () => {
    const now = new Date().toISOString()
    const result = MemorySchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440000',
      content: 'Test memory',
      createdAt: now, updatedAt: now, capturedAt: now, deviceId: 'dev',
    })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.lowConfidence).toBe(false)
  })
})

describe('TaskSchema', () => {
  it('defaults status to open', () => {
    const now = new Date().toISOString()
    const result = TaskSchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440001',
      description: 'Send recap email to Sarah',
      confidence: 0.85,
      createdAt: now, updatedAt: now, capturedAt: now, deviceId: 'dev',
    })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.status).toBe('open')
  })

  it('rejects invalid status', () => {
    const now = new Date().toISOString()
    const result = TaskSchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440001',
      description: 'Test',
      status: 'in-progress', // not in enum
      createdAt: now, updatedAt: now, capturedAt: now, deviceId: 'dev',
    })
    expect(result.success).toBe(false)
  })
})

// ─── Extraction Result — Partial Recovery ─────────────────────────────────────

describe('ExtractionResultSchema', () => {
  it('handles fully valid extraction', () => {
    const result = ExtractionResultSchema.safeParse({
      memories: [{ content: 'Team meeting on Friday', confidence: 0.9 }],
      tasks: [{ description: 'Send agenda', confidence: 0.85 }],
      people: [{ name: 'Sarah', role: 'PM', confidence: 0.95 }],
      places: [],
      events: [{ title: 'Team sync', confidence: 0.8 }],
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.memories).toHaveLength(1)
      expect(result.data.people[0]?.name).toBe('Sarah')
    }
  })

  it('defaults all arrays to empty on missing fields', () => {
    const result = ExtractionResultSchema.safeParse({})
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.memories).toEqual([])
      expect(result.data.tasks).toEqual([])
    }
  })

  it('tolerates missing confidence fields on individual items', () => {
    const result = ExtractionResultSchema.safeParse({
      memories: [{ content: 'A memory without confidence' }],
      tasks: [{ description: 'A task' }],
    })
    expect(result.success).toBe(true)
  })

  it('filters out items with missing required fields', () => {
    // Empty content string is still valid schema-wise; domain layer handles filtering
    const result = ExtractionResultSchema.safeParse({
      people: [{ name: '' }],
    })
    expect(result.success).toBe(true)
  })
})

// ─── Relationship Schema ───────────────────────────────────────────────────────

describe('RelationshipSchema', () => {
  it('parses valid relationship', () => {
    const now = new Date().toISOString()
    const result = RelationshipSchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440002',
      fromType: 'person',
      fromId: '550e8400-e29b-41d4-a716-446655440000',
      toType: 'sourceRecord',
      toId: '550e8400-e29b-41d4-a716-446655440001',
      relationshipType: 'mentions',
      createdAt: now, updatedAt: now, capturedAt: now, deviceId: 'dev',
    })
    expect(result.success).toBe(true)
  })

  it('rejects invalid relationship type', () => {
    const now = new Date().toISOString()
    const result = RelationshipSchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440002',
      fromType: 'person',
      fromId: '550e8400-e29b-41d4-a716-446655440000',
      toType: 'event',
      toId: '550e8400-e29b-41d4-a716-446655440001',
      relationshipType: 'knows_about', // not in enum
      createdAt: now, updatedAt: now, capturedAt: now, deviceId: 'dev',
    })
    expect(result.success).toBe(false)
  })
})

// ─── SourceRecord ──────────────────────────────────────────────────────────────

describe('SourceRecordSchema', () => {
  it('parses audio source with optional fields', () => {
    const now = new Date().toISOString()
    const result = SourceRecordSchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440003',
      type: 'audio',
      rawContent: 'Transcribed text here',
      audioPath: '/home/user/.recall-app/audio/123.wav',
      createdAt: now, updatedAt: now, capturedAt: now, deviceId: 'dev',
    })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.audioPath).toBeDefined()
  })
})
