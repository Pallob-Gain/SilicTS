// SilicTS exact bytecode-to-source locations. No project license selected.
import { createHash } from 'node:crypto';
import path from 'node:path';

const hash=value=>createHash('sha256').update(value).digest('hex');
export class SourceMapCollector {
	constructor(generated=[]){this.generated=new Set([...generated].map(name=>path.resolve(name)));this.files=[];this.fileIds=new Map();this.positions=new Map();this.locations=new WeakMap();}
	location(node){
		if(!node||node.pos<0)return;
		if(this.locations.has(node))return this.locations.get(node);
		const source=node.getSourceFile?.();if(!source||source.isDeclarationFile)return;
		const absolute=path.resolve(source.fileName);let file=this.fileIds.get(source);
		if(file===undefined){
			file=this.files.length;this.fileIds.set(source,file);
			this.files.push(this.generated.has(absolute)
				?{path:`${absolute}.silicts-generated.ts`,sha256:hash(source.text),generated:true,originalPath:absolute}
				:{path:absolute,sha256:hash(source.text)});
		}
		const {line,character}=source.getLineAndCharacterOfPosition(node.getStart(source));
		const location={file,line:line+1,column:character+1};this.locations.set(node,location);return location;
	}
	record(fn,pc,node){
		const location=this.location(node);if(!location)return;
		let entries=this.positions.get(fn.id);if(!entries){entries=[];this.positions.set(fn.id,entries);}
		entries.push({pc,...location});
	}
	finish(compiler,binary){
		return {format:'silicts-source-map-v1',packageSha256:hash(binary),files:this.files,
			functions:compiler.functions.map(fn=>({id:fn.id,name:compiler.constants[fn.name],positions:this.positions.get(fn.id)??[]}))};
	}
}
