// SilicTS compiled filesystem conformance fixture. Project license not selected.
export const filesystemSource = `import * as fs from '@silicts/fs/promises';
async function reject(label:string, task:Promise<unknown>):Promise<void> {
	try { await task; console.log('BAD',label); }
	catch(error) { console.log(label,error instanceof fs.FsError ? error.code : 'UNEXPECTED'); }
}
async function content():Promise<void> {
	await fs.mkdir('/flash/data/nested',{recursive:true});
	await fs.mkdir('/flash/data/nested',{recursive:true});
	await fs.writeFile('/flash/data/nested/message.txt','hello café');
	await fs.appendFile('/flash/data/nested/message.txt','!');
	console.log('TEXT',await fs.readFile('/flash/data/nested/message.txt','utf8'));
	const details=await fs.stat('/flash/data/nested/message.txt');
	console.log('STAT',details.size,details.isFile(),details.isDirectory(),details.mtimeMs>=0);
	console.log('DIRECTORY',(await fs.stat('/flash/data')).isDirectory());
	await fs.rename('/flash/data/nested/message.txt','/flash/data/nested/renamed.txt');
	console.log('ENTRIES',(await fs.readdir('/flash/data/nested')).join(','));
	await reject('MISSING',fs.readFile('/flash/missing'));
	await reject('EXISTS',fs.open('/flash/data/nested/renamed.txt','wx'));
	await reject('NOTEMPTY',fs.rmdir('/flash/data/nested'));
	await reject('CROSS',fs.rename('/flash/data','/other/data'));
}
async function handles():Promise<void> {
	const file=await fs.open('/flash/bytes.bin','w+');
	console.log('WRITE',await file.write(Buffer.from([0,65,128,255])));
	console.log('POSITION',(await file.read(2,1)).toString('hex'),(await file.read(1)).length);
	await file.write(Buffer.from([66]),1);
	console.log('BYTES',(await file.read(4,0)).toString('hex'));
	await file.sync(); await reject('BUSY_MOUNT',fs.unmount('flash'));
	await handleErrors(file);
}
async function handleErrors(file:fs.FileHandle):Promise<void> {
	const reading=file.read(1,0); await reject('BUSY_HANDLE',file.read(1)); await reading;
	await reject('CHUNK',file.read(4097));
	await reject('WRITE_CHUNK',file.write(Buffer.alloc(4097)));
	await reject('OFFSET',file.read(1,-1));
	await file.close(); await file.close(); await reject('CLOSED',file.read());
}
async function fileModes():Promise<void> {
	const readOnly=await fs.open('/flash/bytes.bin');
	await reject('READONLY',readOnly.write('x')); await readOnly.close();
	const append=await fs.open('/flash/bytes.bin','a');
	await reject('APPEND_POSITION',append.write('x',0));
	await append.write('C'); await append.close();
	console.log('APPEND',(await fs.readFile('/flash/bytes.bin')).toString('hex'));
}
async function bounds():Promise<void> {
	await fs.writeFile('/flash/large.bin',Buffer.alloc(65536,7));
	const bytes=await fs.readFile('/flash/large.bin'); console.log('LIMIT',bytes.length,bytes[65535]);
	await reject('WHOLE_WRITE',fs.writeFile('/flash/large.bin',Buffer.alloc(65537)));
	await fs.appendFile('/flash/large.bin',Buffer.from([8]));
	await reject('WHOLE_READ',fs.readFile('/flash/large.bin'));
	await reject('FORMAT_MOUNTED',fs.format('flash'));
}
async function ownership():Promise<void> {
	const bytes=Buffer.from([1,2,3]);
	const writing=fs.writeFile('/flash/owned.bin',bytes);bytes[0]=99;await writing;
	console.log('OWNED',(await fs.readFile('/flash/owned.bin')).toString('hex'));
}
async function paths():Promise<void> {
	await reject('DOTDOT',fs.stat('/flash/../escape'));
	await reject('RESERVED',fs.stat('/flash/CON.txt'));
	await reject('TRAILING',fs.stat('/flash/name.'));
	await reject('COLON',fs.stat('/flash/a:b'));
	await reject('RELATIVE',fs.stat('flash/file'));
	await reject('LONG',fs.stat('/flash/'+'é'.repeat(65)));
}
await fs.format('flash'); await fs.mount('flash'); await content(); await handles(); await fileModes(); await bounds(); await ownership(); await paths();
await fs.unlink('/flash/data/nested/renamed.txt'); await fs.rmdir('/flash/data/nested');
await fs.rmdir('/flash/data'); await fs.unmount('flash');
await reject('UNMOUNTED',fs.stat('/flash/bytes.bin'));
await fs.mount('flash'); console.log('PERSIST',(await fs.readFile('/flash/bytes.bin')).toString('hex'));
await fs.unmount('flash'); await fs.format('flash'); await fs.mount('flash');
console.log('FORMATTED',(await fs.readdir('/flash')).length); await fs.unmount('flash');
console.log('DONE');`;

export const filesystemLogs = [
	'TEXT hello café!', 'STAT 12 true false true', 'DIRECTORY true', 'ENTRIES renamed.txt',
	'MISSING ENOENT', 'EXISTS EEXIST', 'NOTEMPTY ENOTEMPTY', 'CROSS EXDEV',
	'WRITE 4', 'POSITION 4180 0', 'BYTES 004280ff', 'BUSY_MOUNT EBUSY', 'BUSY_HANDLE EBUSY',
	'CHUNK EINVAL', 'WRITE_CHUNK EFBIG', 'OFFSET EINVAL', 'CLOSED EBADF', 'READONLY EBADF',
	'APPEND_POSITION EINVAL', 'APPEND 004280ff43', 'LIMIT 65536 7', 'WHOLE_WRITE EFBIG', 'WHOLE_READ EFBIG',
	'FORMAT_MOUNTED EBUSY', 'OWNED 010203', 'DOTDOT EINVAL', 'RESERVED EINVAL', 'TRAILING EINVAL',
	'COLON EINVAL', 'RELATIVE EINVAL', 'LONG ENAMETOOLONG', 'UNMOUNTED ENODEV',
	'PERSIST 004280ff43', 'FORMATTED 0', 'DONE',
];
