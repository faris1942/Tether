/**
 * API Server
 *
 * Thin HTTP layer over RecallService.
 * Runs locally — the React UI talks to this.
 */

import Fastify from 'fastify'
import cors from '@fastify/cors'
import multipart from '@fastify/multipart'
import { writeFile, mkdir } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { createStorageLayer } from '../storage/StorageLayer.js'
import { getQvacService } from '../ai/QvacService.js'
import { createVectorIndex } from '../retrieval/VectorIndex.js'
import { RecallService } from '../domain/RecallService.js'

const PORT = 3001
const STORAGE_PATH = join(process.env['HOME'] ?? tmpdir(), '.recall-app')
const DEVICE_ID = process.env['DEVICE_ID'] ?? `device-${Math.random().toString(36).slice(2, 8)}`

// ─── Bootstrap ────────────────────────────────────────────────────────────────

async function bootstrap() {
  await mkdir(STORAGE_PATH, { recursive: true })
  await mkdir(join(STORAGE_PATH, 'audio'), { recursive: true })
  await mkdir(join(STORAGE_PATH, 'tts'), { recursive: true })

  const storage = await createStorageLayer({ storagePath: STORAGE_PATH, deviceId: DEVICE_ID })
  const ai = await getQvacService()
  const vectorIndex = await createVectorIndex(join(STORAGE_PATH, 'vector'))
  const recall = new RecallService(storage, ai, vectorIndex)

  return { storage, recall }
}

// ─── Server ───────────────────────────────────────────────────────────────────

async function startServer() {
  const { storage, recall } = await bootstrap()

  const app = Fastify({ logger: { level: 'warn' } })

  await app.register(cors, { origin: 'http://localhost:5173' })
  await app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } }) // 50MB

  // ── Capture ────────────────────────────────────────────────────────────────

  app.post('/capture/text', async (req, reply) => {
    const { text } = req.body as { text: string }
    if (!text?.trim()) return reply.status(400).send({ error: 'text is required' })

    const result = await recall.captureText({ text, deviceId: DEVICE_ID })
    return reply.send({
      sourceRecordId: result.sourceRecord.id,
      memoriesCount: result.memories.length,
      tasksCount: result.tasks.length,
      peopleCount: result.people.length,
      extractionPartial: result.extractionPartial,
      memories: result.memories,
      tasks: result.tasks,
      people: result.people,
    })
  })

  app.post('/capture/audio', async (req, reply) => {
    const data = await req.file()
    if (!data) return reply.status(400).send({ error: 'audio file required' })

    const audioPath = join(STORAGE_PATH, 'audio', `${Date.now()}.wav`)
    const chunks: Buffer[] = []
    for await (const chunk of data.file) chunks.push(chunk)
    await writeFile(audioPath, Buffer.concat(chunks))

    const result = await recall.captureAudio({ audioPath, deviceId: DEVICE_ID })
    return reply.send({
      sourceRecordId: result.sourceRecord.id,
      transcript: result.sourceRecord.rawContent,
      memoriesCount: result.memories.length,
      tasksCount: result.tasks.length,
      extractionPartial: result.extractionPartial,
      memories: result.memories,
      tasks: result.tasks,
    })
  })

  // ── Query ──────────────────────────────────────────────────────────────────

  app.post('/query', async (req, reply) => {
    const { question, tts } = req.body as { question: string; tts?: boolean }
    if (!question?.trim()) return reply.status(400).send({ error: 'question is required' })

    const ttsOutputPath = tts
      ? join(STORAGE_PATH, 'tts', `${Date.now()}.wav`)
      : undefined

    const result = await recall.query(question, { tts, ttsOutputPath })

    return reply.send({
      question: result.answer.question,
      answer: result.answer.answer,
      sources: result.answer.sources,
      generatedAt: result.answer.generatedAt,
      audioAvailable: !!result.audioPath,
      audioPath: result.audioPath,
    })
  })

  // ── List ───────────────────────────────────────────────────────────────────

  app.get('/memories', async (_req, reply) => {
    const memories = await storage.list('memory', { limit: 50 })
    return reply.send({ memories })
  })

  app.get('/tasks', async (_req, reply) => {
    const tasks = await storage.list('task', { limit: 100 })
    return reply.send({ tasks })
  })

  app.patch('/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const { status } = req.body as { status: string }
    const task = await storage.get('task', id)
    if (!task) return reply.status(404).send({ error: 'task not found' })

    const updated = { ...task, status: status as 'open' | 'done', updatedAt: new Date().toISOString() }
    await storage.put('task', updated)
    return reply.send({ task: updated })
  })

  app.get('/people', async (_req, reply) => {
    const people = await storage.list('person')
    return reply.send({ people })
  })

  // ── Sync ───────────────────────────────────────────────────────────────────

  app.post('/sync/start', async (_req, reply) => {
    const { key } = await storage.startSync()
    return reply.send({ key, deviceId: DEVICE_ID })
  })

  app.post('/sync/join', async (req, reply) => {
    const { peerKey } = req.body as { peerKey: string }
    await storage.joinPeer(peerKey)
    return reply.send({ joined: true })
  })

  app.post('/sync/stop', async (_req, reply) => {
    await storage.stopSync()
    return reply.send({ stopped: true })
  })

  // ── Maintenance ────────────────────────────────────────────────────────────

  app.post('/index/rebuild', async (_req, reply) => {
    let done = 0, total = 0
    await recall.rebuildVectorIndex((d, t) => { done = d; total = t })
    return reply.send({ done, total })
  })

  app.get('/status', async (_req, reply) => {
    const stats = await recall.getStats()
    return reply.send({
      deviceId: DEVICE_ID,
      ...stats,
    })
  })

  // ── Start ──────────────────────────────────────────────────────────────────

  await app.listen({ port: PORT, host: '127.0.0.1' })
  console.log(`✅ Recall API running on http://127.0.0.1:${PORT}`)
  console.log(`   Device ID: ${DEVICE_ID}`)
  console.log(`   Storage: ${STORAGE_PATH}`)
}

startServer().catch(err => {
  console.error('Failed to start server:', err)
  process.exit(1)
})
