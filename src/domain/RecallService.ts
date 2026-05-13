/**
 * RecallService
 *
 * The core domain layer. Orchestrates:
 *   - Capture: text or audio → SourceRecord → extracted entities
 *   - Dedup: fuzzy match people/places against existing records
 *   - Retrieval: semantic search → ranked results → LLM answer
 *   - Index rebuild: deterministic re-embedding from Autobee records
 */

import { v4 as uuidv4 } from 'uuid'
import { type StorageLayer } from '../storage/StorageLayer.js'
import { type QvacService } from '../ai/QvacService.js'
import { type VectorIndex } from '../retrieval/VectorIndex.js'
import {
  type Memory, type Person, type Task,
  type SourceRecord, type Answer, type SearchResult,
  type ExtractionResult,
} from '../schema/entities.js'

// ─── Types ───────────────────────────────────────────────────────────────────

interface CaptureTextInput {
  text: string
  deviceId: string
}

interface CaptureAudioInput {
  audioPath: string
  deviceId: string
}

interface CaptureResult {
  sourceRecord: SourceRecord
  memories: Memory[]
  tasks: Task[]
  people: Person[]
  extractionPartial: boolean
}

interface QueryResult {
  answer: Answer
  audioPath?: string  // if TTS was requested
}

// ─── RecallService ────────────────────────────────────────────────────────────

export class RecallService {
  constructor(
    private readonly storage: StorageLayer,
    private readonly ai: QvacService,
    private readonly vectorIndex: VectorIndex,
  ) {}

  // ── Capture: Text ──────────────────────────────────────────────────────────

  async captureText(input: CaptureTextInput): Promise<CaptureResult> {
    const now = new Date().toISOString()

    // 1. Create source record
    const sourceRecord: SourceRecord = {
      id: uuidv4(),
      type: 'text',
      rawContent: input.text,
      createdAt: now,
      updatedAt: now,
      capturedAt: now,
      deviceId: input.deviceId,
    }
    await this.storage.put('sourceRecord', sourceRecord)

    // 2. Extract entities via LLM
    const extracted = await this.ai.extractEntities(input.text)
    const extractionPartial = this.isExtractionPartial(extracted)

    // 3. Persist all extracted entities
    const { memories, tasks, people } = await this.persistExtraction(
      extracted,
      sourceRecord,
      input.deviceId,
    )

    // 4. Embed all new memories
    await this.embedMemories(memories)

    return { sourceRecord, memories, tasks, people, extractionPartial }
  }

  // ── Capture: Audio ─────────────────────────────────────────────────────────

  async captureAudio(input: CaptureAudioInput): Promise<CaptureResult> {
    const now = new Date().toISOString()

    // 1. Transcribe
    const { transcript, partial } = await this.ai.transcribeAudio(input.audioPath)

    if (!transcript && partial) {
      // Transcription completely failed — store the audio ref, no extraction
      const sourceRecord: SourceRecord = {
        id: uuidv4(),
        type: 'audio',
        rawContent: '',
        audioPath: input.audioPath,
        createdAt: now,
        updatedAt: now,
        capturedAt: now,
        deviceId: input.deviceId,
      }
      await this.storage.put('sourceRecord', sourceRecord)
      return { sourceRecord, memories: [], tasks: [], people: [], extractionPartial: true }
    }

    // 2. Store transcript as source record
    const sourceRecord: SourceRecord = {
      id: uuidv4(),
      type: 'transcript',
      rawContent: transcript,
      audioPath: input.audioPath,  // local ref — not synced
      createdAt: now,
      updatedAt: now,
      capturedAt: now,
      deviceId: input.deviceId,
    }
    await this.storage.put('sourceRecord', sourceRecord)

    // 3. Same extraction pipeline as text
    const extracted = await this.ai.extractEntities(transcript)
    const { memories, tasks, people } = await this.persistExtraction(
      extracted,
      sourceRecord,
      input.deviceId,
    )
    await this.embedMemories(memories)

    return {
      sourceRecord,
      memories,
      tasks,
      people,
      extractionPartial: partial || this.isExtractionPartial(extracted),
    }
  }

  // ── Extraction → Persistence ───────────────────────────────────────────────

  private async persistExtraction(
    extracted: ExtractionResult,
    sourceRecord: SourceRecord,
    deviceId: string,
  ): Promise<{ memories: Memory[]; tasks: Task[]; people: Person[] }> {
    const now = new Date().toISOString()
    const memories: Memory[] = []
    const tasks: Task[] = []
    const people: Person[] = []

    // Memories
    for (const m of extracted.memories) {
      if (!m.content?.trim()) continue
      const memory: Memory = {
        id: uuidv4(),
        content: m.content,
        summary: m.summary,
        tags: m.tags ?? [],
        confidence: m.confidence ?? 0.8,
        lowConfidence: (m.confidence ?? 0.8) < 0.6,
        createdAt: now,
        updatedAt: now,
        capturedAt: now,
        sourceRecordId: sourceRecord.id,
        deviceId,
      }
      await this.storage.put('memory', memory)
      memories.push(memory)
    }

    // Tasks
    for (const t of extracted.tasks) {
      if (!t.description?.trim()) continue
      const task: Task = {
        id: uuidv4(),
        description: t.description,
        status: 'open',
        dueAt: this.parseDateSafe(t.dueAt),
        assignedTo: t.assignedTo,
        confidence: t.confidence ?? 0.8,
        lowConfidence: (t.confidence ?? 0.8) < 0.6,
        createdAt: now,
        updatedAt: now,
        capturedAt: now,
        sourceRecordId: sourceRecord.id,
        deviceId,
      }
      await this.storage.put('task', task)
      tasks.push(task)
    }

    // People (with dedup)
    for (const p of extracted.people) {
      if (!p.name?.trim()) continue
      const existing = await this.findExistingPerson(p.name)

      if (existing) {
        // Link the existing person to this source record
        await this.storage.put('relationship', {
          id: uuidv4(),
          fromType: 'person',
          fromId: existing.id,
          toType: 'sourceRecord',
          toId: sourceRecord.id,
          relationshipType: 'mentions',
          createdAt: now,
          updatedAt: now,
          capturedAt: now,
          deviceId,
        })
        people.push(existing)
      } else {
        const person: Person = {
          id: uuidv4(),
          name: p.name,
          nameVariants: [],
          role: p.role,
          organization: p.organization,
          confidence: p.confidence ?? 0.8,
          lowConfidence: (p.confidence ?? 0.8) < 0.6,
          createdAt: now,
          updatedAt: now,
          capturedAt: now,
          sourceRecordId: sourceRecord.id,
          deviceId,
        }
        await this.storage.put('person', person)
        people.push(person)
      }
    }

    return { memories, tasks, people }
  }

