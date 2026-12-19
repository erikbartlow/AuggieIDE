# Auggie IDE

Auggie IDE is a local development workbench for the Auggie CLI. It brings agent-driven coding, workspace navigation, a text editor, Git source control, and command execution together in a Windows Forms desktop application and a browser-based interface. Both versions use the same Node.js backend and connect to Auggie through the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/).

## Prerequisites

| Component | Requirement |
| --- | --- |
| Node.js | Node.js 20 or later recommended for the current Auggie CLI. The IDE backend supports Node.js 14 or later. |
| Auggie CLI | Installed and authenticated for AI-assisted coding. |
| Git | For source control features and integration tests. |
| Windows desktop installer | Windows 10 (22H2) or Windows 11, x64. Setup includes .NET and the IDE's Node.js runtime, and installs WebView2 if needed. |
| Running a framework-dependent desktop build | .NET 10 Desktop Runtime, Node.js, and Microsoft Edge WebView2 Runtime. |
| Desktop development | .NET 10 SDK or a compatible Visual Studio installation. |

## Windows desktop application

### Install Auggie IDE

Download and run [AuggieIDE-Setup-1.0.0-x64.exe](installer/artifacts/AuggieIDE-Setup-1.0.0-x64.exe). The [SHA-256 checksum](installer/artifacts/AuggieIDE-Setup-1.0.0-x64.exe.sha256) is available alongside the installer.

The installer includes the self-contained .NET desktop application and a private Node.js runtime for the local backend. It installs the Microsoft Edge WebView2 Runtime when missing; that step requires an internet connection. Install and authenticate the Auggie CLI separately to use agent sessions.

Setup installs per user by default in `%LOCALAPPDATA%\Programs\CodedThought\AuggieIDE`, with a Start menu shortcut and an optional desktop shortcut. Launch **Auggie IDE** from the Start menu after installation.

To remove the desktop application, select **Auggie IDE** in Windows Installed Apps. Project files, saved sessions, and the WebView2 profile are stored separately from the installed application.

### Run from source

From PowerShell, run:

```powershell
.\Start-AuggieIDE.ps1
```

The launcher starts the built WinForms executable, or builds it if needed. The desktop version opens a dedicated native window with Windows menus, a folder picker, a Save As dialog for conversation exports, and exit confirmation for unsaved editor tabs or active work. The shared workbench runs in the embedded WebView2 control. A fresh desktop instance starts and manages its own local backend. If the browser IDE is already running on the same port, the desktop application uses the existing session data and leaves that server running when the window closes.

Open a specific project directly with:

```powershell
.\Start-AuggieIDE.ps1 -Workspace "D:\Projects\my-app"
```

### Build and distribute

Open `AuggieIDE.sln` in Visual Studio to develop the C# Windows Forms host, or build from the command line:

```powershell
dotnet build AuggieIDE.sln -c Release
.\desktop\bin\Release\net10.0-windows\AuggieIDE.WinForms.exe
```

Publish a framework-dependent Windows deployment with:

```powershell
dotnet publish desktop\AuggieIDE.WinForms.csproj -c Release --self-contained false
```

