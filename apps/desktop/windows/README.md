# Cold Open for Windows x64

This preview installs for the current user. The installer is unsigned. Windows may show an unknown publisher warning. Check the file against the SHA-256 in the private build log before testing it.

Open a script from File > Open or Explorer’s Open with menu. Use Ctrl+S to save and Ctrl+Shift+S for Save As. Each document has its own window. The installer registers the Cold Open document type and co-writing links. It leaves existing Final Draft and Fountain defaults alone.

## Build and test

In PowerShell at the repository root, use x64 Node matching the root package requirements. Building the speech helper uses the Windows .NET Framework compiler and System.Speech.

    npm ci
    npm run package:windows

The installer is in `apps/desktop/release/windows/`. This build command never publishes a release.

The Windows workflow runs manually or on pushes to branches under `windows/`. Use a disposable VM. Its installer test changes file associations and uninstalls the app. The workflow opens a Fountain file with the installed executable, checks the window title and clean shutdown, verifies the Electron fuses and exercises command-line PDF export and overwrite protection.

Playwright runs against a copy of the installation with only the inspector fuse changed. It supplies file picker answers and approves the expected font confirmation. It checks a co-writing invitation, cancellation, editing, saving, reopening, Final Draft, Fountain, sides, CSV, invalid input, PDF page counts and Windows speech. The speech check feeds synthesized speech back into dictation. A physical microphone, printer and paired iPhone still need separate checks. Inspect non-Latin PDFs on the target PC because fonts vary.

## Platform differences

- Table reads use installed Windows voices. Dictation needs a Windows speech recognizer for the language. Voice packs built for Apple silicon and the Mac transcription engines are unavailable.
- For local AI, install and start Ollama separately, then choose the model under Settings > AI. Ordinary writing and export work without AI.
- Use the local network for phone pairing. The Mac Tailscale setup is unavailable. Co-writing can also use a configured relay.
- Use the installed executable for command-line exports. In PowerShell, pipe its output to Out-Host to wait for it to finish.

    & 'C:\path\to\Cold Open.exe' export 'Draft.fdx' --pdf 'Draft.pdf' | Out-Host
