# Changelog: MECHSTUDY OS

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [2.1.0] — 2026-12-26

### Added
- **BKP + GP Sir Hybrid Pencil Whiteboard Tutor (`whiteboard.ts`, `whiteboardPromptHelpers.ts`, `WhiteboardCanvas.tsx`, `WhiteboardTutorView.tsx`):**
  - True 60fps AI-controlled 1280×720 **Dark-Mode-First chalkboard (`#0B1120`)** synced strictly beat-by-beat (`beats[]` barrier) with **Spark Live Voice (`Leda`)** over `@google/genai` (`v1beta`) and dedicated **OpenRouter (`openrouter.ai`)** script generation (zero generic placeholder charts or PDF image pasting).
  - Live board mutation primitives: `erase_region`, `circle_and_link`, `comparison_grid_2x2`, and interactive `pause_for_student` countdown banner (**Try It Yourself / Resume Now**).
  - **Teaching Persona Presets (`Settings → Reader & AI` & Whiteboard Toolbar):** `BKP + GP Sir Hybrid (Default)` (two-layer Hinglish intuition + exam-ready English definitions, GP Sir question-first Math pre-checks, zero-skip algebra, SI unit enforcement, exam trap warnings, and dual-pass PYQ back-substitution checks with **`Verified Answer ✓`** badge), `Pure GATE Professor`, and `Custom Style Prompt`.
- **Multi-Account Fast Video Factory & Ordered Lectures (`videoFactoryPool.ts`, `lecturesOrdering.ts`):**
  - Multi-account Chrome CDP pool (`nlm_accounts`, Migration `v24`) with atomic queue claiming, isolated download staging, and automatic failover on per-account quota limits; plus **Exam-Sprint** (~12–15 Explainer videos/unit-grouped) vs **Deep** pacing and deterministic `lesson_order` sorting across Lectures.
- **Solvely-Style Study Upgrades (`v25` Migration):**
  - 5-Block Verified Engineering Numerical Solver, PYQ-Weighted Exam Predictor (`>= 90%` Tiered Mocks), Practice Similar Variation, Diagram-Aware Flashcards (`mechstudy://flashcard-diagram`), and Last-Night Exam Cheat Sheet PDF export.
- **Playwright Electron E2E Smoke Suite (`tests/e2e/smoke.spec.mjs`):**
  - Automated E2E verification driving the built Electron window against an isolated temp DB to verify dark `<select>` / `<option>` contrast (`>= 7:1`), semester-grouped subject selectors, `RTU ↔ GATE` isolation, and zero uncaught page/React errors.

### Fixed
- **Global Native Dropdown Contrast (`index.css`, `store.ts`):** Enforced dark/light `color-scheme` and explicit `#0f172a`/`#f1f5f9` colors on all `select`, `.select`, `select option`, and `select optgroup` elements so native dropdown popups never render white-on-white text in Dark Mode.
- **Whiteboard SQLite Schema Lookup (`pageTextHelper.ts`):** Replaced stale `ocr_text` / `document_pages_fts` queries across `whiteboard.ts`, `orchestrator.ts`, and `verifiedSolver.ts` with runtime `PRAGMA table_info(document_pages)` and `sqlite_master` (`fts_pages`) inspection.
- **Resilient JSON Recovery (`jsonSafe.ts`, `whiteboard.ts`):** Added structural ellipsis/comment stripping, missing comma repair, loose quote/truncation recovery, free-model rotation, and deterministic verified-PYQ sheet assembly fallback.

---

## [2.0.0] — 2026-12-21

### Added
- **Auto-Lecture Video Factory (`notebooklmAutomation.ts`, `videoFactory.ts`, `VideoFactoryDrawer.tsx`):**
  - Dual **Customised Topic + Custom Visual Style** prompt generation (`visual_prompt` column in Migration `v22`) tailored per engineering topic with animated visual cues, worked numerical examples, and 1 closing PYQ challenge.
  - Real system Chrome/Edge launcher over `127.0.0.1` CDP (`nlm-chrome-profile`) forcing direct downloads into `Downloads\video` and watching `.mp4` completion via `videoFolderWatcher.ts`.
  - Hover-to-reveal Studio `⋮` -> `Download` automation (`hoverAndDownloadStudioCard`) plus **"Download Ready Videos from NotebookLM"** (`syncReadyNotebookVideos`) sweep deduplicated by SQLite `nlm_artifact_signature` (Migration `v23`).
  - **Active Queue vs. History** sub-tabs with configurable automatic completed-job pruning (default last 5, leaving imported `lectures` rows and `.mp4` files intact).
  - Centralized **Settings → Video Factory** (`SettingsPage.tsx`) supporting **`Explainer`** (default), **`Short`**, and **`Cinematic`** format selection, history limit, quota fallback hours, and auto-sweep toggle.
- **3-Level Drill-Down Lectures UI (`LecturesPage.tsx`, `lecturesUiHelpers.ts`):**
  - Clean `Subjects → Units → Topic Videos` grid/list hierarchy with breadcrumb navigation, Continue Watching card, unit completion bars, and syllabus coverage badges (`Sufficient` / `Additional Theory Needed`).

