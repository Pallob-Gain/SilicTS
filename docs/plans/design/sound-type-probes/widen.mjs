// Count kind->number widening sites (numeric-kind expression in a plain number context). Scratch tool; never reads examples/*/config.ts.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const repo = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/[\\/]$/, ''); // repository root (originally an absolute path)
const require = createRequire(repo + '/package.json');
const ts = require('typescript');
const { SDK_MODULES } = await import(pathToFileURL(path.join(repo, 'sdk', 'catalog.mjs')).href);
const secret = name => /[\\/]examples[\\/][^\\/]+[\\/]config\.ts$/i.test(name);
const substitute = name => { const e = path.join(path.dirname(name), 'config.example.ts'); return fs.existsSync(e) ? fs.readFileSync(e, 'utf8') : 'export {};\n'; };
const walk = (dir, out = []) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) { if (!['node_modules', 'public', 'out'].includes(entry.name)) walk(full, out); } else if (/\.(tsx?|jsx)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) && !secret(full)) out.push(full); } return out; };
const roots = [...walk(path.join(repo, 'examples')), ...walk(path.join(repo, 'sdk'))];
const options = { strict: true, noEmit: true, allowJs: true, checkJs: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, moduleDetection: ts.ModuleDetectionKind.Force, jsx: ts.JsxEmit.Preserve, types: [], lib: ['lib.es2022.d.ts'], paths: Object.fromEntries(Object.entries(SDK_MODULES).map(([n, f]) => [n, [f]])) };
const host = ts.createCompilerHost(options);
const rf = host.readFile.bind(host), gsf = host.getSourceFile.bind(host), fe = host.fileExists.bind(host);
host.readFile = n => secret(n) ? substitute(n) : rf(n); host.fileExists = n => secret(n) ? true : fe(n);
host.getSourceFile = (n, v, o, f) => secret(n) ? ts.createSourceFile(n, substitute(n), v, true, ts.ScriptKind.TS) : gsf(n, v, o, f);
const dts = []; const walkD = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== "node_modules") walkD(f); } else if (/\.d\.ts$/.test(e.name)) dts.push(f); } }; walkD(path.join(repo, "sdk")); const program = ts.createProgram([...roots, ...dts], options, host), checker = program.getTypeChecker();
const trusted = s => s?.declarations?.some(d => /[/\\]sdk[/\\]primitives\.d\.ts$/i.test(d.getSourceFile().fileName));
const kindOf = type => {
	if (!type) return '';
	if (trusted(type.aliasSymbol)) return type.aliasSymbol.name;
	if (type.isIntersection?.() && type.types.some(t => t.flags & ts.TypeFlags.NumberLike)) for (const p of type.getProperties()) if (trusted(p)) return 'kind';
	if (type.isUnion?.()) { const ks = type.types.map(kindOf); if (ks.length && ks.every(k => k && k === ks[0])) return ks[0]; }
	return '';
};
const plainNumberIn = type => { if (!type) return false; if (kindOf(type)) return false; const parts = type.isUnion?.() ? type.types : [type]; return parts.some(p => (p.flags & ts.TypeFlags.Number) && !kindOf(p)); };
const sites = [];
const isRoot = f => roots.some(r => path.resolve(r) === path.resolve(f));
for (const sf of program.getSourceFiles()) {
	if (!isRoot(sf.fileName)) continue;
	const visit = node => {
		if (ts.isExpression(node) && !ts.isParenthesizedExpression(node.parent ?? node) ) {
			let type; try { type = checker.getTypeAtLocation(node); } catch {}
			const k = kindOf(type);
			if (k && (ts.isIdentifier(node) || ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isBinaryExpression(node) || ts.isConditionalExpression(node))) {
				const p = node.parent;
				const inner = p && (ts.isBinaryExpression(p) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.BarToken, ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken, ts.SyntaxKind.CaretToken].includes(p.operatorToken.kind) || ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p) || (ts.isPropertyAccessExpression(p) && p.expression === node) || (ts.isElementAccessExpression(p)) || (ts.isCallExpression(p) && p.expression === node) || ts.isTemplateSpan(p));
				if (!inner) {
					let ctx; try { ctx = checker.getContextualType(node); } catch {}
					if (ctx && plainNumberIn(ctx)) {
						const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
						const isCallArg = ts.isCallExpression(p) && p.arguments.includes(node);
						let callee = '';
						if (isCallArg) { const sig = checker.getResolvedSignature(p); const d = sig?.declaration; callee = d ? (d.getSourceFile().isDeclarationFile ? 'd.ts:' : 'src:') + path.basename(d.getSourceFile().fileName) : '?'; }
						sites.push(`${path.relative(repo, sf.fileName).replace(/\\/g, '/')}:${line + 1} ${k} -> ${checker.typeToString(ctx)} [${ts.SyntaxKind[p.kind]}${callee ? ' ' + callee : ''}]`);
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
}
console.log(sites.length);
for (const s of sites) console.log(s);
