import { describe, it, expect, vi } from 'vitest'
import { ExtractionResultSchema } from '../../src/schema/entities.js'

// ─── Extraction Parsing Helpers ───────────────────────────────────────────────

function parseExtractionSafe(raw: unknown) {
  const result = ExtractionResultSchema.safeParse(raw)
  if (result.success) return result.data
  // Partial recovery: validate each array independently
  const safe = ExtractionResultSchema.parse({})
  if (typeof raw !== 'object' || raw === null) return safe
  const obj = raw as Record<string, unknown>
  for (const field of ['memories', 'people', 'places', 'events', 'tasks'] as const) {
    if (Array.isArray(obj[field])) {
      const partial = ExtractionResultSchema.shape[field].safeParse(obj[field])
      if (partial.success) (safe as Record<string, unknown>)[field] = partial.data
    }
  }
  return safe
}

function isLowConfidence(extracted: ReturnType<typeof parseExtractionSafe>): boolean {
  const all = [
    ...extracted.memories.map(m => m.confidence ?? 1),
    ...extracted.tasks.map(t => t.confidence ?? 1),
    ...extracted.people.map(p => p.confidence ?? 1),
  ]
  if (all.length === 0) return false
  return (all.reduce((a, b) => a + b, 0) / all.length) < 0.6
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('parseExtractionSafe', () => {
  it('handles valid JSON output from LLM', () => {
    const result = parseExtractionSafe({
      memories: [{ content: 'Had a call with David about the roadmap', confidence: 0.92 }],
      tasks: [{ description: 'Send follow-up email to David', confidence: 0.88 }],
      people: [{ name: 'David', role: 'Engineering lead', confidence: 0.95 }],
      places: [],
      events: [],
    })
    expect(result.memories).toHaveLength(1)
    expect(result.tasks).toHaveLength(1)
    expect(result.people[0]?.name).toBe('David')
  })

  it('recovers partial extraction when only some fields are valid', () => {
    const result = parseExtractionSafe({
      memories: [{ content: 'Valid memory', confidence: 0.9 }],
      tasks: 'NOT AN ARRAY',    // malformed — should be skipped
      people: [{ name: 'Alice', confidence: 0.85 }],
    })
    expect(result.memories).toHaveLength(1)
    expect(result.tasks).toEqual([])         // malformed → empty
    expect(result.people).toHaveLength(1)
  })

  it('returns empty extraction for completely broken LLM output', () => {
    const result = parseExtractionSafe('this is not json at all')
    expect(result.memories).toEqual([])
    expect(result.tasks).toEqual([])
  })

  it('returns empty extraction for null output', () => {
    const result = parseExtractionSafe(null)
    expect(result.memories).toEqual([])
  })

  it('handles LLM output with extra unexpected fields', () => {
    const result = parseExtractionSafe({
      memories: [{ content: 'Test', confidence: 0.8 }],
      unknownField: 'ignored',
      anotherField: 123,
    })
    expect(result.memories).toHaveLength(1)
  })
})

describe('isLowConfidence', () => {
  it('returns true when average confidence is below 0.6', () => {
    const extracted = parseExtractionSafe({
      memories: [{ content: 'Unclear memory', confidence: 0.4 }],
      tasks: [{ description: 'Maybe do this', confidence: 0.35 }],
    })
    expect(isLowConfidence(extracted)).toBe(true)
  })

  it('returns false for high-confidence extraction', () => {
    const extracted = parseExtractionSafe({
      memories: [{ content: 'Clear memory', confidence: 0.95 }],
      people: [{ name: 'John', confidence: 0.9 }],
    })
    expect(isLowConfidence(extracted)).toBe(false)
  })

  it('returns false for empty extraction', () => {
    const extracted = parseExtractionSafe({})
    expect(isLowConfidence(extracted)).toBe(false)
  })
})

// ─── Dedup Logic ──────────────────────────────────────────────────────────────

describe('person dedup', () => {
  function findExistingPerson(name: string, existingPeople: Array<{ name: string; nameVariants: string[] }>) {
    const normalized = name.toLowerCase().trim()
    for (const person of existingPeople) {
      if (person.name.toLowerCase().trim() === normalized) return person
      for (const variant of person.nameVariants) {
        if (variant.toLowerCase().trim() === normalized) return person
      }
      const existing = person.name.toLowerCase().trim()
      if (normalized.includes(existing) || existing.includes(normalized)) return person
    }
    return null
  }

  it('matches exact name', () => {
    const people = [{ name: 'Sarah Kim', nameVariants: [] }]
    expect(findExistingPerson('Sarah Kim', people)).not.toBeNull()
  })

  it('matches by variant', () => {
    const people = [{ name: 'Sarah Kim', nameVariants: ['Sarah', 'S. Kim'] }]
    expect(findExistingPerson('Sarah', people)).not.toBeNull()
  })

  it('matches partial name (first name only)', () => {
    const people = [{ name: 'Sarah Kim', nameVariants: [] }]
    expect(findExistingPerson('Sarah', people)).not.toBeNull()
  })

  it('returns null for unknown person', () => {
    const people = [{ name: 'Sarah Kim', nameVariants: [] }]
    expect(findExistingPerson('John Smith', people)).toBeNull()
  })

  it('is case-insensitive', () => {
    const people = [{ name: 'SARAH KIM', nameVariants: [] }]
    expect(findExistingPerson('sarah kim', people)).not.toBeNull()
  })
})
