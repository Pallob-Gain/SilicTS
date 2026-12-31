# SilicTS for VS Code

Build a device UI in TSX, change boards and test your application on the desktop. This local preview works in a trusted, local VS Code window. It has no Marketplace release yet.

## First project

1. Open the Command Palette and run **SilicTS: Set Up SilicTS**. Choose a detected executable, locate `bin/silicts.exe` or select **Install Local Preview**. For a local install, select the unpacked Windows x64 folder containing `bin`, `engine` and `notices`. Only use a build you trust.
2. Run **SilicTS: New Project**. Pick a chip or Desktop simulator, then choose a compatible board. If a touchscreen is available, choose **Touch Counter** or **Hello**. Boards without default touch and display wiring start with **Hello**.
3. Choose the parent folder, enter a project name and open the new window. Run **SilicTS: Check Project** and **SilicTS: Run Simulator**. Save changes before checking. Stop the simulator from the task terminal or close its window.

## Change hardware

The status bar has chip, board and upload port selectors. Selecting a chip filters the boards. Only a confirmed board selection updates `silicts.json` and `silicts.lock.json`. The board definition identifies the chip. Keep explicit wiring and your application's hardware requirements in sync when switching.

**SilicTS: Select Upload Port** lists serial devices without opening them. Rescan after connecting a board. The selected port stays in local workspace storage. A custom VS Code task can use `${command:silicts.uploadPort}` as the value after `--port`. It asks again if the port disappeared. The preview does not build or upload firmware from the editor.

## Installation scope

Using an existing compiler runs it in place. A local install copies a verified file inventory into a versioned folder under `%LOCALAPPDATA%\Programs\SilicTS\previews`. The selected executable is saved in VS Code on this computer. Setup leaves the system PATH alone. A checksum detects damaged files. These development builds are unsigned.

This extension uses the CLI to discover boards, create projects and manage target settings. The generated project supplies SDK completion and hover information. The separate numeric diagnostics plugin is currently available in a development checkout only.
