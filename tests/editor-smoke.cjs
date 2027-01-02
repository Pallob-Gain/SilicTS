// SilicTS extension host smoke test. MIT.
const assert = require('node:assert/strict');
const vscode = require('vscode');

async function run() {
	const extension = vscode.extensions.getExtension('silicts.silicts-typescript');
	assert.ok(extension, 'Missing SilicTS extension');
	await extension.activate();
	const config = vscode.workspace.getConfiguration('silicts');
	for (const key of ['sourcePath', 'simulatorPath']) assert.equal(config.inspect(key)?.defaultValue, '', 'Missing setting ' + key);
	const installed = await vscode.commands.getCommands(true);
	for (const key of ['setup', 'newProject', 'selectChip', 'selectBoard', 'selectPort', 'uploadPort', 'check', 'sim',
		'installCore', 'build', 'buildFlags', 'cancelBuild', 'upload', 'cancelUpload', 'monitor',
		'install', 'update', 'repair', 'switchVersion', 'registry', 'managePackages', 'verifyPackages', 'restorePackages', 'sdkDocs', 'projectHelp', 'openTerminal']) {
		assert.ok(installed.includes('silicts.' + key), 'Missing command ' + key);
	}
	console.log('Activated SilicTS in VS Code with all project and installation commands. ' + extension.extensionPath);
}

module.exports = { run };
