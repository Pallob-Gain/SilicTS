// SilicTS switch and built-in enumeration lowering. Project license not selected.
import ts from 'typescript';
import { COLLECTION } from './collections.mjs';
import { OP } from './bytecode.mjs';
import { REP } from './types.mjs';
import { listCounter } from './number-map.mjs';
import { VALUE } from './library.mjs';
import { MACHINE_OP as M } from './numeric-bytecode.mjs';
import { markRegister } from './present-values.mjs';

// Fold only inert string leaves. Check each operand independently so a
// malformed surrogate pair cannot be hidden by concatenating its halves.
function caseText(compiler, node, depth = 0) {
	while (ts.isParenthesizedExpression(node)) node = node.expression;
	if (ts.isStringLiteralLike(node)) return node.text;
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
		if (depth === 16) return;
		const left = caseText(compiler, node.left, depth + 1);
		if (!shortKey(left)) return;
		const right = caseText(compiler, node.right, depth + 1);
		if (shortKey(right)) return left + right;
		return;
	}
	if (!(ts.isPropertyAccessExpression(node) ||
		ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) ||
		node.questionDotToken || !ts.isIdentifier(node.expression)) return;
	const member = compiler.enumLanguage?.member(node);
	if (!member || !compiler.resolveSymbol(node.expression)?.declarations?.includes(member.parent)) return;
	return compiler.enumLanguage.constantValue(node, true)?.value;
}

const unlabelled = node => ts.isLabeledStatement(node) ? unlabelled(node.statement) : node;

function shortKey(text) {
	return typeof text === 'string' && text.isWellFormed() && Buffer.byteLength(text) <= 127;
}

function switchKeys(compiler, cases, minimum = 4) {
	if (cases.length < minimum || cases.length > 32) return;
	const keys = cases.map(c => caseText(compiler, c.expression));
	if (keys.every(shortKey) && new Set(keys).size === keys.length) return keys;
}

function choiceLeaves(compiler, init) {
	while (ts.isParenthesizedExpression(init)) init = init.expression;
	if (!ts.isConditionalExpression(init)) return;
	const leaves = new Map();
	const collect = node => {
		if (ts.isParenthesizedExpression(node)) return collect(node.expression);
		if (ts.isConditionalExpression(node)) return collect(node.whenTrue) && collect(node.whenFalse);
		const text = caseText(compiler, node);
		if (leaves.size >= 32 || !shortKey(text)) return false;
		leaves.set(node, text);
		return true;
	};
	if (collect(init)) return leaves;
}

// A local choice stores its ordinal and rejoins. An inline choice jumps
// straight to the clause at each leaf, without needing a value or join.
function emitChoice(fn, init, direct, leaf) {
	const emit = node => {
		if (ts.isParenthesizedExpression(node)) return emit(node.expression);
		if (!ts.isConditionalExpression(node)) return leaf(node);
		const other = fn.emit(OP.JUMP_FALSE, fn.condition(node.condition));
		emit(node.whenTrue);
		const done = direct ? undefined : fn.emit(OP.JUMP);
		fn.patch(other);
		emit(node.whenFalse);
		if (!direct) fn.patch(done);
	};
	emit(init);
}

