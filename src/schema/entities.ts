import { z } from 'zod'

// ─── Base ────────────────────────────────────────────────────────────────────

export const TimestampsSchema = z.object({
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

export const ProvenanceSchema = z.object({
  deviceId: z.string(),
  sourceRecordId: z.string().optional(),
  capturedAt: z.string().datetime(),
})

export const ConfidenceSchema = z.object({
  confidence: z.number().min(0).max(1).default(1.0),
  lowConfidence: z.boolean().default(false),
})

// ─── Source Records ──────────────────────────────────────────────────────────

export const SourceRecordTypeSchema = z.enum([
  'text',
  'audio',
  'transcript',
  'file',
  'image',
])

export const SourceRecordSchema = z.object({
  id: z.string().uuid(),
  type: SourceRecordTypeSchema,
  rawContent: z.string(),           // text or transcript; always populated
  audioPath: z.string().optional(), // local path only — not synced via Autobee
  imagePath: z.string().optional(), // local path only
  mimeType: z.string().optional(),
  durationSeconds: z.number().optional(),
  ...TimestampsSchema.shape,
  ...ProvenanceSchema.shape,
})

export type SourceRecord = z.infer<typeof SourceRecordSchema>

// ─── Memories ────────────────────────────────────────────────────────────────

export const MemorySchema = z.object({
  id: z.string().uuid(),
  content: z.string().min(1),
  summary: z.string().optional(),    // LLM-generated short summary
  tags: z.array(z.string()).default([]),
  ...TimestampsSchema.shape,
  ...ProvenanceSchema.shape,
  ...ConfidenceSchema.shape,
})

export type Memory = z.infer<typeof MemorySchema>

// ─── People ──────────────────────────────────────────────────────────────────

export const PersonSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  nameVariants: z.array(z.string()).default([]), // for dedup matching
  role: z.string().optional(),
  organization: z.string().optional(),
  notes: z.string().optional(),
  imagePath: z.string().optional(),
  ...TimestampsSchema.shape,
  ...ProvenanceSchema.shape,
  ...ConfidenceSchema.shape,
})

export type Person = z.infer<typeof PersonSchema>

// ─── Places ──────────────────────────────────────────────────────────────────

export const PlaceSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  address: z.string().optional(),
  virtual: z.boolean().default(false),  // zoom call, slack channel, etc.
  url: z.string().optional(),
  notes: z.string().optional(),
  ...TimestampsSchema.shape,
  ...ProvenanceSchema.shape,
  ...ConfidenceSchema.shape,
})

export type Place = z.infer<typeof PlaceSchema>

// ─── Events ──────────────────────────────────────────────────────────────────

export const EventSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1),
  description: z.string().optional(),
  eventTime: z.string().datetime().optional(),
  endTime: z.string().datetime().optional(),
  ...TimestampsSchema.shape,
  ...ProvenanceSchema.shape,
  ...ConfidenceSchema.shape,
})

export type Event = z.infer<typeof EventSchema>

// ─── Tasks ───────────────────────────────────────────────────────────────────

export const TaskStatusSchema = z.enum(['open', 'done', 'unclear', 'cancelled'])

export const TaskSchema = z.object({
  id: z.string().uuid(),
  description: z.string().min(1),
  status: TaskStatusSchema.default('open'),
  dueAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  assignedTo: z.string().optional(),  // person name or id
  ...TimestampsSchema.shape,
  ...ProvenanceSchema.shape,
  ...ConfidenceSchema.shape,
})

export type Task = z.infer<typeof TaskSchema>

// ─── Relationships ───────────────────────────────────────────────────────────

export const EntityTypeSchema = z.enum([
  'memory',
  'person',
  'place',
  'event',
  'task',
  'sourceRecord',
  'relationship',
])

export const RelationshipTypeSchema = z.enum([
  'attends',           // person → event
  'located_at',        // event/memory → place
  'mentions',          // memory/sourceRecord → person/place/event
  'derived_from',      // memory/task/person → sourceRecord
  'assigned_to',       // task → person
  'related_to',        // generic
  'part_of',           // event → event (sub-event)
  'created_by',        // any → person
])

export const RelationshipSchema = z.object({
  id: z.string().uuid(),
  fromType: EntityTypeSchema,
  fromId: z.string().uuid(),
  toType: EntityTypeSchema,
  toId: z.string().uuid(),
  relationshipType: RelationshipTypeSchema,
  ...TimestampsSchema.shape,
  ...ProvenanceSchema.shape,
})

export type Relationship = z.infer<typeof RelationshipSchema>
export type EntityType = z.infer<typeof EntityTypeSchema>
export type RelationshipType = z.infer<typeof RelationshipTypeSchema>

// ─── Extraction Result (LLM output) ──────────────────────────────────────────
// This is what we ask the LLM to produce. Partial results are tolerated.

export const ExtractionResultSchema = z.object({
  memories: z.array(z.object({
    content: z.string(),
    summary: z.string().optional(),
    tags: z.array(z.string()).optional(),
    confidence: z.number().min(0).max(1).optional(),
  })).default([]),

  people: z.array(z.object({
    name: z.string(),
    role: z.string().optional(),
    organization: z.string().optional(),
    confidence: z.number().min(0).max(1).optional(),
  })).default([]),

  places: z.array(z.object({
    name: z.string(),
    virtual: z.boolean().optional(),
    url: z.string().optional(),
    confidence: z.number().min(0).max(1).optional(),
  })).default([]),

  events: z.array(z.object({
    title: z.string(),
    description: z.string().optional(),
    eventTime: z.string().optional(), // may be relative; handle gracefully
    confidence: z.number().min(0).max(1).optional(),
  })).default([]),

  tasks: z.array(z.object({
    description: z.string(),
    dueAt: z.string().optional(),
    assignedTo: z.string().optional(),
    confidence: z.number().min(0).max(1).optional(),
  })).default([]),
})

export type ExtractionResult = z.infer<typeof ExtractionResultSchema>

// ─── Vector Index Entry ───────────────────────────────────────────────────────

export const VectorEntrySchema = z.object({
  id: z.string().uuid(),         // matches memory id
  entityType: EntityTypeSchema,
  text: z.string(),              // what was embedded
  memoryId: z.string().uuid().optional(),
  sourceRecordId: z.string().uuid().optional(),
})

export type VectorEntry = z.infer<typeof VectorEntrySchema>

// ─── Query / Answer ───────────────────────────────────────────────────────────

export const SearchResultSchema = z.object({
  entry: VectorEntrySchema,
  score: z.number(),             // cosine similarity
  snippet: z.string(),
})

export const AnswerSchema = z.object({
  question: z.string(),
  answer: z.string(),
  sources: z.array(SearchResultSchema),
  generatedAt: z.string().datetime(),
})

export type SearchResult = z.infer<typeof SearchResultSchema>
export type Answer = z.infer<typeof AnswerSchema>

// ─── Autobee Operations (append-only write model) ────────────────────────────
// All writes are appends. Updates are new records with the same logical id.
// The storage layer folds these into current state.

export const WriteOpTypeSchema = z.enum([
  'put',    // insert or update
  'del',    // soft delete
])

export const WriteOpSchema = z.object({
  op: WriteOpTypeSchema,
  entityType: EntityTypeSchema,
  key: z.string(),               // e.g. "memory/uuid"
  value: z.unknown().optional(), // serialized entity
  deviceId: z.string(),
  timestamp: z.string().datetime(),
})

export type WriteOp = z.infer<typeof WriteOpSchema>
