# WebMCP - Model Context Tool Inspector

A Chrome Extension that allows developers to inspect, monitor, and execute WebMCP tools manually or with Gemini.

## Prerequisites

**Important:**  You must enable the "WebMCP for testing" flag in `chrome://flags` to turn it on in Chrome 150.0.7861.0 or higher.

## Installation

You can install this extension either directly from the Chrome Web Store or manually from the source code.

### Option 1: Chrome Web Store (recommended)

Install the extension directly via the [Chrome Web Store](https://chromewebstore.google.com/detail/model-context-tool-inspec/gbpdfapgefenggkahomfgkhfehlcenpd).

### Option 2: Install from source

1.  **Download the Source:**
    Clone this repository or download the source files into a directory.

2.  **Install dependencies:**
    In the directory, run `npm install`.

3.  **Open Chrome Extensions:**
    Navigate to `chrome://extensions/` in your browser address bar.

4.  **Enable Developer Mode:**
    Toggle the **Developer mode** switch in the top right corner of the Extensions page.

5.  **Load Unpacked:**
    Click the **Load unpacked** button that appears in the top left. Select the directory containing `manifest.json` (the folder where you saved the files).

## Usage

1.  **Navigate to a Page:**
    Open a web page that exposes Model Context tools.

2.  **Open the Inspector:**
    Click the extension's action icon (the puzzle piece or pinned icon) in the Chrome toolbar. This will open the **Side Panel**.

3.  **Inspect Tools:**
    * The extension will inject a content script to query the page.
    * A table will appear listing all available tools found on the page.

4.  **Execute a Tool:**
    * **Tool:** Select the desired tool from the dropdown menu.
    * **Input Arguments:** Enter the arguments for the tool in the text area.
        * *Note:* The input must be valid JSON (e.g., `{"text": "hello world"}`).
    * Click **Execute Tool**.

## Phone Remote (Shared WiFi, No Local Server)

Control any active tab (including fullscreen `<video>` playback) from your phone over WiFi with **zero extra services running on your computer**:

1. Open the extension side panel once, expand **Phone Remote (WiFi)**, and enable **Enable Phone Remote (runs from startup)**.
2. Host the static `remote/` folder over HTTPS (for example via GitHub Pages at `https://<user>.github.io/<repo>/remote/`) and set **Phone Web App URL** if different.
3. Scan the QR code with your phone and bookmark / Add to Home Screen.
4. You can now **close the side panel** and watch fullscreen video — Chrome keeps the WebRTC connection alive in the background and executes dictated or quick-tap commands directly through WebMCP.

## Custom Imperative Tools & Video Controls

* **Built-in Video Controls:** Pages with `<video>` automatically receive `video_get_state`, `video_play_pause`, `video_seek`, `video_audio`, `video_speed`, and `video_exit_fullscreen` via `document.modelContext.registerTool()`.
* **Custom Imperative Tools:** Open **Custom Imperative Tools** in the side panel to add, toggle, edit, and test CSP-safe DOM/mock tools (`click_element`, `read_text`, `fill_input`, `extract_list`, `mock_response`) with `inputSchema` / `outputSchema` validation.

## Testing

```bash
npm install
cd test && npm install && npm test
```

## Disclaimer

This is not an officially supported Google product. This project is not
eligible for the [Google Open Source Software Vulnerability Rewards
Program](https://bughunters.google.com/open-source-security).
