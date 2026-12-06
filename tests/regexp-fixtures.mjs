// SilicTS build-time RegExp differential fixtures. Project license not selected.
export const regexpCases = [
	{
		name: 'lastIndex numeric strings use ECMAScript whitespace and grammar',
		source: `const expression=/a/y;const cursor:any='\\uFEFF1\\uFEFF';expression.lastIndex=cursor;console.log(expression.test('ba'),expression.lastIndex);
			const invalid:any='\\u00851';expression.lastIndex=invalid;console.log(expression.test('ab'),expression.lastIndex);`,
	},
	{
		name: 'leftmost-first alternation and greedy/lazy quantifiers',
		source: `const expressions=[/a|ab/,/ab|a/,/a+/,/a+?/,/a{2,4}/,/a{2,4}?/,/(ab|a)+b/];
			for(const expression of expressions){const match=expression.exec('xaaaabaab');console.log(expression.source,match===null?null:JSON.stringify(match),match===null?-1:match.index);}`,
	},
	{
		name: 'groups reset inside each repetition and unmatched captures stay undefined',
		source: `const expression=/(z)((a+)?(b+)?(c))*/;const match=expression.exec('zaacbbbcac');
			if(match){console.log(JSON.stringify(match),match[4]===undefined,match.index,match.input,match.groups===undefined,Array.isArray(match));}
			const empty=/(a)?/.exec('');if(empty)console.log(JSON.stringify(empty),empty[1]===undefined);
			console.log(JSON.stringify(/(aa|aabaac|ba|b|c)*/.exec('aabaac')));`,
	},
	{
		name: 'global and sticky lastIndex are mutable and reset on failed matching',
		source: `const global=/[a-z]+/g;console.log(global.lastIndex,global.test('12ab cd'),global.lastIndex,global.test('12ab cd'),global.lastIndex,global.test('12ab cd'),global.lastIndex);
			const sticky=/[a-z]+/y;sticky.lastIndex=2;console.log(sticky.test('12ab cd'),sticky.lastIndex,sticky.test('12ab cd'),sticky.lastIndex);
			global.lastIndex=-3;console.log(global.test('a'),global.lastIndex);global.lastIndex=2.8;console.log(global.test('ab cd'),global.lastIndex);
			const ordinary=/x/;ordinary.lastIndex=77;console.log(ordinary.test('x'),ordinary.lastIndex);`,
	},
	{
		name: 'empty matches preserve explicit exec and test lastIndex semantics',
		source: `const empty=/(?:)/g;empty.lastIndex=1;console.log(empty.test('abc'),empty.lastIndex);const match=empty.exec('abc');if(match)console.log(match[0],match.index,empty.lastIndex);
			empty.lastIndex=4;console.log(empty.exec('abc')===null,empty.lastIndex);`,
	},
	{
		name: 'each evaluation creates a new object and independent mutable cursor',
		source: `function pattern(){return /a/g;}const a=pattern();const b=pattern();console.log(a===b);a.test('a');console.log(a.lastIndex,b.lastIndex);
			const literalPattern='[a-z]+';const expression=new RegExp(literalPattern,'gi');console.log(expression.test('ABC'),expression.lastIndex,expression.source,expression.flags,expression.global,expression.ignoreCase,expression.multiline,expression.dotAll,expression.sticky,expression.unicode,expression.hasIndices);`,
	},
	{
		name: 'anchors, dotAll and all ECMAScript line terminators',
		source: `console.log(/^abc$/.test('abc'),/^abc$/.test('abc\\n'),/^abc$/m.test('x\\rabc\\ny'));
			console.log(/a.b/.test('a\\nb'),/a.b/s.test('a\\nb'),/a.b/.test('a\\u2028b'),/^b/m.test('a\\u2029b'));`,
	},
	{
		name: 'character classes, legacy case folding, and UTF-16 indices',
		source: `console.log(/[a-z]+/i.test('ABC'),/k/i.test('K'),/s/i.test('ſ'),/é/i.test('É'));
			console.log(/\\d+/.test('12'),/\\d+/.test('١٢'),/\\s/.test('\\uFEFF'),/[^]/.test('\\n'),/[]/.test('x'));
			const match=/ab/.exec('😀ab');if(match)console.log(match.index,match[0]);
			console.log(/../.test('😀'),/^.$/.test('😀'),/\\ud83d/.test('😀'));`,
	},
	{
		name: 'word boundaries and negated ranges',
		source: `console.log(/\\bcat\\b/.test('a cat!'),/\\bcat\\b/.test('cats'),/\\Bcat/.test('scat'),/[^a-c]+/.test('abcXYZ'));
			console.log(/\\x41\\u0042\\cC/.test('AB\\u0003'),/a\\/b/.test('a/b'));`,
	},
	{
		name: 'exec metadata is an ordinary mutable array property',
		source: `const match=/a/.exec('ba');if(match){match.index=9;match.input='changed';console.log(match.index,match.input,match.length,Array.isArray(match));
			delete (match as any).input;console.log(match.input===undefined,JSON.stringify(match));}`,
	},
];
