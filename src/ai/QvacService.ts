/**
 * QvacService
 *
 * Single point of contact for all AI workloads.
 * Enforces the model hot-swap pattern: only one large model in memory at a time.
 *
 * Model tiers:
 *   ALWAYS_ON  — small embedding model stays loaded (low RAM footprint)
 *   ON_DEMAND  — STT, LLM, TTS loaded as needed, unloaded when done
 *
 * Hot-swap sequence for capture:
 *   1. STT (load → transcribe → unload)
 *   2. LLM (load → extract + answer → unload when TTS needed)
 *   3. TTS (load → speak → unload)
 *
 * The embedding model stays loaded throughout because:
 *   - It's small (~100-300MB)
 *   - It's called frequently (every new memory, every query)
 */

import {
  loadModel,
  unloadModel,
  completion,
  textEmbeddings,
  transcription,
  textToSpeech,
  // Model registry constants — use QVAC's distributed registry
  LLAMA_3_2_3B_INST_Q4_0,
  NOMIC_EMBED_TEXT_V1_5_F32,
  WHISPER_SMALL_EN,
  KOKORO_TTS,
} from '@qvac/sdk'
import PQueue from 'p-queue'
import { retry } from 'p-retry'
import { type ExtractionResult, ExtractionResultSchema } from '../schema/entities.js'

// ─── Types ───────────────────────────────────────────────────────────────────

type ModelType = 'llm' | 'embedding' | 'transcription' | 'tts'

interface LoadedModel {
  modelId: string
  type: ModelType
  loadedAt: Date
}

interface CompletionMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

// ─── Prompts ──────────────────────────────────────────────────────────────────

const EXTRACTION_SYSTEM_PROMPT = `You are a structured knowledge extraction engine.
Extract entities from the user's input and return ONLY a valid JSON object.
Do not include any explanation, preamble, or markdown.
If a field is uncertain or not present, omit it or set confidence below 0.6.
Never hallucinate entities not mentioned in the text.

Return exactly this shape:
{
  "memories": [{ "content": "...", "summary": "...", "tags": [], "confidence": 0.9 }],
  "people": [{ "name": "...", "role": "...", "organization": "...", "confidence": 0.9 }],
  "places": [{ "name": "...", "virtual": false, "confidence": 0.9 }],
  "events": [{ "title": "...", "description": "...", "eventTime": "...", "confidence": 0.9 }],
  "tasks": [{ "description": "...", "dueAt": "...", "assignedTo": "...", "confidence": 0.9 }]
}`

const ANSWER_SYSTEM_PROMPT = `You are a personal recall assistant.
Answer the user's question using ONLY the provided context records.
Be concise and direct. Cite which records you used by their index number.
If the context doesn't contain the answer, say so clearly — do not guess.`

// ─── QvacService ──────────────────────────────────────────────────────────────

