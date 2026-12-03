# Grounding Lab — Local Deployment Guide

## Prerequisites
- **Node.js 20+** (Node 22 recommended)
- A **Gemini API key** (`GEMINI_API_KEY`)

## Quick Start (Localhost)

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Create `.env` from the template**
   - **Windows (PowerShell):**
     ```powershell
     Copy-Item .env.example .env
     ```
   - **macOS / Linux:**
     ```bash
     cp .env.example .env
     ```

3. **Edit `.env`**
   - Set `GEMINI_API_KEY="your-gemini-api-key"`
   - *(Optional — Direct local AusLaw `:9025`)* Set:
     ```env
     ALLOW_LOCAL_CUSTOM_API="true"
     CUSTOM_LEGAL_API_BASE_URL="http://127.0.0.1:9025"
     CUSTOM_LEGAL_API_KEY=""
     ```
     *(If your local AusLaw server requires a key, paste the raw key in `CUSTOM_LEGAL_API_KEY`; leave it `""` if unauthenticated locally.)*

4. **Start the server**
   ```bash
   npm run dev
   ```
   Open **http://localhost:3000** in your browser.

## Verify Local Endpoints
- Health check: `http://localhost:3000/api/health`
- Custom API status: `http://localhost:3000/api/custom-api/status`
- OpenAPI spec (YAML): `http://localhost:3000/api/openapi.yaml`
- OpenAPI spec (JSON): `http://localhost:3000/api/openapi.json`

## Production Build Locally (Optional)
```bash
npm run build
# PowerShell:
$env:NODE_ENV="production"; npm start
# macOS / Linux:
NODE_ENV=production npm start
```

> **Note:** Cloud SQL and Firebase Sign-In are completely optional locally. Without them, all search, custom API, benchmarking, and OpenAPI endpoints work out of the box, and the UI persists runs and playbooks in browser `localStorage`.
