// SilicTS Canvas SDK bindings. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const handles = [{ source: source('./types.ts'), type: 'NativeCanvasHandle', kind: 'canvasHandle' }];
export const SDK_MODULES = Object.freeze({ '@uvm/canvas': source('./index.ts') });
const operations = [
	['beginPath',0,0],['closePath',1,0],['moveTo',2,2],['lineTo',3,2],
	['quadraticCurveTo',4,4],['bezierCurveTo',5,6],['rect',8,4],['stroke',10,0],
	['fillRect',11,4],['strokeRect',12,4],['clearRect',13,4],
	['setTransform',16,6],['transform',17,6],['resetTransform',18,0],
	['translate',28,2],['rotate',29,1],['scale',30,2],
];
const directMethods = operations.map(([member,opcode,argumentCount]) => ({
	source:source('./types.ts'),type:'CanvasRenderingContext2D',member,
	receiverProperty:'handle',argumentCount,
	projection:['receiver',{constant:opcode},...Array.from({length:8},(_,i)=>i<argumentCount?i:{constant:0}),{constant:0},{constant:0}],
}));
export const NATIVE_BINDINGS = Object.freeze([
	['strokeLines', ['canvasHandle', 'buffer'], 'void'],
	['acquire', ['number'], 'canvasHandle'],
	['mounted', ['canvasHandle'], 'boolean'],
	['command', ['canvasHandle', ...Array(11).fill('number')], 'void'],
].map(([name, parameters, result]) => ({
	source: source('./native.d.ts'), export: name, id: 'silicts.canvas.' + name,
	version: 1, minimumVersion: 30, parameters, result, handles, effect: 'canvas',
	methods: name === 'command' ? directMethods : [],
})));
export const CANVAS_REF_SOURCE = source('./index.ts');