Published files are in `desktop/bin/Release/net10.0-windows/publish/`. Distribute the complete publish folder, including its `backend` and `runtimes` directories. Node.js and the WebView2 Runtime are installed separately. The desktop host uses the [Microsoft WebView2 WinForms SDK](https://learn.microsoft.com/en-us/microsoft-edge/webview2/get-started/winforms).

### Build the Windows installer

Install [Inno Setup 6.7 or newer](https://jrsoftware.org/inno-setup/downloads) and the .NET 10 SDK. From the repository root, run:

```powershell
.\installer\Build-Installer.ps1
```

For a compiler in a nonstandard directory, specify `-InnoCompiler "C:\path\to\ISCC.exe"` or set `INNO_SETUP_COMPILER`.

The build publishes a self-contained x64 desktop application, verifies its private Node.js runtime and Microsoft WebView2 bootstrapper, and outputs the setup executable and SHA-256 checksum in `installer/artifacts/`. Cached installer dependencies are kept in `.auggie-ide/installer-cache/`. The first build requires internet access for any missing runtime packages and installer dependencies.

## Browser version

The IDE server has no npm dependencies.

```sh
npm start
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317). You can also run `Start-AuggieIDE.ps1 -Web` to open the browser version in a dedicated Edge or Chrome window.

## Connect Auggie

Install and authenticate the CLI in the environment where you want to run the coding agent. For current Auggie releases:

```sh
npm install -g @augmentcode/auggie
auggie auth login
```

When the IDE opens a session, it automatically discovers the installed Auggie CLI on the system path or in common user npm installation locations and connects over ACP. If a native Windows CLI is unavailable, it also checks the default WSL distribution. The agent uses the existing CLI login and configuration on the machine.

To use a custom installation or turn off automatic connection, open **Settings**:

| Setting | Native installation | WSL installation |
| --- | --- | --- |
| Executable | `auggie` | `wsl.exe` |
| Arguments | `["--acp"]` | `["--", "auggie", "--acp"]` |

An absolute executable path is also supported. For the default WSL launcher the IDE maps Windows folders automatically. For a custom WSL distribution, supply the corresponding Linux directory in the optional agent working directory field when opening the workspace. For example, `D:\Projects\app` maps to `/mnt/d/Projects/app`.

Once connected, select **New session** or send a prompt. If automatic connection is disabled or the CLI was unavailable at startup, use **Connect Auggie** to connect manually. Auggie handles authentication, indexing, model access, and agent-side tool permissions using the CLI's own configuration. The workbench lets you inspect files, attach context, review code changes, and run commands during the conversation.

Documentation: [Auggie ACP mode](https://docs.augmentcode.com/cli/acp/agent), [installation](https://docs.augmentcode.com/cli/setup-auggie/install-auggie-cli), [authentication](https://docs.augmentcode.com/cli/setup-auggie/authentication).

## Features

- Multiple local workspaces with independent, persistent agent sessions. Start, rename, resume, export, and remove conversations.
- Streaming agent messages, reasoning, execution plans, tool activity, cancellation, permission requests, and agent-provided configuration controls.
- File explorer, file and content search, file context attachments, create/rename/delete, and tabbed UTF-8 text editor with syntax highlighting, indentation, line numbers, dirty state, and conflict detection.
- Git working-tree status, staged and unstaged diffs, staging, unstaging, and commits from the root of a repository.
- Integrated command console with live stdout/stderr, command history, stdin, and process termination.
- Dark and light appearances, a resizable workbench, and session search.

## Architecture

```mermaid
flowchart LR
    Desktop["Windows Forms / WebView2"] --> UI["Shared workbench"]
    Browser["Browser"] --> UI
    UI -->|"HTTP + server-sent events"| Backend["Local Node.js backend"]
    Backend -->|"JSON-RPC over stdio"| ACP["Auggie CLI / ACP"]
    Backend --> Files["Workspace files"]
    Backend --> Git["Git"]
    Backend --> Console["Command subprocesses"]
```

| Path | Purpose |
| --- | --- |
| [desktop/](desktop/) | .NET 10 Windows Forms host, native integration, and backend lifecycle. |
| [public/](public/) | Shared workbench, editor, and desktop message bridge. |
| [server.js](server.js) | Local HTTP API, session persistence, streaming updates, and command console. |
| [lib/](lib/) | ACP client, workspace operations, Git commands, and process management. |
| [test/](test/) | Integration tests and an ACP protocol fixture. |
| [installer/](installer/) | Windows Setup definition, assets, and reproducible installer build script. |
| [Start-AuggieIDE.ps1](Start-AuggieIDE.ps1) | Windows launcher for desktop and browser modes. |

## Shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl+N | New agent session |
| Ctrl+O (desktop) | Open a workspace |
| Ctrl+P | Find a file |
| Ctrl+S | Save active editor |
| Ctrl+F in editor | Find text in the active file |
| Enter in composer | Send prompt |
| Shift+Enter in composer | New line |

## Local data and configuration

The IDE listens on `127.0.0.1:4317` by default. Its session transcript and workspace metadata are stored in `.auggie-ide/state.json` beside the source application. A deployed desktop app stores its data in `%LOCALAPPDATA%\CodedThought\AuggieIDE\data` and its WebView2 profile in `%LOCALAPPDATA%\CodedThought\AuggieIDE\WebView2`.

| Environment variable | Purpose |
| --- | --- |
| `PORT` | Override the listening port. |
| `AUGGIE_IDE_DATA` | Override the local data directory. |
| `AUGGIE_IDE_WORKSPACE` | Specify the initial workspace directory. |
| `AUGGIE_IDE_NODE` | Specify a custom Node.js executable for the desktop host. |
| `AUGGIE_IDE_WEBVIEW_DATA` | Override the desktop WebView2 profile directory. |
| `AUGGIE_COMMAND` | Set the default Auggie executable for a new IDE configuration. |

The CLI inherits your environment. Keep credentials in the CLI's normal authentication configuration.

Open workspaces and commands run with the local account's access. The IDE's file APIs are scoped to the selected workspace. Auggie's agent tools follow CLI permissions. Session restoration uses ACP loading when available, with recent transcript context passed to a new agent session when the CLI does not support loading.

The built-in editor is for UTF-8 text files up to 2 MB. The command console uses subprocess pipes, so interactive full-screen terminal applications require an external terminal. Model, mode, reasoning, and slash-command controls appear when the connected ACP agent advertises them.

## Development checks

```sh
npm test
dotnet build AuggieIDE.sln -c Release
```

The integration suite uses an isolated temporary workspace and an ACP protocol fixture. It exercises the local API, file operations, Git, terminal output, protocol streaming and approval, cancellation, restored sessions, and authenticated desktop backend shutdown. A live Auggie account is required for real model-generated responses.

## License

Licensed under the [GNU General Public License v3.0](LICENSE.md).