// Require a direct switch read or a proven literal comparison in this
// function. Reject even ambiguous same-name references (e.g. shorthand
// property writes), captures, and any assignment, including destructuring.
function switchUses(compiler, decl, compare) {
	const owner = ts.findAncestor(decl, ts.isFunctionLike);
	const symbol = compiler.resolveSymbol(decl.name);
	if (!owner || symbol?.declarations?.length !== 1 || compiler.asyncLanguage.captured.has(symbol)) return;
	const uses = [];
	const visit = node => {
		if (ts.isIdentifier(node) && node !== decl.name && node.text === decl.name.text) {
			const use = node.parent;
			if (use.pos < decl.end || compiler.resolveSymbol(node) !== symbol ||
				ts.findAncestor(use, p => ts.isFunctionLike(p) || ts.isClassLike(p)) !== owner) return true;
			if (ts.isSwitchStatement(use) && use.expression === node) uses.push(use);
			else if (compare && ts.isBinaryExpression(use) && [ts.SyntaxKind.EqualsEqualsEqualsToken,
				ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(use.operatorToken.kind)) {
				const other = use.left === node ? use.right : use.left;
				if (!ts.isStringLiteralLike(other) || !shortKey(other.text)) return true;
				compare.set(use, other.text);
			} else return true;
		}
		return ts.forEachChild(node, visit);
	};
	if (!visit(owner) && (uses.length || compare?.size)) return uses;
}

// Find a collision-free projection of short literal cases. The native selector
// probes a single byte and length, then compares the actual UTF-8 key. All
// metadata bytes fit in ASCII so the table is a normal package string.
function switchTable(compiler, cases) {
	const texts = switchKeys(compiler, cases);
	if (!texts) return;
	const keys = texts.map(t => Buffer.from(t));
	const maxLength = Math.max(...keys.map(key => key.length));
	const table = (kind, used, probe, weight) => {
		const header = [kind, used.length, probe, weight, keys.length], payload = [];
		let offset = 0;
		for (const id of used) {
			if (!id) { header.push(0, 0, 0, 0); continue; }
			const length = keys[id - 1].length;
			header.push(id, offset & 127, offset >> 7, length);
			payload.push(texts[id - 1]);
			offset += length;
		}
		return String.fromCharCode(...header) + payload.join('');
	};
	for (let slots = 4; slots <= Math.min(64, 4 * keys.length); slots *= 2) {
		if (slots < keys.length) continue;
		const used = new Uint8Array(slots);
		for (let probe = 0; probe < maxLength; probe++) {
			weights: for (let weight = 0; weight < slots; weight++) {
				used.fill(0);
				for (let i = 0; i < keys.length; i++) {
					const key = keys[i];
					const slot = ((key[probe] ?? 0) + weight * key.length) & (slots - 1);
					if (used[slot]) continue weights;
					used[slot] = i + 1;
				}
				return table(1, used, probe, weight);
			}
		}
	}
	// Equal-length product codes such as aa/ab/ba/bb have no unique byte
	// projection. Every SilicTS string already carries this UTF-8 fingerprint.
	// Search for two shifts at build time, preserving exact key verification.
	const hashes = keys.map(key => key.reduce((hash, byte) => Math.imul(hash ^ byte, 16777619), 2166136261) >>> 0);
	if (new Set(hashes).size !== hashes.length) return;
	for (let slots = 4; slots <= Math.min(64, 4 * keys.length); slots *= 2) {
		if (slots < keys.length) continue;
		const used = new Uint8Array(slots);
		for (let fold = 1; fold < 32; fold++) {
			shifts: for (let shift = 0; shift <= 32 - Math.log2(slots); shift++) {
				used.fill(0);
				for (let i = 0; i < hashes.length; i++) {
					const hash = hashes[i];
					const slot = ((hash ^ (hash >>> fold)) >>> shift) & (slots - 1);
					if (used[slot]) continue shifts;
					used[slot] = i + 1;
				}
				return table(2, used, fold, shift);
			}
		}
	}
}

export class ControlFlowLanguage {
	constructor(compiler){this.compiler=compiler;}
	statement(fn,node){
		if(ts.isLabeledStatement(node)){this.labelled(fn,node);return true;}
		if(ts.isBreakStatement(node)||ts.isContinueStatement(node)){this.abrupt(fn,node);return true;}
		// Legacy direct App.tsx handlers share scalar loops and labelled exits.
		// Enumeration and switch scope preparation require bootstrap libraries.
		if(!this.compiler.libraryLanguage)return false;
		if(ts.isSwitchStatement(node)){this.switch(fn,node);return true;}
		if(ts.isForOfStatement(node)||ts.isForInStatement(node)){this.enumerate(fn,node);return true;}
		return false;
	}
	loopScope(fn,node){
		return fn.labels.findLast(label=>label.statement===node)?.target??{finalizerDepth:fn.finalizers.length,breaks:[],continues:[]};
	}
	labelled(fn,node){
		// An expanded callback or method can use the labels of its caller again.
		const declarations=[],owner=ts.findAncestor(node,ts.isFunctionLike);let statement=node;
		while(ts.isLabeledStatement(statement)){
			const name=statement.label.text;
			if([...fn.labels,...declarations].some(label=>label.name===name&&label.owner===owner))fn.fail(statement.label,`Duplicate label: ${name}`);
			declarations.push({name,owner});statement=statement.statement;
		}
		const iteration=ts.isForStatement(statement)||ts.isForOfStatement(statement)||ts.isForInStatement(statement)||ts.isWhileStatement(statement)||ts.isDoStatement(statement);
		const target={finalizerDepth:fn.finalizers.length,breaks:[],continues:[]};
		for(const label of declarations)fn.labels.push({...label,statement,target,iteration});
		fn.statement(statement);fn.labels.splice(fn.labels.length-declarations.length);
		// Labels may enclose any statement, not only a loop or switch. Iteration
		// scopes patch the same breaks at their end and own the continue target.
		for(const jump of target.breaks)fn.patch(jump);
	}
	abrupt(fn,node){
		const breaking=ts.isBreakStatement(node);let target;
		if(node.label){
			const owner=ts.findAncestor(node,ts.isFunctionLike),label=fn.labels.findLast(label=>label.name===node.label.text&&label.owner===owner);
			if(!label)fn.fail(node.label,`Unknown enclosing label: ${node.label.text}`);
			if(!breaking&&!label.iteration)fn.fail(node.label,'continue requires a label attached to an iteration statement');
			target=label.target;
		}else target=breaking?fn.loops.at(-1):fn.loops.findLast(scope=>scope.kind!=='switch');
		if(!target)fn.fail(node,breaking?'break requires an enclosing loop or switch':'continue requires an enclosing loop');
		fn.loopJump(target,breaking?'breaks':'continues');
	}
	// A private choice can use one ordinal across different sets and
	// orders of cases. Only the jump targets change. Evaluate conditions in place,
	// including on paths where no switch is reached. No string table is needed.
	bindStringChoice(fn, decl) {
		const init = decl.initializer;
		if ((!ts.isConditionalExpression(init) && !ts.isParenthesizedExpression(init)) ||
			!this.compiler.sdk || fn.pure ||
			fn.generator || fn.fixedRegisters ||
			!ts.isVariableStatement(decl.parent.parent) || !ts.isBlock(decl.parent.parent.parent) ||
			fn.local(decl.name)) return;
		const leaves = choiceLeaves(this.compiler, init);
		if (!leaves) return;
		const compare = new Map();
		const uses = switchUses(this.compiler, decl, compare);
		if (!uses) return;
		const switches = new Map();
		for (const use of uses) {
			const clauses = use.caseBlock.clauses.filter(ts.isCaseClause);
			const labels = switchKeys(this.compiler, clauses, 2);
			if (!labels) return;
			switches.set(use, new Map(labels.map((key, i) => [key, clauses[i]])));
		}
		const choices = new Set(leaves.values());
		const observed = new Set(compare.values());
		const keys = [...choices].filter(key => observed.has(key) || [...switches.values()].some(map => map.has(key)));
		// Bound the emitted decision tree by the size of each original switch.
		if ([...switches.values()].some(map => keys.length > map.size)) return;
		const index = fn.register(decl);
		emitChoice(fn, init, false, node => {
			const id = keys.indexOf(leaves.get(node));
			fn.emit(OP.CONST, index, this.compiler.constant({ primitive: 1, bits: String(id < 0 ? keys.length : id) }, node));
		});
		if (compare.size) {
			fn.ordinalComparisons ??= new Map();
			for (const [use, key] of compare) {
				// 255 cannot collide with either a real leaf or the miss sentinel.
				const ordinal = keys.indexOf(key);
				fn.ordinalComparisons.set(use, { index, ordinal: ordinal < 0 ? 255 : ordinal });
			}
		}
		fn.stringChoices ??= new Map();
		for (const [use, labels] of switches) {
			// If all possible choices were assigned a real ordinal, the
			// comparison against a separate miss sentinel is redundant.
			fn.stringChoices.set(use, { index, cases: keys.map(key => labels.get(key)), hasMiss: keys.length < choices.size });
		}
		return true;
	}
	inlineStringChoice(fn, node, cases) {
		if (!this.compiler.sdk || fn.pure ||
			fn.generator || fn.fixedRegisters) return;
		const leaves = choiceLeaves(this.compiler, node.expression);
		if (!leaves) return;
		// A direct branch would skip switch-scope setup. Leave declarations
		// to normal lowering, including hoisted closures and captured cells.
		if (node.caseBlock.clauses.some(c => c.statements.some(s =>
			ts.isVariableStatement(s) || ts.isDeclarationStatement(s)))) return;
		const keys = switchKeys(this.compiler, cases, 2);
		if (keys) return { leaves, labels: new Map(keys.map((key, i) => [key, cases[i]])) };
	}
	// Cache a literal dispatch target for an immutable local captured outside
	// the loop. Compute it at first use, so zero-trip loops and continues
	// before the switch still do no string work. The ordinal never keeps a
	// string, object or reference alive. A nested loop resets its own cache.
	loopSwitch(fn, loop) {
		if (!this.compiler.sdk || fn.pure ||
			fn.generator || fn.fixedRegisters) return;
		const body = unlabelled(loop.statement);
		const node = ts.isBlock(body) ? body.statements.map(unlabelled).find(ts.isSwitchStatement) : body;
		if (!node || !ts.isSwitchStatement(node) || !ts.isIdentifier(node.expression)) return;
		if (fn.stringChoices?.has(node)) return;
		const local = fn.local(node.expression);
		if (!local || local.cell) return;
		const decl = this.compiler.resolveSymbol(node.expression)?.valueDeclaration;
		if (!decl || !(ts.isVariableDeclaration(decl) || ts.isParameter(decl)) || !ts.isIdentifier(decl.name) ||
			decl.getSourceFile() !== loop.getSourceFile() || decl.end > loop.pos) return;
		const flags = ts.isVariableDeclarationList(decl.parent) ? decl.parent.flags : 0;
		if (!(flags & ts.NodeFlags.Const) &&
			(!(ts.isParameter(decl) || flags & ts.NodeFlags.Let) || !switchUses(this.compiler, decl)?.includes(node))) return;
		// prepareScope must still run on every visit when clauses declare
		// captured cells, functions, enums or class bindings.
		if (node.caseBlock.clauses.some(c => c.statements.some(s =>
			ts.isVariableStatement(s) || ts.isDeclarationStatement(s)))) return;
		const cases = node.caseBlock.clauses.filter(ts.isCaseClause);
		const table = this.compiler.libraryLanguage?.typeTests.choice(node, cases) ? undefined : switchTable(this.compiler, cases);
		if (table === undefined) return;
		return { node, table, pending: fn.loadConstant(true, loop),
			slot: fn.loadConstant({ primitive: 1, bits: '0' }, loop) };
	}
	// A typed ordinal keeps subsequent comparisons native, including on MCUs
	// without f64 hardware. The default leaf also covers non-string inputs.
	stringDispatch(fn, node, source, cases, table, targets, cache, reuse) {
		const tableId = this.compiler.constant(table, node);
		// Use an ordinary constant index so the runtime borrows table bytes.
		// Record the load site so pruning relocates only generated indices.
		if (source !== fn.registers - 1) {
			const copy = fn.register(node);
			fn.emit(OP.MOVE, copy, source);
			source = copy;
		}
		const id = fn.loadConstant({ primitive: 3, bits: String(tableId) }, node);
		(this.compiler.switchTableLoads ??= new WeakMap()).set(fn.instructions.at(-1), tableId);
		let index = fn.callValues(OP.VALUE_OP, 211, [source, id], node);
		if (cache) {
			fn.emit(OP.MOVE, cache.slot, index);
			fn.emit(OP.CONST, cache.pending, this.compiler.constant(false, node));
			fn.patch(reuse);
			index = cache.slot;
		}
		return this.ordinalDispatch(fn, node, cases, targets, index);
	}
	ordinalDispatch(fn, node, cases, targets, index, hasMiss = true) {
		const dispatch = (start, end) => {
			if (end - start === 1) {
				const jump = fn.emit(OP.JUMP);
				if (start === cases.length) return jump;
				targets.push({ clause: cases[start], jump });
				return;
			}
			const mid = (start + end) >>> 1;
			const pivot = fn.loadConstant({ primitive: 1, bits: String(mid) }, node);
			const lower = this.compiler.primitiveLanguage.op(fn, 1, 13, index, pivot, node);
			const upper = fn.emit(OP.JUMP_FALSE, lower);
			dispatch(start, mid);
			fn.patch(upper);
			return dispatch(mid, end);
		};
		return dispatch(0, cases.length + (hasMiss ? 1 : 0));
	}
	switch(fn,node){
		const planned = fn.loops.at(-1)?.switchRead;
		const cache = planned?.node === node ? planned : undefined;
		const reuse = cache && fn.emit(OP.JUMP_FALSE, cache.pending);
		const clauses = node.caseBlock.clauses, targets = [];
		const defaultClause = clauses.find(ts.isDefaultClause);
		const cases = clauses.filter(ts.isCaseClause);
		const tags = this.compiler.libraryLanguage?.typeTests.choice(node, cases);
		const promoted = tags ? undefined : fn.stringChoices?.get(node) ?? this.inlineStringChoice(fn, node, cases);
		const discriminant = promoted === undefined ? fn.expression(tags?.value ?? node.expression) : undefined;
		fn.scopes.push(new Map());
		this.compiler.asyncLanguage.prepareScope(fn,clauses.flatMap(clause=>[...clause.statements]));
		const table = tags ? undefined : cache?.table ?? (promoted === undefined && this.compiler.sdk
			? switchTable(this.compiler, cases) : undefined);
		let otherwise;
		if (promoted?.leaves) {
			emitChoice(fn, node.expression, true, leaf => {
				const clause = promoted.labels.get(promoted.leaves.get(leaf)) ?? defaultClause;
				targets.push({ clause, jump: fn.emit(OP.JUMP) });
			});
		} else if (promoted !== undefined) {
			otherwise = this.ordinalDispatch(fn, node, promoted.cases, targets, promoted.index, promoted.hasMiss);
			// An ordinal matched only by a different switch selects this
			// switch's default (or the exit). Keep source-order fallthrough.
			for (const target of targets) target.clause ??= defaultClause;
		} else if (table !== undefined) {
			otherwise = this.stringDispatch(fn, node, discriminant, cases, table, targets, cache, reuse);
		} else {
			// Evaluate effectful expressions only on the original unmatched path.
			for(const [at,clause] of cases.entries()){
				let matches=tags?undefined:this.compiler.machine?.caseTest(fn,node.expression,discriminant,clause.expression);
				if(tags){matches=fn.register(clause);fn.emit(OP.TAG_TEST,matches,discriminant,tags.labels[at],clause);}
				if(matches===undefined){const value=fn.expression(clause.expression);matches=fn.register(clause);fn.emit(OP.EQ,matches,discriminant,value);}
				const next=fn.emit(OP.JUMP_FALSE,matches);targets.push({clause,jump:fn.emit(OP.JUMP)});fn.patch(next);
			}
			otherwise=fn.emit(OP.JUMP);
		}
		// break and break label leave for one place, so a finally block sees one way out.
		const scope={...this.loopScope(fn,node),kind:'switch'};fn.loops.push(scope);
		for(const clause of clauses){
			for(const target of targets)if(target.clause===clause)fn.patch(target.jump);
			if(clause===defaultClause && otherwise!==undefined)fn.patch(otherwise);
			for(const statement of clause.statements)fn.statement(statement);
		}
		fn.loops.pop();
		if (!defaultClause) {
			if (otherwise !== undefined) fn.patch(otherwise);
			for (const target of targets) if (!target.clause) fn.patch(target.jump);
		}
		for (const exit of scope.breaks) fn.patch(exit);
		fn.scopes.pop();
	}
	// Follow only immutable lexical aliases. The expression itself still runs,
	// so TDZ failures, argument evaluation and generator identity are unchanged.
	immutableOrigin(node) {
		const seen = new Set();
		for (;;) {
			while (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
			if (!ts.isIdentifier(node)) return node;
			const symbol = this.compiler.resolveSymbol(node), decl = symbol?.valueDeclaration;
			if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isIdentifier(decl.name) ||
				!ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const)) return node;
			if (symbol.declarations?.length !== 1 || seen.has(symbol)) return;
			seen.add(symbol);
			node = decl.initializer;
		}
	}
	// Nested function declarations have writable cells. A direct-only binding
	// cannot be reassigned or escape through an alias, even in another closure.
	directOnly(declaration) {
		if (!declaration.name) return false;
		const symbol = this.compiler.resolveSymbol(declaration.name);
		if (symbol?.declarations?.length !== 1) return false;
		const escapes = child => {
			if (ts.isIdentifier(child) && child !== declaration.name && child.text === declaration.name.text &&
				this.compiler.resolveSymbol(child) === symbol)
				return !ts.isCallExpression(child.parent) || child.parent.expression !== child;
			return ts.forEachChild(child, escapes);
		};
		return !escapes(declaration.getSourceFile());
	}
	// Native generator instances have immutable iterator and next methods. A
	// cursor skips only the unobserved IteratorResult inside the consuming loop.
	// Public next/return/throw and iterator closing still use the actual instance.
	plainGenerator(fn, node, source) {
		const last = fn.instructions.at(-1);
		if (last?.[1] !== source) return false;
		if (![OP.GENERATOR_CALL, OP.INVOKE, OP.INVOKE_ARRAY, OP.MOVE, OP.CELL_GET].includes(last[0])) return false;
		const info = this.plainGeneratorInfo(fn, node.expression, last[0] === OP.GENERATOR_CALL);
		// AsyncFromSync awaits the completion value too. The cursor discards
		// it, so exclude explicit returns and aliases that might inject one
		// through return(value) and a suspended finally.
		return !!info && (!node.awaitModifier ||
			(!info.returnsValue && info.call === node.expression && last[0] === OP.GENERATOR_CALL));
	}
	plainGeneratorInfo(fn, expression, direct = false) {
		const call = this.immutableOrigin(expression);
		if (!call || !ts.isCallExpression(call) || ts.isOptionalChain(call)) return;
		const target = this.immutableOrigin(call.expression);
		if (!target || (!ts.isIdentifier(target) && !ts.isFunctionExpression(target) &&
			!direct)) return;
		const declaration = ts.isFunctionExpression(target) ? target : this.compiler.graph.functionDeclaration(target);
		if (!declaration?.asteriskToken || !declaration.body ||
			declaration.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return false;
		const cache = this.generatorCursors ??= new WeakMap();
		if (!cache.has(declaration)) {
			// Computed keys still run in the enclosing generator. Only skip
			// nested function bodies, whose delegated yields belong to them.
			let delegates = false, returnsValue = false, cleanup = false;
			const inspect = child => {
				if (ts.isYieldExpression(child) && child.asteriskToken) delegates = true;
				if (ts.isReturnStatement(child) && child.expression) returnsValue = true;
				if (ts.isTryStatement(child) && child.finallyBlock) cleanup = true;
				ts.forEachChild(child, nested => {
					if (!ts.isFunctionLike(child) || nested !== child.body) inspect(nested);
				});
			};
			inspect(declaration.body);
			const eligible = ts.isFunctionExpression(declaration) ||
				ts.isSourceFile(declaration.parent) || this.directOnly(declaration);
			cache.set(declaration, { eligible, delegates, returnsValue, cleanup });
		}
		const { eligible, delegates, returnsValue, cleanup } = cache.get(declaration);
		if (delegates) {
			// A bare yield* can forward an observable result. Only reuse the
			// plain cursor when every such site has already been lowered to a
			// scalar yield in this exact top-level generator. Never speculate on
			// a queued body, a recursive call or a component specialization.
			if (!ts.isSourceFile(declaration.parent) || fn.componentContext) return false;
			const callee = this.compiler.callableFunctions.get(declaration);
			if (!callee?.generator || callee === fn || callee.convertsYields || !callee.instructions.length ||
				callee.instructions.some(([op, , , flags]) => op === OP.GENERATOR_YIELD && (flags >>> 16))) return false;
		}
		if (eligible) return { call, returnsValue, cleanup };
	}
	enumerate(fn,node){
		const awaiting=ts.isForOfStatement(node)&&!!node.awaitModifier,collection=this.compiler.collectionLanguage;
		if(awaiting){
			this.compiler.asyncLanguage.use(fn,node);
			if(!fn.async)fn.fail(node,'for await...of requires an async function or the application entry');
		}
		const protocol=collection.protocol,isIn=ts.isForInStatement(node),type=this.compiler.checker.getTypeAtLocation(node.expression);
		// A synchronous for-of over a value typed as an array indexes it when it
		// is one at run time (arrayLoop); every other source keeps the iterator.
		const indexed=!isIn&&!awaiting&&this.compiler.libraryLanguage.array(type);
		const records = this.compiler.machineFields ?? this.compiler.typedHeap;
		const retained = indexed && records?.retainedLoops?.has(node);
		const lists = this.compiler.libraryLanguage.machineLists;
		// Only a fresh synchronous cursor is private. Named cursors keep their
		// position across breaks. Public pair objects retain distinct identities.
		const cursor = lists?.cursorLoops.get(node);
		const direct = cursor?.key === 'entries' && !collection.entryPattern(node) ? undefined : cursor;
		const dense = direct?.kind ?? lists?.listLoops.get(node);
		fn.scopes.push(new Map());
		const synchronous = collection.compact && !isIn && !awaiting;
		// A keys(), values() or entries() call written in the loop head has
		// no other reader. Its receiver and mode start the same cursor.
		const table = synchronous && !direct && collection.tableLoop(node, target => this.immutableOrigin(target));
		const fresh = fn.registers;
		let source=fn.expression(direct?.receiver ?? table?.receiver ?? node.expression);
		const plain = !protocol.protocols || protocol.isBuiltin(node, type);
		const element = indexed && dense === undefined && !retained && plain ? this.elementRead(node, type) : undefined;
		const view = !indexed && !isIn && !awaiting && plain && !(node.flags & ts.NodeFlags.JavaScriptFile) &&
			this.compiler.machine ? this.compiler.bufferLanguage.storage(type, node) : 0;
		let record,start,value,exits,tail,indexing,pair,ownItem,reduce;
		const range = !isIn && !direct && this.compiler.generatorLanguage.rangeLoop(fn, node, source);
		const privateIterator = protocol.privateLoops.get(node);
		if (range) {
			({ record, start, value, exits, reduce } = range);
			ownItem = !awaiting;
		} else if (privateIterator) {
			({ record, start, value, exits, scalarItem: ownItem, reduce } = protocol.privateLoop(fn, node, source, privateIterator));
		} else if (dense !== undefined || retained || element || indexed && this.compiler.typedHeap?.listLoops.has(node)) {
			this.compiler.libraryLanguage.use(fn, node);
			// The proof excludes custom iterators and sparse writes. Re-read the
			// length after every body, including push, pop and truncation.
			if (element && source < fresh && !this.boundOnce(node.expression)) {
				// The loop keeps the array that it started with.
				const copy = fn.register(node);
				fn.emit(OP.MOVE, copy, source);
				source = copy;
			}
			const counter = listCounter(fn, node, dense ?? (element || retained && this.compiler.machine ? 6 : undefined));
			const length = fn.register(node), more = fn.register(node);
			value = fn.register(node);
			record = { builtin: true };
			start = fn.instructions.length;
			fn.emit(OP.SEQ_OP, length, source, 0);
			counter.test(more, length);
			exits = [fn.emit(OP.JUMP_FALSE, more)];
			if (direct?.key === 'keys') fn.emit(OP.MOVE, value, counter.index);
			else {
				fn.emit(element?.absent ? OP.SEQ_AT : OP.SEQ_GET, value, source, counter.index);
				if (element) {
					if (element.rep !== undefined) fn.recordScalarRead(value, element.rep);
				} else if (!retained) fn.emit(OP.UNBOX, value, value, counter.rep, node);
				if (direct?.key === 'entries') {
					const key = fn.register(node);
					fn.emit(OP.MOVE, key, counter.index);
					pair = [key, value];
				}
			}
			ownItem = true;
			counter.advance();
		} else if (view) {
			// The length of a view never changes. Each step is view[i].
			const views = this.compiler.bufferLanguage;
			if (source < fresh && !this.boundOnce(node.expression)) {
				const copy = fn.register(node);
				fn.emit(OP.MOVE, copy, source);
				source = copy;
			}
			const counter = listCounter(fn, node, 6), more = fn.register(node);
			record = { builtin: true };
			start = fn.instructions.length;
			const length = views.op(fn, 3, [source], node);
			counter.test(more, length);
			exits = [fn.emit(OP.JUMP_FALSE, more)];
			value = views.op(fn, 57 + view, [source, counter.index], node);
			ownItem = true;
			counter.advance();
		} else if (!isIn && !awaiting && this.compiler.machine && this.compiler.libraryLanguage.string(type)) {
			// Text never changes. The cursor is the byte offset of the next
			// character, so a step costs the same everywhere in the string.
			this.compiler.libraryLanguage.use(fn, node, false);
			const text = fn.register(node), offset = fn.register(node), more = fn.register(node);
			fn.emit(OP.MOVE, text, source);
			fn.emit(OP.CONST, offset, this.compiler.constant({ primitive: 6, bits: '0' }, node));
			const end = this.compiler.libraryLanguage.op(fn, VALUE.TEXT_BYTES, [text], node);
			value = fn.register(node);
			const width = fn.register(node);
			record = { builtin: true };
			start = fn.instructions.length;
			fn.emit(OP.PRIMITIVE, more, offset, (6 | M.LT << 8 | end << 16) >>> 0, node);
			exits = [fn.emit(OP.JUMP_FALSE, more)];
			fn.emit(OP.VALUE_OP, value, VALUE.TEXT_NEXT, 2 << 16 | text, node);
			fn.emit(OP.VALUE_OP, width, VALUE.TEXT_BYTES, 1 << 16 | value, node);
			fn.emit(OP.PRIMITIVE, offset, offset, (6 | M.ADD << 8 | width << 16) >>> 0, node);
			ownItem = true;
		} else if (!isIn && this.plainGenerator(fn, node, source)) {
			protocol.use(fn, node);
			record = { iterator: source, builtin: false, awaiting, knownSync: true };
			start = fn.instructions.length;
			const call = awaiting && fn.beginHandler(node, fn.register(node));
			const step = this.compiler.generatorLanguage.cursor(fn, source, node);
			const { done } = step;
			value = awaiting ? protocol.awaitSyncStep(fn, step, node, record, call).value : step.value;
			const enter = fn.emit(OP.JUMP_FALSE, done);
			exits = [fn.emit(OP.JUMP)];
			fn.patch(enter);
		} else if(indexed)({record,start,value,exits,tail,indexing}=this.arrayLoop(fn,source,node,type));
		else{
			record=isIn||table?{iterator:collection.iterator(fn,source,isIn?4:table.mode,node),builtin:true,awaiting:false}:
				protocol.prepare(fn,source,node,awaiting,type);
			const cursor=synchronous&&record.builtin;
			const pattern=table?.entries&&collection.entryPattern(node);
			start=fn.instructions.length;
			const step=cursor?collection.cursor(fn,record.iterator,node,!!pattern):
				isIn?collection.next(fn,record.iterator,node):protocol.next(fn,record,node);
			const enter=fn.emit(OP.JUMP_FALSE,step.done);exits=[fn.emit(OP.JUMP)];fn.patch(enter);
			value=isIn?collection.value(fn,step.result,node):protocol.value(fn,step,node);
			ownItem=cursor;
			if(pattern)pair=pattern.elements.length<2?[value]:[value,collection.op(fn,COLLECTION.CURSOR_VALUE,[record.iterator],node)];
			if (table && this.compiler.machine && ts.isVariableDeclarationList(node.initializer)) {
				// Every write to this table was converted to its declared
				// scalar types. Check the row once, so its uses stay native.
				const check = (input, target) => {
					const type = this.compiler.machine.report.kinds.get(target.name);
					// A nullish member has no scalar kind of its own.
					if (!type || this.compiler.checker.getTypeAtLocation(target.name).isUnion()) return input;
					const kind = this.compiler.machine.kind(type), checked = fn.register(target);
					this.compiler.machine.check(fn, checked, input, kind ? REP.U8 + kind - 1 : REP.NUMBER, target);
					return checked;
				};
				if (pattern) pair = pair.map((input, index) => check(input, pattern.elements[index]));
				else value = check(value, node.initializer.declarations[0]);
			}
		}
		const loop=this.loopScope(fn,node);fn.loops.push(loop);
		// Bind one constant to the register of the step. The step has already
		// made a value of its own for this trip, so only a capture needs more.
		const bindOwn = (name, register) => {
			const { asyncLanguage: { captured }, checker } = this.compiler;
			if (!ownItem || !ts.isIdentifier(name) || captured.has(this.compiler.parameterSymbol(name) ?? checker.getSymbolAtLocation(name))) return false;
			fn.bind(name, { register, cell: false, mutable: false });
			markRegister(this.compiler, fn, name, register);
			return true;
		};
		const body=()=>{
			const initializer=node.initializer;
			if(ts.isVariableDeclarationList(initializer)){
				if(!(initializer.flags&(ts.NodeFlags.Let|ts.NodeFlags.Const))||initializer.declarations.length!==1)fn.fail(initializer,'Iteration requires one let or const declaration');
				const declaration=initializer.declarations[0];
				if(declaration.initializer)fn.fail(declaration,'Iteration declarations cannot have an initializer');
				// CELL is emitted inside the loop, creating a new lexical environment
				// on each iteration; earlier callbacks keep their previous cell.
				const constant=!!(initializer.flags&ts.NodeFlags.Const);
				if(pair){
					declaration.name.elements.forEach((item,index)=>{
						if (ts.isOmittedExpression(item)) return;
						if (constant && bindOwn(item.name, this.compiler.primitiveLanguage.boundary(fn, item.name, pair[index]))) return;
						this.compiler.libraryLanguage.bindPattern(fn,item.name,pair[index],constant,item);
					});
				} else {
					if (constant && bindOwn(declaration.name, value)) {
						if (reduce?.()) return;
					} else this.compiler.libraryLanguage.bindPattern(fn,declaration.name,value,constant,declaration);
					if (retained && !fn.fixedRegisters && records.taggedItems.has(declaration)) {
						// The element can change on every trip. Within one trip
						// its ID is immutable across setters and field writes.
						const item = fn.local(declaration.name);
						if (item && !item.cell) item.classTag = this.compiler.classes.classTag(fn, declaration.name, item.register, declaration);
					}
				}
			}else if(this.compiler.libraryLanguage.assignmentPattern(initializer))
				this.compiler.libraryLanguage.assignPattern(fn,initializer,value,this.compiler.libraryLanguage.iterated(node.expression,awaiting));
			else if(this.compiler.machine?.report.patternStores.has(ts.skipParentheses(initializer)))this.compiler.libraryLanguage.assignmentElement(fn,initializer,()=>value);
			else fn.writeTarget(initializer,value);
			fn.statement(node.statement);
		};
		if(!record.noClose && (awaiting||!record.builtin)){
			loop.continueFinalizerDepth=fn.finalizers.length+1;
			fn.finallyRegion(node,body,frame=>{
				// An indexed array has no iterator to close.
				let skip;
				if(indexing!==undefined){const close=fn.emit(OP.JUMP_FALSE,indexing);skip=fn.emit(OP.JUMP);fn.patch(close);}
				protocol.close(fn,record,frame,node);
				if(skip!==undefined)fn.patch(skip);
			},{abrupt:true});
		}else body();
		fn.loops.pop();
		for (const jump of loop.continues) fn.patch(jump);
		if (range) range.advance?.();
		fn.emit(OP.JUMP, 0, 0, start);
		if (tail) exits.push(...tail());
		for(const jump of exits)fn.patch(jump);for(const jump of loop.breaks)fn.patch(jump);fn.scopes.pop();
	}
	/**
	 * How a loop over a checked array type reads its elements. Each step is
	 * v.length and v[i], so a hole traps like v[i], except that it reads as
	 * undefined where the element type has undefined. The result is undefined
	 * if the source is not checked or not always an array.
	 */
	elementRead(node, type) {
		const { compiler } = this, { checker, primitiveLanguage } = compiler;
		if (!compiler.machine || node.flags & ts.NodeFlags.JavaScriptFile) return;
		const parts = type.isUnion() ? type.types : [type];
		if (!parts.every(part => checker.isArrayType(part) || checker.isTupleType(part))) return;
		const elements = parts.map(part => checker.getIndexTypeOfType(part, ts.IndexKind.Number) ??
			(checker.isArrayType(part) ? checker.getTypeArguments(part)[0] : undefined));
		if (!elements.every(Boolean)) return;
		const missing = checker.getUndefinedType();
		// A type parameter can stand for a type with undefined.
		const absent = elements.some(item => checker.isTypeAssignableTo(missing,
			item.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(item) ?? missing : item));
		if (absent) return { absent };
		const reps = new Set(elements.map(item => this.scalarRep(item, node.expression)));
		return { absent, rep: reps.size === 1 ? [...reps][0] : undefined };
	}
	/**
	 * The exact representation of a Boolean or machine scalar type. The number
	 * rules decide what a new list stores: ([byte] satisfies f32[]) holds f32,
	 * while TypeScript still shows the type of the byte.
	 */
	scalarRep(type, list) {
		const { checker, machine, primitiveLanguage } = this.compiler, shown = primitiveLanguage.typeKind(type);
		const stored = shown && list && machine?.report.elementWidth(list), kind = stored ? machine.kind(stored) || 10 : shown;
		return kind ? kind === 10 ? REP.NUMBER : REP.U8 + kind - 1 : type === checker.getBooleanType() ? REP.BOOL : undefined;
	}
	elementScalar(list) {
		const { checker } = this.compiler, type = checker.getTypeAtLocation(list);
		const item = checker.getIndexTypeOfType(type, ts.IndexKind.Number) ??
			(checker.isArrayType(type) ? checker.getTypeArguments(type)[0] : undefined);
		return item && this.scalarRep(item, list);
	}
	/** A name with one binding and no assignment keeps its value. */
	boundOnce(node) {
		while (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
		if (!ts.isIdentifier(node)) return false;
		const symbol = this.compiler.resolveSymbol(node), decl = symbol?.valueDeclaration;
		return symbol?.declarations?.length === 1 &&
			(ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl)) &&
			!this.assignedNames().has(symbol);
	}
	assignedNames() {
		if (this.assigned) return this.assigned;
		this.assigned = new Set();
		const visit = node => {
			if (ts.isIdentifier(node)) {
				let target = node;
				while (ts.isParenthesizedExpression(target.parent) || ts.isAsExpression(target.parent) ||
					ts.isTypeAssertionExpression(target.parent) || ts.isNonNullExpression(target.parent) ||
					ts.isSatisfiesExpression(target.parent)) target = target.parent;
				if (ts.isAssignmentTarget(target)) this.assigned.add(this.compiler.resolveSymbol(node));
			}
			ts.forEachChild(node, visit);
		};
		for (const file of this.compiler.graph.files) visit(file);
		return this.assigned;
	}
	/**
	 * Synchronous for-of over a value typed as an array. When the value is an
	 * array at run time (operation 47, which includes frozen arrays) each step
	 * reads length and then the element by index, exactly as the built-in array
	 * iterator does: length is re-read every step and the source is the value
	 * evaluated once. A hole reads as undefined unless elementRead makes it
	 * trap. With custom iterator protocols in the program an array may carry
	 * its own Symbol.iterator, which takes precedence, so the index path also
	 * requires that it has none. Any other value runs the iterator steps
	 * emitted after the body (tail) and is closed as before. The [array, 'length'] and [array, index] argument windows are
	 * loaded once, so an indexed step moves no operands.
	 */
	arrayLoop(fn,source,node,type){
		const collection=this.compiler.collectionLanguage,protocol=collection.protocol,constant=value=>this.compiler.constant(value,node);
		this.compiler.libraryLanguage.use(fn,node);
		const isCustom=protocol.protocols&&!protocol.isBuiltin(node,type);
		const lengthWindow=fn.register(node),lengthKey=fn.register(node),itemWindow=fn.register(node),index=fn.register(node);
		fn.emit(OP.MOVE,lengthWindow,source);fn.emit(OP.CONST,lengthKey,constant('length'));
		fn.emit(OP.MOVE,itemWindow,lengthWindow);fn.emit(OP.CONST,index,constant(0));
		const one=fn.loadConstant(1,node),value=fn.register(node),indexing=fn.register(node);
		fn.emit(OP.VALUE_OP,indexing,47,(1<<16)|lengthWindow);
		if(isCustom){
			const other=fn.emit(OP.JUMP_FALSE,indexing);
			const own=this.compiler.libraryLanguage.op(fn,48,[lengthWindow,protocol.symbol(fn,1,node)],node);
			fn.emit(OP.EQ,indexing,own,fn.loadConstant(false,node));fn.patch(other);
		}
		// The verifier requires the iterator registers on every path, including an array's.
		let record;
		const setup=fn.emit(OP.JUMP_FALSE,indexing);
		if(isCustom){
			const skip=fn.emit(OP.JUMP);fn.patch(setup);record=protocol.prepare(fn,lengthWindow,node,false,type);
			const ready=fn.emit(OP.JUMP);fn.patch(skip);
			for(const register of [record.iterator,record.next,record.mode])fn.emit(OP.CONST,register,constant(undefined));
			fn.patch(ready);
		}else{
			record={iterator:fn.register(node),builtin:true,awaiting:false};
			fn.emit(OP.CONST,record.iterator,constant(undefined));const ready=fn.emit(OP.JUMP);
			fn.patch(setup);fn.emit(OP.MOVE,record.iterator,collection.iterator(fn,lengthWindow,0,node));fn.patch(ready);
		}
		const start=fn.instructions.length,iterate=fn.emit(OP.JUMP_FALSE,indexing);
		const length=fn.register(node),more=fn.register(node);
		fn.emit(OP.VALUE_OP,length,1,(2<<16)|lengthWindow);fn.emit(OP.LT,more,index,length);const finished=fn.emit(OP.JUMP_FALSE,more);
		if (this.elementRead(node, type)?.absent === false) fn.emit(OP.SEQ_GET, value, lengthWindow, index);
		else fn.emit(OP.VALUE_OP,value,1,(2<<16)|itemWindow);
		fn.emit(OP.ADD,index,index,one);
		const body=fn.instructions.length;
		const tail=()=>{
			fn.patch(iterate);
			const step=protocol.next(fn,record,node),present=fn.emit(OP.JUMP_FALSE,step.done),exhausted=fn.emit(OP.JUMP);fn.patch(present);
			// Native NEXT constructs its own plain result. Read value just
			// like done. A custom iterator can still supply a getter.
			const item = record.builtin
				? collection.value(fn, step.result, node) : protocol.value(fn, step, node);
			fn.emit(OP.MOVE,value,item);fn.emit(OP.JUMP,0,0,body);
			return [exhausted];
		};
		return {record,start,value,exits:[finished],tail,indexing:isCustom?indexing:undefined};
	}
}
