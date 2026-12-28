// SilicTS check of the compiler's own function names. Project license not selected.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// JavaScript accepts two functions of the same name in one function body. The last one then replaces the other without a message.
test('each function of the compiler and the tools has its own name', () => {
	const repeated = [];
	for (const folder of ['compiler', 'tools']) for (const name of readdirSync(new URL(`../${folder}/`, import.meta.url)).filter(name => name.endsWith('.mjs'))) {
		const file = ts.createSourceFile(name, readFileSync(new URL(`../${folder}/${name}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
		const report = (kind, items) => {
			const seen = new Set();
			for (const item of items) {
				const text = item.name.getText(), isStatic = item.modifiers?.some(part => part.kind === ts.SyntaxKind.StaticKeyword), key = (isStatic ? 'static ' : '') + text;
				if (seen.has(key)) repeated.push(`${folder}/${name}:${file.getLineAndCharacterOfPosition(item.getStart()).line + 1} ${kind} ${key}`);
				seen.add(key);
			}
		};
		const visit = node => {
			if (ts.isBlock(node) || ts.isSourceFile(node)) report('function', node.statements.filter(item => ts.isFunctionDeclaration(item) && item.name));
			else if (ts.isClassLike(node)) report('method', node.members.filter(ts.isMethodDeclaration));
			else if (ts.isObjectLiteralExpression(node)) report('key', node.properties.filter(item => item.name && !ts.isAccessor(item)));
			ts.forEachChild(node, visit);
		};
		visit(file);
	}
	assert.deepEqual(repeated, []);
});