export class QvacService {
  private loadedModels = new Map<ModelType, LoadedModel>()
  // Serialize model load/unload operations to prevent race conditions
  private modelQueue = new PQueue({ concurrency: 1 })
  private embeddingModelId: string | null = null

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    // Load the embedding model at startup — it stays resident
    await this.loadEmbeddingModel()
  }

  async close(): Promise<void> {
    for (const [, model] of this.loadedModels) {
      try {
        await unloadModel({ modelId: model.modelId })
      } catch (err) {
        console.warn('[ai] Failed to unload model during close:', err)
      }
    }
    this.loadedModels.clear()
    this.embeddingModelId = null
  }

  // ── Model Management ───────────────────────────────────────────────────────

  private async loadEmbeddingModel(): Promise<string> {
    return this.modelQueue.add(async () => {
      if (this.embeddingModelId) return this.embeddingModelId

      console.log('[ai] Loading embedding model...')
      const modelId = await loadModel({
        modelSrc: NOMIC_EMBED_TEXT_V1_5_F32,
        modelType: 'embedding',
        onProgress: (p: number) => process.stdout.write(`\r[ai] Embedding model: ${Math.round(p * 100)}%`),
      })
      console.log('\n[ai] Embedding model ready')

      this.loadedModels.set('embedding', { modelId, type: 'embedding', loadedAt: new Date() })
      this.embeddingModelId = modelId
      return modelId
    }) as Promise<string>
  }

  private async withModel<T>(
    type: Exclude<ModelType, 'embedding'>,
    modelSrc: unknown,
    fn: (modelId: string) => Promise<T>,
  ): Promise<T> {
    // Serialize model lifecycle operations
    const modelId = await (this.modelQueue.add(async () => {
      // Unload any existing on-demand model (one large model at a time)
      const existing = this.loadedModels.get(type)
      if (existing) {
        // Model already loaded, reuse
        return existing.modelId
      }

      console.log(`[ai] Loading ${type} model...`)
      const id = await loadModel({
        modelSrc,
        modelType: type,
        onProgress: (p: number) => process.stdout.write(`\r[ai] ${type}: ${Math.round(p * 100)}%`),
      })
      console.log(`\n[ai] ${type} model ready`)
      this.loadedModels.set(type, { modelId: id, type, loadedAt: new Date() })
      return id
    }) as Promise<string>)

    try {
      return await fn(modelId)
    } finally {
      // Unload on-demand models after each use to free RAM
      await this.modelQueue.add(async () => {
        try {
          await unloadModel({ modelId })
          this.loadedModels.delete(type)
          console.log(`[ai] Unloaded ${type} model`)
        } catch (err) {
          console.warn(`[ai] Failed to unload ${type}:`, err)
        }
      })
    }
  }

  // ── STT ────────────────────────────────────────────────────────────────────

  async transcribeAudio(audioPath: string): Promise<{ transcript: string; partial: boolean }> {
    return this.withModel('transcription', WHISPER_SMALL_EN, async (modelId) => {
      try {
        const result = await retry(
          () => transcription({ modelId, audioPath }),
          { retries: 2 }
        )
        return { transcript: result.text.trim(), partial: false }
      } catch (err) {
        console.warn('[ai] Transcription failed:', err)
        return { transcript: '', partial: true }
      }
    })
  }

  // ── Embeddings ─────────────────────────────────────────────────────────────

  async embed(text: string): Promise<number[]> {
    const modelId = await this.loadEmbeddingModel()
    try {
      const result = await textEmbeddings({ modelId, input: text })
      return result.embeddings[0] ?? []
    } catch (err) {
      console.warn('[ai] Embedding failed:', err)
      return []
    }
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const modelId = await this.loadEmbeddingModel()
    try {
      const result = await textEmbeddings({ modelId, input: texts })
      return result.embeddings
    } catch (err) {
      console.warn('[ai] Batch embedding failed:', err)
      return texts.map(() => [])
    }
  }

  // ── Extraction ─────────────────────────────────────────────────────────────

  async extractEntities(text: string): Promise<ExtractionResult> {
    return this.withModel('llm', LLAMA_3_2_3B_INST_Q4_0, async (modelId) => {
      const history: CompletionMessage[] = [
        { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
        { role: 'user', content: `Extract entities from this text:\n\n${text}` },
      ]

      let raw = ''
      try {
        const result = completion({ modelId, history, stream: false })
        raw = await result.text

        // Strip markdown fences if present
        const cleaned = raw.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim()

        // Parse and validate — partial results are tolerated via .default([])
        const parsed = JSON.parse(cleaned)
        const result2 = ExtractionResultSchema.safeParse(parsed)

        if (result2.success) return result2.data

        // Attempt partial recovery: validate each array field independently
        console.warn('[ai] Full extraction parse failed, attempting partial recovery')
        return this.partialRecovery(parsed)

      } catch (err) {
        console.warn('[ai] Extraction failed, raw output:', raw.slice(0, 200), err)
        // Return empty extraction rather than crashing
        return ExtractionResultSchema.parse({})
      }
    })
  }

  private partialRecovery(raw: unknown): ExtractionResult {
    const safe = ExtractionResultSchema.parse({})
    if (typeof raw !== 'object' || raw === null) return safe

    const obj = raw as Record<string, unknown>

    // Recover each field independently
    for (const field of ['memories', 'people', 'places', 'events', 'tasks'] as const) {
      if (Array.isArray(obj[field])) {
        const partial = ExtractionResultSchema.shape[field].safeParse(obj[field])
        if (partial.success) (safe as Record<string, unknown>)[field] = partial.data
      }
    }

    return safe
  }

  // ── Answer Generation ──────────────────────────────────────────────────────

  async generateAnswer(question: string, contextChunks: string[]): Promise<string> {
    return this.withModel('llm', LLAMA_3_2_3B_INST_Q4_0, async (modelId) => {
      const contextBlock = contextChunks
        .map((chunk, i) => `[${i + 1}] ${chunk}`)
        .join('\n\n')

      const history: CompletionMessage[] = [
        { role: 'system', content: ANSWER_SYSTEM_PROMPT },
        { role: 'user', content: `Context:\n${contextBlock}\n\nQuestion: ${question}` },
      ]

      try {
        const result = completion({ modelId, history, stream: false })
        return (await result.text).trim()
      } catch (err) {
        console.warn('[ai] Answer generation failed:', err)
        return 'Unable to generate answer due to a model error. Please try again.'
      }
    })
  }

  // ── TTS ────────────────────────────────────────────────────────────────────

  async synthesizeSpeech(text: string, outputPath: string): Promise<{ success: boolean }> {
    return this.withModel('tts', KOKORO_TTS, async (modelId) => {
      try {
        await textToSpeech({ modelId, text, outputPath })
        return { success: true }
      } catch (err) {
        console.warn('[ai] TTS failed:', err)
        return { success: false }
      }
    })
  }

  // ── Status ─────────────────────────────────────────────────────────────────

  getLoadedModels(): Array<{ type: ModelType; loadedAt: Date }> {
    return Array.from(this.loadedModels.values()).map(m => ({
      type: m.type,
      loadedAt: m.loadedAt,
    }))
  }
}

// ─── Singleton factory ────────────────────────────────────────────────────────

let instance: QvacService | null = null

export async function getQvacService(): Promise<QvacService> {
  if (!instance) {
    instance = new QvacService()
    await instance.init()
  }
  return instance
}