### Changed & Fixed
- **Queue Topic Advancement & Cooldown Parsing:** Decoupled `ready_to_download` state from `pending`, checked covered `lectures` before generation, and parsed exact NotebookLM reset/schedule text (`parseNotebookLmResetTime`, e.g., `Scheduled for after 2am`) rather than blindly waiting 5 hours.
- **Direct Gemini Engine & Dead Code Cleanup:** Removed remaining legacy `startOllama` / `ollamaHost` stubs and UI references; standardized on direct Google AI Studio `@google/genai` (`v1beta`).
- **Repository Hygiene:** Updated `.gitignore` to exclude personal `Video/` directories, video media files, `*.exe` binaries, and Chrome profile folders.

---

## [1.1.0] — 2026-12-19

### Added
- **Auto-Lecture Video Factory (Gemini + NotebookLM):**
  - Automatic subject PDF selector (`videoFactorySources.ts`) preferring detailed notes over short notes and excluding Technical Communication (`3ME1-02`/`4ME1-02`).
  - Non-destructive `pdf-lib` PDF chunk splitter creating upload-ready chunks inside OS temp folders without altering original PDFs.
  - Granular Unit & Topic video planner (`videoFactoryPlanner.ts`) guaranteeing 100% syllabus topic coverage with interactive visuals, first-principles explanations, concrete worked numerical examples, and 1 closing PYQ challenge per video.
  - Persistent SQLite queue & 5-hour quota cooldown auto-resume (`video_gen_jobs` & `video_gen_items`, Migration `v21`), Manual Assist fallback drawer (`VideoFactoryDrawer.tsx`), step-by-step **"How to Study This Subject"** roadmap, and AI Tutor tool `generate_subject_lecture_videos`.

### Fixed
- **RTU & GATE Exam / Paper-Making Engine:**
  - Enforced 60-minute / 30-mark timing for RTU MT-1 & MT-2, added unit-scoped `rtu_pyqs` matching (fixing the `solution_text` column lookup), added deterministic local PYQ fallback (`rtuPaperFallback.ts`), scanned handwritten answer PDF PNG fallback rendering, and tailored PDF exports (`export.ts`).
  - Fixed GATE CBT attempt tracking (`submitGateAttempt`), section score aggregation (`General Aptitude`, `Engineering Mathematics`, `Mechanical Engineering`), MSQ grading, `visibilitychange` listener cleanup, and strict RTU ↔ GATE isolation on Practice & Mistake Book views.
- **TypeScript & Hygiene:** Resolved all `tsc --noEmit --noUnusedLocals` diagnostics across Node and Web targets and hardened `window` SQLite shutdown checkpointing.

---

## [1.0.0] — 2026-11-17

### Added
- **Interactive PDF Reader:**
  - High-performance PDF viewing using PDF.js v5 with smooth zoom, fit-to-width, fit-to-page, and dual-page modes.
  - Realistic visual sticky notes with dog-ear corners, color customization, text editing, and minimization toggles.
  - Geometry-normalized text highlighting and margin annotations saved to local SQLite database without altering the original PDF files.
  - Clean PDF export: Generates new PDF with embedded annotations via `pdf-lib` without modifying source documents.
  - Screenshot clipping tool with automatic 5-message countdown and expiry to protect disk space.
- **Academic AI Brain & Contextual Tutor:**
  - Seamless local AI integration with Ollama (`127.0.0.1:11434`).
  - Supports multiple local models: `qwen3:4b`, `llama3.2-vision`, `phi4`, and `deepseek-r1`.
  - Document-aware study planning: Select PDFs from library to construct structured, multi-session study schedules.
  - Contextual sidebar tutor: Explain text selections, generate practice questions, and analyze mechanical diagrams directly from the PDF reader.
- **Curriculum Architecture:**
  - Official RTU Kota B.Tech Mechanical (Semester III) curriculum: 10 subjects (6 theory / 4 practical), 17 theory credits, 6.0 practical credits, 34 units, 248 topics.
  - Official GATE Mechanical Engineering syllabus mapping with inferred topic overlap analysis and confidence scoring.
  - Strict exclusion of Technical Communication (`3ME1-02` / `4ME1-02`) per user request.
- **Timed Exam & Question Bank:**
  - Timed mock test engine with official GATE marking schemes (+1 / +2 marks, negative marking for MCQs, NAT range checking).
  - Built-in mathematical expression evaluator supporting trigonometric functions, logs, roots, and percentages.
  - Interactive question palette, flag for review, and detailed post-exam performance breakdowns by subject and question type.
  - Spaced-repetition revision center and Mistake Book to track and review conceptual slips.
- **Study Planner & Analytics:**
  - Daily study dashboard with streak tracking, task timers (Stopwatch / Pomodoro), and desktop study reminders.
  - Comprehensive study history management with session editing, deletion, and real-time duration recalculation.
- **Packaging & Deployment:**
  - Production Windows NSIS Installer (`MECHSTUDY-OS-Setup-1.0.0.exe`) with desktop/start-menu shortcuts and safe uninstallation.
  - Standalone Portable Windows executable (`MECHSTUDY-OS-Portable-1.0.0.exe`).
  - One-line PowerShell installation script (`install.ps1`) for non-technical users.
  - Fully automated GitHub Actions CI/CD release workflow (`.github/workflows/build-windows.yml`).
