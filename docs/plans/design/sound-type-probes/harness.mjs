import { compileSource } from '../../../../compiler/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
export function run(probes, sub = 'pkg2') {
	const dir = path.resolve('out/sound-type-probes/' + sub);
	fs.mkdirSync(dir, { recursive: true });
	for (const [name, body] of Object.entries(probes)) {
		const fileName = path.join(dir, name, 'main.ts');
		try {
			const binary = compileSource(body + '\n', { fileName, target: 'desktop' });
			fs.writeFileSync(path.join(dir, name + '.uvm'), binary);
			console.log(`ACCEPT ${name}`);
		} catch (error) {
			const message = String(error.message).split('\n').map(line => line.replace(/^.*?main\.ts:/, 'main.ts:')).slice(0, 2).join(' | ');
			console.log(`REJECT ${name}: ${message}`);
		}
	}
}
