# MECHSTUDY OS — 24/7 Cloud Email Assistant Setup (Laptop Off)

This optional Google Apps Script lets a dedicated Gmail account send your daily study schedule, read your email replies, update your tasks with Gemini AI, and email back a confirmation — **even when your laptop is completely turned off**. When you next open `MECHSTUDY OS`, your local SQLite planner syncs those changes automatically.

## Setup Steps (5 Minutes, Free)

1. **Create a dedicated Gmail account** for your study assistant (e.g., `yourname.mechstudy@gmail.com`) so it never touches your primary personal inbox.
2. Open **[script.google.com](https://script.google.com)** while signed in to that dedicated Gmail → click **New Project** → replace `Code.gs` with the contents of [`Code.gs`](./Code.gs) (or click **Copy Apps Script Code** inside MECHSTUDY OS).
3. Go to **Project Settings (gear icon) → Script Properties** and add 3 properties:
   - `GEMINI_API_KEY`: Your Google AI Studio Gemini API key
   - `STUDENT_EMAIL`: Your personal email address (only emails from this address are accepted)
   - `SYNC_TOKEN`: Copy the generated secret token from MECHSTUDY OS (`Email Today's Plan → 24/7 Cloud Auto-Reply`)
4. Click **Run → `setupTriggers`** once in the Apps Script editor and approve permissions (creates the 7:30 AM IST daily mail trigger and 5-minute reply poller).
5. Click **Deploy → New deployment → Web app**:
   - **Execute as:** `Me`
   - **Who has access:** `Anyone` *(all requests still require your secret `SYNC_TOKEN` inside the HTTPS JSON body)*
   - Copy the **`/exec` Web App URL** and paste it into MECHSTUDY OS **24/7 Cloud Auto-Reply → Test & Sync Now**.

> **Security Note:** Never commit `GEMINI_API_KEY` or `SYNC_TOKEN` to Git. Keep them only in Apps Script Properties and MECHSTUDY OS local encrypted settings.
