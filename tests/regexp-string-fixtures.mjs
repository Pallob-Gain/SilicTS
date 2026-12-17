// SilicTS RegExp string-method differential fixtures. Project license not selected.
export const regexpStringCases = [
	{ name: 'match metadata global strings and empty progress', source: `
		const re=/(a)?b/;re.lastIndex=23;const match='bbab'.match(re);
		if(match)console.log(JSON.stringify(match),match.index,match.input,match[1]===undefined,match.groups===undefined,re.lastIndex);
		const optional='ba'.match(/a/);if(optional){delete optional.input;console.log(optional.input===undefined,JSON.stringify(optional));}
		const global=/(a)?b/g;global.lastIndex=99;console.log(JSON.stringify('bbab'.match(global)),global.lastIndex);
		console.log('x'.match(/a/g)===null,JSON.stringify('ab'.match(/(?:)/g)),JSON.stringify('😀'.match(/(?:)/g)));
		const sticky=/b/gy;console.log(JSON.stringify('bbab'.match(sticky)),sticky.lastIndex);
		console.log(JSON.stringify('ab'.match('')),JSON.stringify('ab'.match('a.')));` },
	{ name: 'search preserves exact cursor and respects sticky', source: `
		const re=/a/g;const cursor=7;re.lastIndex=cursor;console.log('ba'.search(re),re.lastIndex===cursor,'zz'.search(re),re.lastIndex===cursor);
		const sticky=/a/y;sticky.lastIndex=1;console.log('ba'.search(sticky),sticky.lastIndex,'a'.search(sticky),sticky.lastIndex);
		// Spell the floating zero explicitly. Integer -0 has no sign bit.
		const negative=/x/g;negative.lastIndex=-0.0;console.log('x'.search(negative),1/negative.lastIndex);
		console.log('😀a'.search(/a/),'abc'.search(''),'abc'.search('b.'));` },
	{ name: 'replacement substitutions and cursor behavior', source: `
		const re=/(a)(b)?/g;re.lastIndex=20;
		console.log('xa ab'.replace(re,'[$$][$&][$1][$2][$01][$10][$00][$99][$<name>]'),re.lastIndex);
		console.log('aba'.replace(/a/g,"<$\u0060:$'>"));
		console.log('ab'.replace(/(?:)/g,'-'),'abc'.replace(/z/g,'no'));
		const sticky=/a/y;sticky.lastIndex=1;console.log('baa'.replace(sticky,'x'),sticky.lastIndex);console.log('baa'.replace(sticky,'y'),sticky.lastIndex);console.log('baa'.replace(sticky,'z'),sticky.lastIndex);
		const ordinary=/a/;ordinary.lastIndex=9;console.log('aba'.replace(ordinary,'x'),ordinary.lastIndex);` },
	{ name: 'callback collection effects scalar returns and unwinding', source: `
		const re=/(a)(b)?/g;let calls=0;
		console.log('a ab'.replace(re,(match,...parts)=>{const [one,two,offset,input]=parts;calls++;console.log(match,one,two===undefined,offset,input,re.lastIndex);re.lastIndex=77;return String(offset)+':'+String(one);}),calls,re.lastIndex);
		console.log('123'.replace(/\\d/g,()=>7));console.log('aba'.replace(/a/g,()=>null));
		console.log('aba'.replace(/a/g,(value)=>value.toUpperCase()));
		const nested=/a/g;console.log('aa'.replace(nested,(value)=>{nested.lastIndex=0;nested.test('a');return 'x'.replace(/x/,'z');}),nested.lastIndex);
		try{'aaa'.replace(/a/g,()=>{throw new Error('stop');});}catch(error){console.log('caught',error.message);}
		console.log('aa'.replace(/a/g,()=> 'ok'));` },
	{ name: 'split captures zero-width empty strings and limits', source: `
		const re=/(,)|(x)/g;re.lastIndex=40;
		for(const limit of [undefined,0,1,2,3,4,7,-1,Infinity,NaN])console.log(JSON.stringify('a,bxc,'.split(re,limit)),re.lastIndex);
		function edges(){console.log(JSON.stringify(''.split(/a/)),JSON.stringify(''.split(/(?:)/)),JSON.stringify('ab'.split(/(?:)/)));
		console.log(JSON.stringify('ab'.split(/a*?/)),JSON.stringify('ab'.split(/a*/)));
		console.log(JSON.stringify('abc'.split(/^/)),JSON.stringify('abc'.split(/$/)),JSON.stringify('a\\nb'.split(/^/m)));
		const sticky=/,/y;sticky.lastIndex=3;console.log(JSON.stringify('a,b,c'.split(sticky)),sticky.lastIndex);
		const limit='2';console.log(JSON.stringify('a,b,c'.split(/,/,limit)));}edges();` },
	{ name: 'Unicode boundaries and unmatched captures', source: `
		console.log(JSON.stringify('É é 😀 é'.match(/é/gi)),'é😀x'.search(/x/));
		console.log('a😀bé'.replace(/(😀)|(é)/g,(match,...parts)=>String(parts[2])+match));
		console.log(JSON.stringify('a😀bé'.split(/(😀)|(é)/)));
		console.log('abc'.replace(/(x)?a/,'$1!'),JSON.stringify('abc'.match(/(x)?a/)));` },
];
