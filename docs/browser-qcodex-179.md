# Edit a DOCX together in WordCraft

**21 December 2026 · Browser QCodex 0.179.0 · [ksu.codes](https://ksu.codes/)**

Viewer `91fb2f8d9600` on [ksu.codes](https://ksu.codes/) uses the [WordCraft selection
fix](https://github.com/CC-David-CC/wordcraft/tree/f55f762561cdc9efe24d5d7d2dcd27eff6d5cbf7).
The [WebOS source](https://github.com/CC-David-CC/WebOS/commit/c3b35415d26e7ba35bc918e69b18cafed5cfe88b)
pins that engine. Browser QCodex and native Linux QCodex both listed 20 WordCraft tools.
The browser uses its own adapter to call the editor. The desktop uses the CLI.

To check a selection, call `mcp__wordcraft__select_text`, then `mcp__wordcraft__execute`
with `{"command":"format.state","params":{}}`. The result follows the agent’s selection.
Repeat for a body paragraph to check that the heading style hasn’t carried over.

In a signed test, Qwen4 on R730 created and saved a DOCX. After opening the copy,
the agent saw `Heading1` with bold enabled on the title and `Normal` with bold disabled
on the last paragraph. Two fresh browser sessions reopened byte-identical copies at no
additional model cost. Both python-docx and LibreOffice confirmed the saved text and
emphasis. The goal took 1,029.67 seconds and 21 requests including the chat title,
totaling 57,341 CC.

The file passed. The request to use only WordCraft tools did not. Along with 17 WordCraft
calls, QCodex used `mcp__files__open_document` and ran two read-only terminal checks.
A prompt alone does not restrict which tools the model can call.

## Linux desktop with QCodex

Use matching `wordcraft` and `wordcraft-cli` binaries side by side. The tested profile
registered `wordcraft-cli` as the `wordcraft` MCP server and passed `mcp --when-closed launch`.
Its `--automation-read-root` and `--automation-write-root` arguments matched the app’s
agent folder. Check `mcp__wordcraft__agent_folders` before writing. See the
[native MCP guide](mcp.md).

On 21 December 2026 we tested native QCodex 0.179.0 with Qwen4 on R730 in an isolated
Linux profile. The model used only WordCraft tools. The app window stayed open after the turn.
The window appeared after 94.96 seconds and the task took 316.19 seconds, including
generation and the final reply. These are measurements of one test. See the [tested source](https://github.com/CC-David-CC/wordcraft/tree/f55f762561cdc9efe24d5d7d2dcd27eff6d5cbf7)
and the [five-editor comparison](https://github.com/CC-David-CC/WebOS/blob/ea67331656c7a2cb06c04cb483dbb44394aac1d7/docs/QCODEX-EDITOR-RELEASES.md#linux-desktop-checks-with-qcodex).

The Linux model selected the heading and saved the DOCX with a full path after a relative
path was refused. Eleven calls completed. The file used Heading 1 and two Normal paragraphs.
Both python-docx and LibreOffice confirmed a bold title and plain body text.

A separate scripted test continued after 34 seconds idle. The connection refreshes before
a command. An uncertain edit is never replayed automatically. The controlled window
skips the startup update prompt. Manual checks remain available.

### Earlier browser check

Viewer `44d8252d` offered 20 functions under `mcp__wordcraft`. The five-editor profile
offered 236 app functions across eight namespaces. Its terminal tools are counted separately.
The signed checks used Qwen4 on R730 and disposable files. Costs describe individual runs.

A signed goal created a DOCX with a bold title and separate paragraphs.
A fresh browser signed in again and reopened the saved document. This run used 15 model
requests including the title and settled at 15,707 CC. The earlier joint edit below
checked independent cursor movement and undo.

## Try a small change

1. Sign in and open a disposable DOCX from **Files → Documents**. Use a copy with a bold heading
   and a line saying “3 orders remain”. Only link material you want to share with the model and
   saved chat.
2. Open **qcodex → Open terminal**. Bash starts first. When QCodex is ready, run `qcodex`. Use
   `/model` to check the model. Requests use credits.
3. Open **Apps** in QCodex. Check the WordCraft filename and choose **Edit together**. Use **View**
   to show the linked window. Send this request.

   > Read this document first. Change only “3 orders remain” to “4 orders remain”. I’m adding a
   > note at the end. Preserve my note, the bold heading and all other text. Save this copy once
   > and read it back.

4. Type a short note in a new last paragraph while the request runs. After the save, close and
   reopen the copy from Files. Look for the bold heading, the new count and exactly one note. Check
   the original separately.

The small flag marks the agent’s cursor. **Undo · Separate** in the status bar gives each
participant their own history. In narrow windows the menu reads **Undo**. **Shared** steps through
both participants’ edits in order. The **×** on the QCodex link disconnects the editor and leaves
the document open. After **Save As**, reconnect to the new file.

## If a document changes

- Human input invalidates an old selection. Ask QCodex to read the same document again and reselect
  the text before editing. Listing open documents alone cannot refresh a selection.
- For a new file, use a fresh DOCX name. A tool path such as `/workspace/Documents/Dispatch.docx`
  appears under **Documents** in Files. If the name is taken, keep the draft open and choose a new
  one. Check Files before repeating an uncertain save.
- On a slow connection, keep the original window open while WordCraft starts. A workspace change
  keeps the link. Closing the document ends it.

## Which tools ran

The signed profile offered **20** functions under
[`mcp__wordcraft`](https://github.com/CC-David-CC/webos-qcodex/blob/de18716d6ec49d66dcc00c91184d7ac40e89d58c1914970efd3f06015f979597/server/wordcraft_catalog.py),
part of **28** app functions on viewer `e0108600`. The wider 274-function catalog was a separate source review.

The live edit used `list_documents`, `get_text`, `select_text`, `type_text`, `inspect_document`,
`save_document` and `get_text` again. The full save name is `mcp__wordcraft__save_document`. A
fresh read via `get_text` or `inspect_document` resets the agent’s cursor after a human revision
and retires queued edits from that response.

## Browser build

The [WordCraft host](../webos/index.mjs) runs the Rust editor in the browser. The native
[CLI and MCP server](mcp.md) have separate file access rules. The signed ARM64 browser client uses
Desktop’s linked window, the WebOS editor bridge and Files. Its open tool accepts unencrypted DOCX
files and its save tool uses DOCX paths. New names are create-only.

Use the [WebOS build](../webos/README.md#complete-browser-assets) with Rust/WASM, Trunk 0.21.14,
pinned fonts, translations and locked dependencies. Supply the site and generated `mcp-tools.json`
to the
[WebOS viewer](https://github.com/CC-David-CC/WebOS/blob/12f69a08059add02c2d55c896c86af15d8858b2f/scripts/build_viewer.mjs)
through `--wordcraft-site`. Pair the browser adapter and signed catalog. See the
[joint editing tests](../webos/tests/writer.test.mjs). Public
[WordCraft `efa812b4`](https://github.com/CC-David-CC/wordcraft/tree/efa812b4a147e8721e9644b113676155c73dcfc9)
matches the six reviewed WordCraft inputs for this release.

## Evidence and limits

### Live joint edit

A signed R730 trial on `e0108600` with Intel UHD 620 graphics passed the case that had failed after
a human edit. A workspace round trip kept the link. Ctrl+Z removed the human note alone and Ctrl+Y
restored it. One save, a fresh download, independent DOCX XML inspection and a fresh WordCraft
reopen confirmed four paragraphs, a directly formatted bold heading and both contributions. The
original bytes were unchanged. Nine requests including the title cost 4,893 CC.

### Live name check

A second R730 trial found an occupied name in Files before writing. WordCraft kept the draft open
until the user chose another name. Downloaded XML and a fresh SwiftShader reopen matched, and both
originals stayed unchanged. The 15 requests including the title cost 14,496 CC. Direct storage
refusal and recovery were tested separately with a scripted provider.

### Rendering and coverage

SwiftShader passed signed minimize, tab, workspace, keyboard, disconnect and reconnect checks
without inference. Earlier
[isolated graphics checks](../webos/README.md#browser-graphics-checks-on-20-december-2026)
exercised all 20 tools on Intel UHD 620, NVIDIA GTX 1060 and software SwiftShader at 1360 px and
390 px touch emulation.

An independent signed test used RTX 3070 browser graphics and R730 inference. A note typed
during the first response survived a workspace switch and the agent’s edit from 3 to 4.
Ctrl+Z removed the note alone and Ctrl+Y restored it. The four paragraphs and directly bolded
heading matched both the downloaded XML and a fresh SwiftShader reopen. Ten requests,
including a title, cost 9,717 CC.

In a separate read-only turn, Esc stopped a response before an editor command ran. The saved
file reopened byte for byte unchanged. The interrupted request and title still cost 1,956 CC.

Physical phones, sustained four-hour joint editing, interruption during a write and broader
document coverage need further testing.