  // ── Dedup ──────────────────────────────────────────────────────────────────

  private async findExistingPerson(name: string): Promise<Person | null> {
    const existingPeople = await this.storage.list('person')
    const normalized = name.toLowerCase().trim()

    for (const person of existingPeople) {
      const existing = person.name.toLowerCase().trim()
      if (existing === normalized) return person

      // Check name variants
      for (const variant of person.nameVariants) {
        if (variant.toLowerCase().trim() === normalized) return person
      }

      // Simple substring match for first/last name
      if (normalized.includes(existing) || existing.includes(normalized)) {
        return person
      }
    }

    return null
  }

  // ── Embedding ──────────────────────────────────────────────────────────────

  private async embedMemories(memories: Memory[]): Promise<void> {
    for (const memory of memories) {
      const embedding = await this.ai.embed(memory.content)
      if (embedding.length > 0) {
        await this.vectorIndex.add(
          {
            id: memory.id,
            entityType: 'memory',
            text: memory.content,
            memoryId: memory.id,
            sourceRecordId: memory.sourceRecordId,
          },
          embedding,
        )
      }
    }
    await this.vectorIndex.save()
  }

  // ── Query ──────────────────────────────────────────────────────────────────

  async query(
    question: string,
    opts: { tts?: boolean; ttsOutputPath?: string; topK?: number } = {},
  ): Promise<QueryResult> {
    // 1. Embed the question
    const queryEmbedding = await this.ai.embed(question)

    // 2. Semantic search — with fallback to list if index empty
    let searchResults: SearchResult[]

    if (this.vectorIndex.size > 0 && queryEmbedding.length > 0) {
      searchResults = this.vectorIndex.search(queryEmbedding, { topK: opts.topK ?? 6 })
    } else {
      // Fallback: return most recent memories as context
      const recent = await this.storage.list('memory', { limit: 6 })
      searchResults = recent.map(m => ({
        entry: {
          id: m.id,
          entityType: 'memory' as const,
          text: m.content,
          memoryId: m.id,
          sourceRecordId: m.sourceRecordId,
        },
        score: 0,
        snippet: m.content.slice(0, 300),
      }))
    }

    // 3. Generate answer
    const contextChunks = searchResults.map(r => r.snippet)
    const answerText = await this.ai.generateAnswer(question, contextChunks)

    const answer: Answer = {
      question,
      answer: answerText,
      sources: searchResults,
      generatedAt: new Date().toISOString(),
    }

    // 4. Optional TTS
    let audioPath: string | undefined
    if (opts.tts && opts.ttsOutputPath) {
      const ttsResult = await this.ai.synthesizeSpeech(answerText, opts.ttsOutputPath)
      if (ttsResult.success) audioPath = opts.ttsOutputPath
    }

    return { answer, audioPath }
  }

  // ── Index Rebuild ──────────────────────────────────────────────────────────

  async rebuildVectorIndex(
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    const memories = await this.storage.list('memory')
    const total = memories.length
    let done = 0

    for (const memory of memories) {
      const embedding = await this.ai.embed(memory.content)
      if (embedding.length > 0) {
        await this.vectorIndex.add(
          {
            id: memory.id,
            entityType: 'memory',
            text: memory.content,
            memoryId: memory.id,
            sourceRecordId: memory.sourceRecordId,
          },
          embedding,
        )
      }
      done++
      onProgress?.(done, total)
    }

    await this.vectorIndex.save()
    console.log(`[domain] Index rebuilt: ${done}/${total} memories embedded`)
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private isExtractionPartial(result: ExtractionResult): boolean {
    const allConfidences = [
      ...result.memories.map(m => m.confidence ?? 1),
      ...result.tasks.map(t => t.confidence ?? 1),
      ...result.people.map(p => p.confidence ?? 1),
    ]
    if (allConfidences.length === 0) return false
    const avg = allConfidences.reduce((a, b) => a + b, 0) / allConfidences.length
    return avg < 0.6
  }

  private parseDateSafe(dateStr: string | undefined): string | undefined {
    if (!dateStr) return undefined
    try {
      return new Date(dateStr).toISOString()
    } catch {
      return undefined
    }
  }

  // ── Stats ──────────────────────────────────────────────────────────────────

  async getStats() {
    const [memories, tasks, people, sourceRecords] = await Promise.all([
      this.storage.list('memory'),
      this.storage.list('task'),
      this.storage.list('person'),
      this.storage.list('sourceRecord'),
    ])

    return {
      memories: memories.length,
      tasks: tasks.length,
      people: people.length,
      sourceRecords: sourceRecords.length,
      vectorIndexSize: this.vectorIndex.size,
      openTasks: tasks.filter(t => t.status === 'open').length,
    }
  }
}
