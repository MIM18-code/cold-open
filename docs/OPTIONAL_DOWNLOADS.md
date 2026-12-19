# Optional downloads

Writing, saving and ordinary exports work with no extra downloads. Speech recognition weights, neural table-read voices and local writing models are optional one-time downloads.

- **Voice packs** (Settings > Local Features): Phonon, Kokoro, Ming and Qwen3-TTS weights from Hugging Face. Each
  pack is pinned to exact repository revisions and file hashes in `apps/desktop/src/main/models/voice-packs.json`.
  After download, Cold Open writes the pack's license, provenance, sources and any required attribution (for
  example CC BY 4.0) into a notice file beside the weights.
- **Dictation**: offline dictation uses NVIDIA's Parakeet TDT 0.6B v3 in FluidInference's Core ML format (including
  the int8-v2 encoder). Cold Open downloads the ~603 MB weights once on first dictation setup into Cold Open's
  application data, verifies every pinned SHA-256 hash in `apps/desktop/scripts/parakeet-files.json`, and writes
  the CC BY 4.0 attribution notice beside the weights. Dictation runs offline after that single download and
  persists across Cold Open updates. Apple's on-device speech recognition is part of macOS 26+.
- **Local AI**: Tools > Set up AI can start an existing Ollama installation or download a checksum-verified Mac runtime into Cold Open’s application data. After the writer chooses local setup, Cold Open starts the server on loopback and downloads a writing model if needed. Ollama and the models pulled into
  it are separate software under their own licenses.
- **Cloud AI**: ChatGPT (through OpenAI's Sign in with ChatGPT for open-source apps) and the writer's own Anthropic,
  OpenAI or Google API keys are services under their providers' terms. Cold Open sends script text to them only when
  the writer has set one up, and asks once before casting or sentence completion first use one.
