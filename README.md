# MECHSTUDY OS 🎓⚙️

> **The Offline-First Academic Workspace & AI Study Brain for GATE Mechanical & IIT JEE Advanced**

[![Version](https://img.shields.io/badge/version-2.1.0-blue.svg)](https://github.com/jangirbasant2/MECHSTUDY-OS/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20Linux%20x64-0078D6.svg)]()
[![Electron](https://img.shields.io/badge/Electron-45.0.0-47848F.svg)]()
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)]()
[![SQLite](https://img.shields.io/badge/SQLite-FTS5-003B57.svg)]()
[![Offline First](https://img.shields.io/badge/offline-100%25-brightgreen.svg)]()

**MECHSTUDY OS** is a unified, high-performance desktop environment built for engineering students and aspirants preparing for **GATE Mechanical Engineering** and **IIT JEE Advanced (Physics, Chemistry, Mathematics)**, alongside **RTU Kota (B.Tech Mechanical)**.

It pairs an interactive PDF reader with real visual sticky notes, an offline SQLite database with **FTS5 full-text search**, scanned handwritten PDF OCR via Google AI Studio, spaced-repetition revision, authentic exam simulators (GATE 65 Qs / 180 min and IIT multi-type marking), and an AI study tutor powered by Google Gemini (`@google/genai`).

---

## ⚡ Key Highlights

- **🔄 Strict RTU ⟷ GATE Isolation & Curriculum Switch:** Dedicated RTU (Semesters 1–8 B.Tech Mechanical) and GATE ME tracks with isolated mastery, formulas, exams, and analytics. Technical Communication (`3ME1-02`/`4ME1-02`) is strictly excluded everywhere.
- **🧑‍🏫 BKP + GP Sir Hybrid Pencil Whiteboard & Spark `Leda` Live Voice:** Dedicated **OpenRouter** (`openrouter.ai`) teaching engine synced beat-by-beat with Gemini Live **Leda** voice on a Dark-Mode-first chalkboard (`#0B1120`), featuring live board mutations (`erase_region`, `circle_and_link`, `comparison_grid_2x2`, `pause_for_student`), BKP Hinglish intuition -> exam-ready English definitions, GP Sir question-first Math pre-checks, strict SI conversion discipline, and re-verified solved PYQs (`Verified Answer ✓`).
- **🎬 Multi-Account Fast Video Factory (Gemini + NotebookLM Chrome CDP):** Parallel Chrome pool (`127.0.0.1`), **Exam-Sprint** (~12–15 Explainer videos/subject) vs **Deep** pacing, dual Topic + Custom Visual Style prompts, hover download sweep into `Downloads\video`, Active Queue vs. History tabs, and exact reset-time auto-resume.
- **📚 3-Level Learning-Ordered Lectures UI:** Navigate `Subjects → Units → Topic Videos` strictly ordered by `lesson_order`, with breadcrumb trail, unit completion bars, syllabus coverage badges (`Sufficient` vs. `Additional Theory Needed`), and built-in Focus/DND player (`mechstudy://video/:id`).
- **🎯 Solvely-Style Solver, Exam Predictor & Last-Night Cheat Sheet:** 5-Block Verified Numerical Solver, PYQ-weighted Tiered Exam Predictor, Practice Similar Variation, Diagram-Aware Flashcards, and Last-Night Cheat Sheet PDF export.
- **🔒 Zero-Modification Offline PDF Core & FTS5 Search:** All notes, highlights, sticky notes, bookmarks, and exams live locally in SQLite (`node:sqlite` + FTS5). Original PDF files are read strictly in place and never altered.
- **🌓 High-Contrast Dark UI & Native Dropdowns:** Dark `color-scheme` and explicit `#0f172a`/`#f1f5f9` contrast (`>= 7:1`) on all native `<select>` / `<option>` menus across every page.

---

## 📸 Overview & Interface

| Section | Capabilities |
| :--- | :--- |
| **Global Exam Switch** | Top-center toggle dynamically switches between **GATE Mechanical** and **IIT JEE Advanced** presets. |
| **AI Studio Menu** | Top header dropdown (300px) with secure API key storage, live connection indicator, model selector, and auto-OCR toggle. |
| **PDF Reader** | PDF.js v5 engine, visual sticky notes, text highlights, margin notes, and in-document FTS5 search. |
| **AI Study Tutor** | Contextual sidebar tutor, diagram screenshot analysis, formula derivations, and step-by-step problem solver. |
| **Syllabus Explorer** | Interactive RTU, GATE ME, and IIT JEE Advanced syllabus trees with topic status and progress tracking. |
| **Formula Vault** | Comprehensive formula handbook for GATE Mechanical and IIT JEE Physics, Chemistry, and Mathematics. |
| **Exam Simulator** | Authentic GATE & IIT exam interface with question palette, answer submission, timer, and detailed scoring analytics. |
| **Analytics & History** | Weekly study hours, subject breakdown, mistake category charts, and session management. |

### Feature Screenshots

| Feature | Preview |
| :--- | :---: |
| **Home Dashboard** — Quick start onboarding, daily study status, focus timer, and due revisions | ![Home Dashboard](docs/screenshots/01-home-dashboard.png) |
| **Study Library** — Zero-modification local PDF manager with subject assignment and FTS5 indexing | ![Study Library](docs/screenshots/02-study-library.png) |
| **Interactive PDF Reader** — PDF.js v5 viewer with zoom presets, theme modes, highlights, sticky notes, and bookmarks | ![Interactive PDF Reader](docs/screenshots/03-pdf-reader.png) |
| **RTU Syllabus Explorer** — Verified 8-semester RTU B.Tech Mechanical syllabus with topic progress tracking | ![RTU Syllabus Explorer](docs/screenshots/04-rtu-syllabus.png) |
| **Engineering Formula Vault** — KaTeX-rendered derivation & formula cheat sheets with PDF/booklet export | ![Formula Sheet](docs/screenshots/05-formula-sheet.png) |
| **GATE Syllabus Explorer** — Verified GATE Mechanical syllabus sections, units, and progress tracking | ![GATE Syllabus Explorer](docs/screenshots/06-gate-syllabus.png) |
| **Question Bank & Practice** — Filterable GATE & RTU PYQ bank with MCQ, MSQ, and Numerical practice | ![Question Bank](docs/screenshots/07-question-bank.png) |
| **RTU University Exam Mode** — End-Sem (100 Marks) & Mid-Term (MT-1/MT-2) paper generator by semester, subject, and units | ![RTU Exam Mode](docs/screenshots/08-mock-tests-rtu.png) |
| **GATE CBT Simulator** — TCS iON-style full-length strict mock and flexible practice modes with virtual calculator | ![GATE CBT Simulator](docs/screenshots/09-mock-tests-gate.png) |
| **Active Recall & Flashcards** — Subject flashcard decks (Concept Sheet & Question Sheet) with spaced repetition | ![Flashcards](docs/screenshots/10-flashcards.png) |
| **Study Planner & Timer** — Daily task planner paired with persistent Focus block stopwatch | ![Study Planner](docs/screenshots/11-study-planner.png) |
| **Study Analytics** — Tracked session history, time breakdown, subject distribution, and syllabus completion | ![Study Analytics](docs/screenshots/12-analytics.png) |
| **Profile & Trophy Cabinet** — Dual RTU/GATE XP tracks, levels, study streak, and achievement badges | ![Profile & Trophies](docs/screenshots/13-profile-trophies.png) |
| **Settings & Preferences** — Local appearance, sidebar layout, study folder, and export controls | ![Settings](docs/screenshots/14-settings.png) |

---

## 🚀 Installation

MECHSTUDY OS requires **no pre-installed programming languages or runtime tools** (no Node.js, Python, Git, or VS Code required).

### Option 1: One-Line PowerShell Installation (Recommended)

Open **PowerShell** (press `Win + X`, then choose **Terminal** or **PowerShell**) and paste:

```powershell
irm https://raw.githubusercontent.com/jangirbasant2/MECHSTUDY-OS/main/install.ps1 | iex
```

*This downloads the verified installer from the latest GitHub release, confirms file integrity, and launches setup with zero configuration.*

---

### Option 2: Direct Windows Installer

1. Go to the [**Latest GitHub Releases**](https://github.com/jangirbasant2/MECHSTUDY-OS/releases).
2. Download **`MECHSTUDY-OS-Setup-2.1.0.exe`**.
3. Double-click the downloaded executable and follow the setup wizard.
4. Launch **MECHSTUDY OS** from your Desktop or Start Menu.

*(A standalone portable executable, `MECHSTUDY-OS-Portable-2.1.0.exe`, and Linux `.AppImage` / `.deb` packages are also attached to each GitHub Release.)*

---

## 💻 System Requirements

| Specification | Minimum | Recommended |
| :--- | :--- | :--- |
| **Operating System** | Windows 10 (64-bit, build 19041+) | Windows 11 (64-bit, 22H2+) |
| **Processor** | Dual-core Intel / AMD 64-bit | Quad-core Intel Core i5 / AMD Ryzen 5 or higher |
| **RAM** | 4 GB | 8 GB |
| **Disk Space** | 300 MB for application | 500 MB+ (plus space for your own PDF documents) |
| **Architecture** | x64 (64-bit) | x64 (64-bit) |

---

## 🤖 Optional: Setting up the Google AI Studio Brain

MECHSTUDY OS works 100% offline for reading, formulas, syllabus tracking, and exam practice. To enable the AI Study Tutor and Scanned PDF OCR:

1. **Get an API Key:** Create a free API key at [Google AI Studio](https://aistudio.google.com/).
2. **Open the AI Menu:** Click the **Google AI Studio** button in the top-right header of MECHSTUDY OS.
3. **Paste & Connect:** Paste your API key and click **Save & Connect**.
4. **Choose Model:** Select from `gemini-2.5-flash`, `gemini-2.5-flash-lite`, or `gemini-3.8-flash`.
5. **Auto-OCR:** Enable the *Auto-OCR on PDF Import* switch if you want scanned handwritten notes indexed automatically.

---

## 🛠️ Technology Stack

| Layer | Component | Description |
| :--- | :--- | :--- |
| **Desktop Shell** | Electron 45 (Node 24.22) | High-performance, memory-optimized desktop runtime with isolated IPC. |
| **Frontend Framework** | React 19 + TypeScript | Strict typing, reactive state, and atomic component architecture. |
| **Build & Tooling** | Vite 7 (`electron-vite` 4) | Instant Hot Module Replacement and production chunk splitting. |
| **Styling** | Tailwind CSS v4 | Dark/light theme engine, custom CSS variables, and layout recovery rails. |
| **Local Database** | `node:sqlite` (SQLite 3.53) | Built-in SQLite with **FTS5 full-text indexing**, WAL mode, and zero native recompilation. |
| **PDF Engine** | `pdfjs-dist` 5.4 & `pdf-lib` 1.17 | Text layer extraction, canvas rendering, and zero-loss annotated PDF export. |
| **AI Integration** | `@google/genai` (Gemini SDK) | Multimodal streaming, diagram visual inspection, and OCR extraction. |
| **Math Typography** | KaTeX 0.16 + `remark-math` | Hardware-accelerated rendering of engineering formulas and LaTeX equations. |
| **State Management** | Zustand 5 | Lightweight, persistent state with session layout restoration. |

---

## 🛡️ Data Safety & Storage Policy

- **Application Directory:** Installed to `%LOCALAPPDATA%\Programs\MECHSTUDY OS\`
- **User Database & Notes:** Stored safely in `%APPDATA%\MECHSTUDY OS\data\mechstudy.db`
- **Upgrade Protection:** Installing application updates or running installers **never deletes or overwrites** your personal study database, notes, or bookmarks.
- **Clean Library Separation:** When shared with others, the software contains the engineering curriculum and question engine, while personal study libraries and PDFs remain strictly private on the user's computer.

---

## ❓ Frequently Asked Questions (FAQ)

<details>
<summary><b>Does MECHSTUDY OS modify my existing PDF files?</b></summary>
<br>
<b>Never.</b> The application treats all user PDFs as strictly read-only. Highlights, bookmarks, sticky notes, and reading progress are stored in your local SQLite database. If you wish to save notes into a PDF, the Export feature generates a brand-new copy with embedded annotations.
</details>

<details>
<summary><b>Do I need an internet connection to use the app?</b></summary>
<br>
<b>No for core features.</b> Everything—including the PDF reader, PYQ question bank, syllabus trees, exam simulations, notes, and formula vaults—runs completely offline on your computer. An internet connection is only needed when communicating with Google AI Studio (Gemini) for AI tutor questions or scanned handwritten PDF OCR.
</details>

<details>
<summary><b>Can I import my own PDFs and GATE notes?</b></summary>
<br>
<b>Yes.</b> Navigate to <b>My Library</b> or <b>Import & Indexing</b> to select folders or individual PDF files from your machine. The app indexes text layers and organizes them by subject automatically.
</details>

<details>
<summary><b>Is Technical Communication included in the RTU syllabus?</b></summary>
<br>
<b>No.</b> Per curriculum rules, Technical Communication (3ME1-02/4ME1-02) is strictly excluded across all syllabus trees, study planners, practice modules, and exams.
</details>

---

## 🗑️ Uninstallation

- **Standard Method:** Open **Windows Settings** > **Apps** > **Installed apps** > Find **MECHSTUDY OS** > Click **Uninstall**.
- **PowerShell Script:** Run `.\uninstall.ps1` to cleanly remove the program files while keeping your study database safe.

---

## 📄 License & Credits

MECHSTUDY OS is open-source software licensed under the **[MIT License](LICENSE)**.  
Designed and engineered for Mechanical Engineering students by **Basant Jangir**.
