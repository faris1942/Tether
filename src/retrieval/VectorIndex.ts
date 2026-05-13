/**
 * VectorIndex
 *
 * Local-only HNSW vector index using usearch.
 * Never syncs via Autobee — each device maintains its own index.
 * Can be deterministically rebuilt from Autobee records at any time.
 *
 * Storage:
 *   <storagePath>/vector.usearch   — HNSW index (binary)
 *   <storagePath>/vector-meta.json — id ↔ vector index slot mapping
 *
 * Design:
 *   - usearch assigns integer "labels" to vectors
 *   - We maintain a separate map: label → VectorEntry metadata
 *   - On rebuild, we re-embed all memories and re-populate both
 */

import { Index as USearchIndex } from 'usearch'
import { readFile, writeFile, mkdir } from 'fs/promises'
import { existsSync } from 'fs'
import { join } from 'path'
import { type VectorEntry, type SearchResult } from '../schema/entities.js'

// ─── Types ───────────────────────────────────────────────────────────────────

interface VectorMeta {
  entries: Record<number, VectorEntry>  // label → entry
  nextLabel: number
  idToLabel: Record<string, number>     // entity id → label
  dimensions: number
}

// ─── VectorIndex ──────────────────────────────────────────────────────────────

export class VectorIndex {
  private index: USearchIndex | null = null
  private meta: VectorMeta = {
    entries: {},
    nextLabel: 0,
    idToLabel: {},
    dimensions: 768,  // nomic-embed-text-v1.5 output dimension
  }
  private indexPath: string
  private metaPath: string
  private dirty = false

  constructor(storagePath: string) {
    this.indexPath = join(storagePath, 'vector.usearch')
    this.metaPath = join(storagePath, 'vector-meta.json')
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    await mkdir(this.indexPath.replace('/vector.usearch', ''), { recursive: true })

    this.index = new USearchIndex({
      metric: 'cos',              // cosine similarity
      dimensions: this.meta.dimensions,
      connectivity: 16,           // HNSW M parameter
      expansionAdd: 128,          // ef_construction
      expansionSearch: 64,        // ef_search
    })

    // Load existing index if present
    if (existsSync(this.indexPath) && existsSync(this.metaPath)) {
      try {
        this.index.load(this.indexPath)
        const raw = await readFile(this.metaPath, 'utf-8')
        this.meta = JSON.parse(raw) as VectorMeta
        console.log(`[vector] Loaded index: ${this.index.size()} vectors`)
      } catch (err) {
        console.warn('[vector] Failed to load existing index, starting fresh:', err)
        this.reset()
      }
    }
  }

  private reset(): void {
    this.meta = { entries: {}, nextLabel: 0, idToLabel: {}, dimensions: 768 }
  }

  async save(): Promise<void> {
    if (!this.index || !this.dirty) return
    this.index.save(this.indexPath)
    await writeFile(this.metaPath, JSON.stringify(this.meta, null, 2))
    this.dirty = false
  }

  // ── Writes ─────────────────────────────────────────────────────────────────

  async add(entry: VectorEntry, embedding: number[]): Promise<void> {
    if (!this.index) throw new Error('VectorIndex not initialized')
    if (embedding.length === 0) {
      console.warn('[vector] Skipping entry with empty embedding:', entry.id)
      return
    }

    // Remove existing entry for this id if present (update case)
    await this.remove(entry.id)

    const label = this.meta.nextLabel++
    this.index.add(label, new Float32Array(embedding))
    this.meta.entries[label] = entry
    this.meta.idToLabel[entry.id] = label
    this.dirty = true
  }

  async remove(id: string): Promise<void> {
    if (!this.index) return
    const label = this.meta.idToLabel[id]
    if (label === undefined) return

    try {
      this.index.remove(label)
    } catch {
      // usearch may not support remove on all builds; mark as tombstone
    }

    delete this.meta.entries[label]
    delete this.meta.idToLabel[id]
    this.dirty = true
  }

  // ── Search ─────────────────────────────────────────────────────────────────

  search(
    queryEmbedding: number[],
    opts: {
      topK?: number
      minScore?: number
      entityTypes?: string[]
    } = {},
  ): SearchResult[] {
    if (!this.index) throw new Error('VectorIndex not initialized')
    if (this.index.size() === 0) return []

    const { topK = 8, minScore = 0.3, entityTypes } = opts

    // Fetch more than needed to allow for filtering
    const fetchCount = Math.min(topK * 3, this.index.size())
    const { keys, distances } = this.index.search(
      new Float32Array(queryEmbedding),
      fetchCount,
    )

    const results: SearchResult[] = []

    for (let i = 0; i < keys.length; i++) {
      const label = Number(keys[i])
      const entry = this.meta.entries[label]
      if (!entry) continue

      // Cosine distance → similarity (usearch returns distance, not similarity)
      const score = 1 - (distances[i] ?? 1)
      if (score < minScore) continue

      // Filter by entity type if specified
      if (entityTypes && !entityTypes.includes(entry.entityType)) continue

      results.push({
        entry,
        score,
        snippet: entry.text.slice(0, 300),
      })

      if (results.length >= topK) break
    }

    return results.sort((a, b) => b.score - a.score)
  }

  // ── Stats ──────────────────────────────────────────────────────────────────

  get size(): number {
    return this.index?.size() ?? 0
  }

  get isReady(): boolean {
    return this.index !== null
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export async function createVectorIndex(storagePath: string): Promise<VectorIndex> {
  const idx = new VectorIndex(storagePath)
  await idx.init()
  return idx
}
