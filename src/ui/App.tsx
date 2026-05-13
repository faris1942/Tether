import { useState, useEffect, useCallback, useRef } from 'react'

const API = 'http://localhost:3001'

// ─── Types ────────────────────────────────────────────────────────────────────

interface Memory { id: string; content: string; summary?: string; tags: string[]; confidence: number; createdAt: string }
interface Task { id: string; description: string; status: string; dueAt?: string; assignedTo?: string; lowConfidence: boolean }
interface Person { id: string; name: string; role?: string; organization?: string }
interface Source { entry: { text: string; entityType: string }; score: number; snippet: string }
interface AnswerResult { question: string; answer: string; sources: Source[]; generatedAt: string }
interface Stats { deviceId: string; memories: number; tasks: number; people: number; vectorIndexSize: number; openTasks: number }

// ─── API helpers ──────────────────────────────────────────────────────────────

async function api<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(API + path, opts)
  if (!res.ok) throw new Error(`API error ${res.status}`)
  return res.json() as Promise<T>
}

// ─── Hooks ────────────────────────────────────────────────────────────────────

function useStatus() {
  const [stats, setStats] = useState<Stats | null>(null)
  const refresh = useCallback(() => {
    api<Stats>('/status').then(setStats).catch(console.warn)
  }, [])
  useEffect(() => { refresh(); const t = setInterval(refresh, 5000); return () => clearInterval(t) }, [refresh])
  return { stats, refresh }
}

// ─── Components ───────────────────────────────────────────────────────────────

function StatusBar({ stats }: { stats: Stats | null }) {
  if (!stats) return <div className="status-bar">Connecting...</div>
  return (
    <div className="status-bar">
      <span className="dot green" />
      <span>Device: <code>{stats.deviceId}</code></span>
      <span className="sep">·</span>
      <span>{stats.memories} memories</span>
      <span className="sep">·</span>
      <span>{stats.openTasks} open tasks</span>
      <span className="sep">·</span>
      <span>{stats.vectorIndexSize} vectors</span>
      <span className="sep">·</span>
      <span>{stats.people} people</span>
    </div>
  )
}

