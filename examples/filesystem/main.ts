// SilicTS persistent storage example. Project license not selected.
import * as fs from '@silicts/fs/promises';

async function run(): Promise<void> {
	await fs.mount('flash');
	try {
		await fs.mkdir('/flash/silicts-example', { recursive: true });
		let boots: int = 0;
		try { boots = int(String(await fs.readFile('/flash/silicts-example/boots.txt', 'utf8'))); }
		catch (error) {
			if (!(error instanceof fs.FsError) || error.code !== 'ENOENT') throw error;
		}
		await fs.writeFile('/flash/silicts-example/boots.txt', String(boots + 1));
		console.log('Persistent runs:', boots + 1);

		const file = await fs.open('/flash/silicts-example/sample.bin', 'w+');
		try {
			await file.write(Buffer.from([0, 65, 128, 255]));
			await file.sync();
			console.log('Binary bytes:', (await file.read(4, 0)).toString('hex'));
		} finally { await file.close(); }

		const details = await fs.stat('/flash/silicts-example/sample.bin');
		console.log('File size:', details.size, 'bytes; regular file:', details.isFile());
		console.log('Files:', (await fs.readdir('/flash/silicts-example')).join(', '));
	} finally { await fs.unmount('flash'); }

	console.log('Filesystem example complete');
}

try { await run(); }
catch (error) {
	if (!(error instanceof fs.FsError)) throw error;
	console.error('Filesystem example failed:', error.code, error.message);
}
