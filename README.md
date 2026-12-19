# 🤖 Creater AI Assistant (10/10 Phases Complete)

> A local-first, proactive, emotionally intelligent Personal JARVIS OS with Hinglish support, native `sqlite-vec` memory, parallel self-spawning sub-agents, zero-lag streaming voice, and full Windows control — tuned for **16 GB RAM CPU-only laptops**.

![Bun](https://img.shields.io/badge/runtime-Bun-f9a8d4?style=flat-square)
![TypeScript](https://img.shields.io/badge/lang-TypeScript-3178c6?style=flat-square)
![Ollama](https://img.shields.io/badge/LLM-Ollama-white?style=flat-square)
![sqlite-vec](https://img.shields.io/badge/Vectors-sqlite--vec-00b894?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-green?style=flat-square)

---

## ✨ Key Capabilities

- ⚡ **16 GB CPU-Safe Parallel Engine** — RAM-aware `OllamaPriorityQueue` (`OLLAMA_NUM_PARALLEL=2`) + `ramGuard` auto-throttling + `<2 ms` local semantic LLM cache + `<5 ms` Hinglish intent routing.
- 🤖 **Parallel & Self-Spawning Sub-Agents** — `dynamicSwarm` automatically decomposes compound Hinglish/English requests into parallel specialist workers + strict Zod structured-output validation + isolated **QuickJS WASM Code Sandbox** (`<50 ms`, zero Docker).
- 🧠 **Native `sqlite-vec` 3-Tier Memory** — Persistent SQLite + native KNN vector search (`vectors.db`) + atomic hot-backup (`VACUUM INTO`) with optional `rclone` sync.
- 🎙️ **Zero-Lag Voice, Wake Word & Emotion** — Adaptive noise-floor VAD, keyless Hinglish wake-phrase matching (`"Hey Creater ..."`), sentence-by-sentence streaming Indian neural TTS (`msedge-tts` + Piper/SAPI offline fallback), barge-in interrupt, and acoustic voice-emotion analysis.
- 🖥️ **Visible On-Screen Automation & 16 Power Tools** — Defuddle clean web reader, pure-TS PDF/Word/Excel reader (`unpdf`, `mammoth`, `xlsx`), local spreadsheet Data Analyst, YouTube Hinglish summarizer, Everything (`es.exe`) instant PC search, and Windows visible window focus control.
- 🎛️ **Live JARVIS Control Panel (`/jarvis`)** — Real-time RAM gauge, `sqlite-vec` & cache telemetry, 1-click Fabric skills, parallel swarm launcher, and browser voice input.
- 📱 **Phone-to-Laptop Remote Control & 250+ Apps** — Telegram (text + voice-note-to-voice-note!), WhatsApp (`Baileys` with strict sender whitelist), `ntfy` instant push alerts, `chokidar` proactive Downloads watcher, Hinglish Weekly Life & Mood Review, and **Composio MCP** bridge with outbound safety confirmation gate.

---

## 🚀 Quick Start (Windows — 16 GB RAM CPU)

### Prerequisites
- [Bun](https://bun.sh) >= 1.1.0
- [Ollama](https://ollama.ai) running locally

### 1. Install Dependencies & Configure Environment
```powershell
bun install
cp .env.example .env
```

### 2. Pull Lightweight Local Models (~3.1 GB Total)
```powershell
ollama pull qwen2.5:3b
ollama pull qwen2.5:1.5b
ollama pull nomic-embed-text
```

### 3. Run Full System Diagnostic
```powershell
bun run diagnostic.ts
```

### 4. Launch (1-Click Parallel Launcher)
```powershell
# Launch TUI with OLLAMA_NUM_PARALLEL=2 & RAM check
.\start-creater.ps1

# Launch Live JARVIS Web Dashboard (http://localhost:3000/jarvis)
.\start-creater.ps1 -Mode web

# Launch BOTH TUI + Web Dashboard together
.\start-creater.ps1 -Mode all
```

---

## 🛠️ 16 Built-In Power Tools (`src/tools/powerTools.ts`)

| Category | Tools |
|---|---|
| **Compute & Swarm** | `run_code_sandbox` (QuickJS WASM), `run_parallel_swarm` (Dynamic Sub-Agents) |
| **Files & Data** | `read_document` (PDF/DOCX/XLSX/CSV), `analyze_spreadsheet`, `search_pc_files` (`es.exe` / `fast-glob`) |
| **Web & Apps** | `read_web_page` (Defuddle), `summarize_youtube`, `composio_apps` (250+ apps with safety gate) |
| **Windows Control** | `list_windows`, `focus_window` |
| **Proactive & Skills** | `laptop_doctor`, `get_weather` (Open-Meteo), `send_phone_alert` (`ntfy`), `backup_brain`, `weekly_review`, `run_fabric_skill` (10 ready skills) |

---

## 📱 Remote Commands (TUI / Web / Telegram / WhatsApp)

- `/doctor` — Live 16 GB RAM, CPU, open apps, `sqlite-vec` & cache health check
- `/find <name>` — Instant whole-PC file search
- `/windows` & `/focus <app>` — List or focus visible Windows apps
- `/weather [city]` — Live zero-API-key weather
- `/parallel <task 1> aur <task 2>` — Spawn parallel specialist sub-agents
- `/sandbox <code>` — Run JS safely in QuickJS WASM sandbox
- `/skills` & `/fabric <skill> <text>` — Run built-in Fabric skills (`summarize_hinglish`, `analyze_logs`, `create_quiz`, etc.)
- `/backup` & `/weekly` — Atomic brain backup & Hinglish Weekly Life/Mood Review
- `/apps` — Check Composio MCP connected apps status

---

## 🔧 Available Scripts

| Script | Description |
|---|---|
| `.\start-creater.ps1` | 1-click parallel launcher (`-Mode tui \| dev \| web \| all`) |
| `bun run diagnostic.ts` | Full 12-point system health diagnostic |
| `bun run dev` | Start backend with hot reload |
| `bun run tui` | Launch Terminal UI |
| `bun run web:dev` | Launch Web UI + `/jarvis` Control Panel |
| `bun run test` | Run automated test suite |
| `bun run typecheck` | TypeScript type checking (`tsc --noEmit`) |

---

## 📜 License

MIT — Build your own Creater!
