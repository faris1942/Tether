# Recall — Cross-Device Local-First AI Memory

A private, local-first "perfect recall" assistant. Capture memories and notes via text or voice, have entities (people, tasks, events) extracted locally by a small LLM, sync across devices over P2P, and query your knowledge with natural-language questions — all without ever touching a cloud API.

## Stack Summary

| Layer | Technology | Why |
|---|---|---|
| **Language** | TypeScript (strict) | Typed end-to-end; enforces schema contracts across all layers |
| **AI runtime** | `@qvac/sdk` | All inference local: LLM, STT (Whisper), embeddings, TTS (Kokoro). No hosted APIs. |
| **LLM** | Llama 3.2 3B Instruct Q4_0 | Best quality/RAM tradeoff for extraction + answering on 8–16GB target |
| **Embeddings** | nomic-embed-text-v1.5 | 768-dim, high quality, ~250MB — stays loaded permanently |
| **STT** | Whisper Small EN | Fast, accurate enough for voice notes |
| **TTS** | Kokoro | Lightweight ONNX model; loaded on demand only |
| **Storage** | Autobase + Hyperbee (Holepunch) | Append-only, multi-writer, P2P-native. Each write is a signed append; view is deterministically reconstructed |
| **P2P sync** | Hyperswarm | NAT-traversal via DHT; devices discover each other by swarm topic key |
| **Vector index** | usearch (HNSW) | Fast ANN search, Node.js bindings, cosine similarity, persisted to disk |
| **Serialization** | msgpackr | Compact binary encoding for Autobee values |
| **Schema validation** | Zod | Runtime validation at all layer boundaries; enables partial recovery from bad LLM output |
| **API server** | Fastify | Lightweight, typed, handles multipart audio uploads |
| **UI framework** | React + Vite | Fast dev, simple SPA served locally |
| **Testing** | Vitest | Native ESM, fast, great TypeScript support |

## Setup

### Prerequisites

- Node.js 22+
- A machine with a GPU (Apple Silicon, NVIDIA) for acceptable inference speed
- `@qvac/sdk` requires the QVAC runtime — see [QVAC installation](https://docs.qvac.tether.io/sdk/getting-started/installation/)

### Install

```bash
git clone <repo>
cd recall-app
npm install
```

### Run

```bash
# Terminal 1 — API server (handles QVAC model loading, Autobee storage)
npm run dev:api

# Terminal 2 — React UI
npm run dev:ui
```

Open `http://localhost:5173`

The first run will download models via QVAC's distributed registry (~2–4GB total). Subsequent runs load from cache.

### Simulating Multiple Devices

```bash
# Device 1
DEVICE_ID=device-a npm run dev:api

# Device 2 (different port, different storage path)
DEVICE_ID=device-b PORT=3002 STORAGE_PATH=~/.recall-app-b npm run dev:api
```

In the UI → Sync tab: start sync on Device A, copy the key, paste it into Device B's "Join peer" field.

## Running Tests

```bash
npm test              # all tests
npm run test:watch    # watch mode
npm run test:coverage # with coverage report
```

Tests do **not** require QVAC models — AI calls are mocked. Only the storage integration tests use real Autobee/Hypercore (in-memory temp dirs).

---

## Architecture Notes

### Layer boundaries

```
UI (React)
  ↕ HTTP
API (Fastify)
  ↕ method calls
Domain (RecallService)
  ↕              ↕
AI (QvacService)   Storage (StorageLayer)
                       ↕
                   Retrieval (VectorIndex)
```

Each layer has a single responsibility and is independently testable. The domain layer is the only place that touches all three dependencies.

### Autobee / storage model

Writes are **always appends** — never mutations. An "update" is a new `put` op for the same key; the apply function uses last-write-wins. This means:

- No CRDT complexity for simple fields
- Task status updates are new records, not patches
- The entire history is preserved in the append log

The Hyperbee view is reconstructed deterministically from the Autobase linearized log. On a new device joining sync, the view is rebuilt locally.

### Vector index

The vector index is **never synced**. Each device builds its own index from Autobee records. On first join:

1. Autobee sync pulls all records
2. `POST /index/rebuild` re-embeds all memories
3. Semantic search becomes available

During rebuild, the API falls back to returning the most recent memories as context (text-only retrieval). The UI shows an "Index building…" indicator.

### Model hot-swap

Only one on-demand model (LLM, STT, TTS) is loaded at a time. The embedding model stays resident (~250MB). Hot-swap order for a voice capture:

```
Load STT → transcribe → unload STT
Load LLM → extract entities → answer query → unload LLM (if TTS follows)
Load TTS → synthesize → unload TTS
```

This keeps peak RAM under ~4GB on top of the OS, fitting 8GB target hardware.

---

## Model Choices and Tradeoffs

| Model | Size | Notes |
|---|---|---|
| Llama 3.2 3B Q4_0 | ~2GB | Good instruction following at 3B scale. Phi-3 Mini is an alternative if extraction quality needs improvement. |
| nomic-embed-text-v1.5 | ~250MB | 768-dim, strong semantic similarity. Always resident. |
| Whisper Small EN | ~500MB | Fast. Whisper Medium for better accuracy at cost of ~1GB more RAM. |
| Kokoro TTS | ~100MB | Fast, natural-sounding. Loaded on demand only. |

All models are fetched from QVAC's distributed registry on first use and cached locally.

---

## Known Limitations

- **Entity dedup is heuristic**: Name matching uses substring + variant lookup, not embeddings. Two devices capturing "Jake" and "Jake Wilson" won't reliably merge without a reconciliation step.

- **Audio files don't sync**: Raw audio stays on the capturing device. Transcripts and extracted entities sync via Autobee. This is by design (binary file sync is out of scope).

- **Vector index rebuild on new devices**: Joining a large swarm with 500+ memories will take several minutes to rebuild the embedding index. The app remains usable during rebuild (falls back to text search).

- **LLM extraction quality at 3B scale**: Small models sometimes miss entities, hallucinate roles, or produce malformed JSON. The Zod partial-recovery layer catches most failures, but very complex voice notes may under-extract.

- **Sync requires initial online**: Hyperswarm needs DHT connectivity for initial peer discovery. Once peers have connected once, they can sync directly.

- **No multi-device conflict resolution for tasks**: If two devices close the same task simultaneously before syncing, the last-write-wins merge may resurrect a completed task. A proper CRDT or vector clock approach would fix this at the cost of significantly more complexity.

- **No auth/encryption at rest**: Data is stored plaintext locally. Hypercore transport is encrypted, but local storage is not.

- **TTS is blocking**: Answer TTS plays after the full answer is generated, not streamed. Streaming TTS would require a different audio pipeline.
