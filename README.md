# Salesforce Telegram CRM Copilot 🤖💼

An intelligent, edge-native Telegram Bot that serves as a voice/text/image copilot for your Salesforce CRM. Built on **Cloudflare Workers** for instant edge responses, it integrates **Google Gemini** for AI intent parsing and business card OCR, and **Upstash Vector** for semantic duplicate detection.

---

## 🌟 Key Features

- **💬 Conversational Lead Creation**: Simply text the bot details (e.g. _"Met John Doe from Acme Corp today. Email is john@acme.com"_). The bot uses Google Gemini to extract structured fields and automatically prompts you for any missing details (like Last Name or Company).
- **📸 Business Card OCR**: Upload a photo of a business card. The bot runs Gemini's multimodal OCR to parse contact details and draft a Salesforce lead entry instantly.
- **🔍 Semantic Duplicate Detection**: Checks for duplicate leads using a combination of exact Salesforce SOQL lookups and semantic similarity checks via **Upstash Vector Database** (cosine similarity > 85%) to prevent redundant records.
- **⚡ Inline Action Toolbar**: Manage leads directly inside Telegram messages with interactive emoji button toolbars:
  - `ℹ️ Details`: Fetch live status and creation metadata from Salesforce.
  - `📝 Log Note`: Statefully prompt and write customer interaction notes directly into Salesforce Activity History.
  - `✉️ AI Draft`: Generate personalized follow-up emails using context from your past interactions.
  - `🗑️ Delete`: Request confirmation and safely remove leads from Salesforce and the vector search index.
- **📱 Native OS Shortcuts**: Uses custom Cloudflare Worker redirection endpoints (`/call` and `/email`) to launch your phone dialer or email application natively, bypassing Telegram's strict inline keyboard URL restrictions.
- **🔒 Access Control & Webhook Security**: Restricts access using an authorized Telegram username whitelist and validates incoming webhook requests using secret Telegram token signatures.

---

## 🛠️ Getting Started & Technical Details

For comprehensive details on how to set up, configure, and understand this project, please refer to the following documentation files:

- 📄 **[Setup & Deployment Guide](docs/crm_bot_setup.md)**: A step-by-step walkthrough covering API key registration (Google Gemini, Upstash, Telegram), setting up a Salesforce Connected App (OAuth 2.0 Client Credentials Flow), local testing, and deploying to Cloudflare Workers.
- 📄 **[Technical Architecture Guide](docs/crm_bot_architecture.md)**: A deep dive into the system design, detailed process flows, state-machine layouts, database integrations, and security controls.

---

## ⚡ Tech Stack

- **Runtime**: Cloudflare Workers & Cloudflare KV
- **Language**: TypeScript / Node.js Compatibility
- **LLM / Vision**: Google Gemini API (`gemini-3.1-flash-lite`)
- **Vector Search**: Upstash Vector Database
- **CRM Platform**: Salesforce REST API
- **Interface**: Telegram Bot API