function CapturePanel({ onCapture }: { onCapture: () => void }) {
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<{ memories: Memory[]; tasks: Task[]; people: Person[]; partial: boolean } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [pipeline, setPipeline] = useState('')

  const submitText = async () => {
    if (!text.trim()) return
    setLoading(true); setResult(null); setPipeline('Extracting entities...')
    try {
      const r = await api<{ memories: Memory[]; tasks: Task[]; people: Person[]; extractionPartial: boolean; memoriesCount: number }>('/capture/text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      setResult({ memories: r.memories, tasks: r.tasks, people: r.people, partial: r.extractionPartial })
      setText('')
      onCapture()
    } catch (e) {
      console.error(e)
    } finally {
      setLoading(false); setPipeline('')
    }
  }

  const submitAudio = async (file: File) => {
    setLoading(true); setResult(null)
    const steps = ['Transcribing audio...', 'Extracting entities...', 'Indexing...']
    let i = 0
    const interval = setInterval(() => { setPipeline(steps[i++ % steps.length] ?? ''); }, 2000)
    const form = new FormData(); form.append('file', file)
    try {
      const r = await api<{ memories: Memory[]; tasks: Task[]; extractionPartial: boolean; transcript: string }>('/capture/audio', {
        method: 'POST', body: form,
      })
      setResult({ memories: r.memories, tasks: r.tasks, people: [], partial: r.extractionPartial })
      onCapture()
    } finally {
      clearInterval(interval); setLoading(false); setPipeline('')
    }
  }

  return (
    <section className="panel">
      <h2>Capture</h2>
      <div className="capture-input">
        <textarea
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder="Type a memory, note, or voice note transcript..."
          rows={4}
          onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submitText() }}
        />
        <div className="capture-actions">
          <button onClick={submitText} disabled={loading || !text.trim()} className="btn primary">
            {loading ? pipeline || 'Processing...' : 'Save ⌘↩'}
          </button>
          <button onClick={() => fileRef.current?.click()} disabled={loading} className="btn secondary">
            🎙 Import audio
          </button>
          <input ref={fileRef} type="file" accept="audio/*" hidden onChange={e => {
            const f = e.target.files?.[0]; if (f) submitAudio(f)
          }} />
        </div>
      </div>
      {loading && (
        <div className="pipeline-status">
          <div className="spinner" />
          {pipeline}
        </div>
      )}
      {result && (
        <div className="extraction-result">
          {result.partial && <div className="warning">⚠ Low-confidence extraction — some entities may be incomplete</div>}
          {result.memories.length > 0 && (
            <div className="extracted-group">
              <strong>Memories ({result.memories.length})</strong>
              {result.memories.map(m => (
                <div key={m.id} className="extracted-chip memory">
                  {m.content}
                  {m.confidence < 0.7 && <span className="confidence low">low confidence</span>}
                </div>
              ))}
            </div>
          )}
          {result.tasks.length > 0 && (
            <div className="extracted-group">
              <strong>Tasks ({result.tasks.length})</strong>
              {result.tasks.map(t => (
                <div key={t.id} className="extracted-chip task">
                  ☐ {t.description}
                  {t.dueAt && <span className="due"> · due {new Date(t.dueAt).toLocaleDateString()}</span>}
                </div>
              ))}
            </div>
          )}
          {result.people.length > 0 && (
            <div className="extracted-group">
              <strong>People ({result.people.length})</strong>
              {result.people.map(p => (
                <div key={p.id} className="extracted-chip person">👤 {p.name}{p.role ? ` · ${p.role}` : ''}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function QueryPanel() {
  const [question, setQuestion] = useState('')
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<AnswerResult | null>(null)
  const [tts, setTts] = useState(false)

  const ask = async () => {
    if (!question.trim()) return
    setLoading(true); setResult(null)
    try {
      const r = await api<AnswerResult>('/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, tts }),
      })
      setResult(r)
    } finally {
      setLoading(false)
    }
  }

  const examples = [
    'What did I promise my teammate?',
    'Who mentioned the planning meeting?',
    'What tasks are still open?',
    'Summarize everything about this week',
  ]

  return (
    <section className="panel">
      <h2>Ask</h2>
      <div className="query-input">
        <input
          value={question}
          onChange={e => setQuestion(e.target.value)}
          placeholder="What do you want to recall?"
          onKeyDown={e => { if (e.key === 'Enter') ask() }}
        />
        <div className="query-actions">
          <button onClick={ask} disabled={loading || !question.trim()} className="btn primary">
            {loading ? 'Thinking...' : 'Ask'}
          </button>
          <label className="tts-toggle">
            <input type="checkbox" checked={tts} onChange={e => setTts(e.target.checked)} />
            🔊 Speak answer
          </label>
        </div>
      </div>
      <div className="example-queries">
        {examples.map(q => (
          <button key={q} className="example-chip" onClick={() => setQuestion(q)}>{q}</button>
        ))}
      </div>
      {result && (
        <div className="answer-block">
          <div className="answer-text">{result.answer}</div>
          {result.sources.length > 0 && (
            <div className="sources">
              <strong>Sources</strong>
              {result.sources.map((s, i) => (
                <div key={i} className="source-card">
                  <span className="source-idx">[{i + 1}]</span>
                  <span className="source-text">{s.snippet}</span>
                  <span className="source-score">{(s.score * 100).toFixed(0)}%</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function MemoryList({ refresh }: { refresh: boolean }) {
  const [memories, setMemories] = useState<Memory[]>([])
  useEffect(() => {
    api<{ memories: Memory[] }>('/memories').then(r => setMemories(r.memories)).catch(console.warn)
  }, [refresh])

  if (memories.length === 0) return <div className="empty">No memories yet. Capture something!</div>

  return (
    <div className="memory-list">
      {memories.map(m => (
        <div key={m.id} className={`memory-item ${m.confidence < 0.6 ? 'low-conf' : ''}`}>
          <p>{m.content}</p>
          {m.tags.length > 0 && (
            <div className="tags">{m.tags.map(t => <span key={t} className="tag">{t}</span>)}</div>
          )}
          <span className="ts">{new Date(m.createdAt).toLocaleString()}</span>
          {m.confidence < 0.6 && <span className="confidence-badge">⚠ low confidence</span>}
        </div>
      ))}
    </div>
  )
}

function TaskList({ refresh }: { refresh: boolean }) {
  const [tasks, setTasks] = useState<Task[]>([])

  const load = useCallback(() => {
    api<{ tasks: Task[] }>('/tasks').then(r => setTasks(r.tasks)).catch(console.warn)
  }, [])

  useEffect(() => { load() }, [refresh, load])

  const toggle = async (task: Task) => {
    const newStatus = task.status === 'open' ? 'done' : 'open'
    await api(`/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus }),
    })
    load()
  }

  const open = tasks.filter(t => t.status === 'open')
  const done = tasks.filter(t => t.status === 'done')

  return (
    <div className="task-list">
      {open.map(t => (
        <div key={t.id} className={`task-item ${t.lowConfidence ? 'low-conf' : ''}`} onClick={() => toggle(t)}>
          <span className="checkbox">☐</span>
          <span className="task-desc">{t.description}</span>
          {t.dueAt && <span className="due">{new Date(t.dueAt).toLocaleDateString()}</span>}
          {t.lowConfidence && <span className="badge">⚠</span>}
        </div>
      ))}
      {done.length > 0 && (
        <div className="done-tasks">
          <div className="done-label">Completed ({done.length})</div>
          {done.map(t => (
            <div key={t.id} className="task-item done" onClick={() => toggle(t)}>
              <span className="checkbox">☑</span>
              <span className="task-desc">{t.description}</span>
            </div>
          ))}
        </div>
      )}
      {tasks.length === 0 && <div className="empty">No tasks extracted yet.</div>}
    </div>
  )
}

function SyncPanel() {
  const [syncKey, setSyncKey] = useState('')
  const [peerKey, setPeerKey] = useState('')
  const [syncing, setSyncing] = useState(false)

  const start = async () => {
    const r = await api<{ key: string }>('/sync/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    setSyncKey(r.key); setSyncing(true)
  }

  const join = async () => {
    await api('/sync/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ peerKey }),
    })
  }

  return (
    <section className="panel sync-panel">
      <h2>Sync</h2>
      {!syncing ? (
        <button className="btn primary" onClick={start}>Start P2P Sync</button>
      ) : (
        <div>
          <div className="sync-key-block">
            <strong>Your sync key:</strong>
            <code className="sync-key">{syncKey}</code>
            <button className="btn sm" onClick={() => navigator.clipboard.writeText(syncKey)}>Copy</button>
          </div>
          <div className="sync-status"><span className="dot green" /> Advertising on swarm</div>
        </div>
      )}
      <div className="join-peer">
        <input value={peerKey} onChange={e => setPeerKey(e.target.value)} placeholder="Paste peer sync key..." />
        <button className="btn secondary" onClick={join} disabled={!peerKey.trim()}>Join peer</button>
      </div>
    </section>
  )
}

// ─── App ──────────────────────────────────────────────────────────────────────

type Tab = 'capture' | 'ask' | 'memories' | 'tasks' | 'sync'

export default function App() {
  const [tab, setTab] = useState<Tab>('capture')
  const [captureVersion, setCaptureVersion] = useState(0)
  const { stats } = useStatus()

  const onCapture = () => setCaptureVersion(v => v + 1)

  return (
    <div className="app">
      <header>
        <h1>🧠 Recall</h1>
        <StatusBar stats={stats} />
      </header>
      <nav>
        {(['capture', 'ask', 'memories', 'tasks', 'sync'] as Tab[]).map(t => (
          <button key={t} onClick={() => setTab(t)} className={tab === t ? 'active' : ''}>
            {t === 'capture' ? '✏ Capture' : t === 'ask' ? '💬 Ask' : t === 'memories' ? '🧠 Memories' : t === 'tasks' ? '☐ Tasks' : '🔄 Sync'}
          </button>
        ))}
      </nav>
      <main>
        {tab === 'capture' && <CapturePanel onCapture={onCapture} />}
        {tab === 'ask' && <QueryPanel />}
        {tab === 'memories' && <><h2>Memories</h2><MemoryList refresh={captureVersion > 0} /></>}
        {tab === 'tasks' && <><h2>Tasks</h2><TaskList refresh={captureVersion > 0} /></>}
        {tab === 'sync' && <SyncPanel />}
      </main>
    </div>
  )
}
