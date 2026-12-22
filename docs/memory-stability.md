# Managed memory and cycle collection

SilicTS uses reference counting for managed values in the interpreter and LLVM
firmware. Acyclic values release when their last owner disappears. A bounded
cycle collector also reclaims unreachable groups such as an object retaining a
callback that captures that same object.

The collector is part of the portable runtime. It adds no package instructions
and requires no application import. It does not create a thread, run application
callbacks, move values, or inspect another runtime's heap. Each real thread owns
its own collector and asynchronous scheduler.

## Proving that a collector can be omitted

For verified UVM40 packages the host inspects the full instruction stream,
including cold functions and resolved native imports. An eligible program
can hold scalars, sealed numeric records, dense number lists and binary
views. A view owns its byte backing and no references to other application
values. All proofs allow typed view reads, byte searches, packed numeric
lists and scalar parsing. A primitive list owns only numeric words. Search
and parse operations retain none of their inputs.

A struct constructor can also create an ordinary object with edges
to previously constructed objects. Subsequent permitted field writes accept
only scalars, so those edges cannot form a cycle.

A second whole-program proof, `acyclic-data-v1`, covers JSON trees,
ordinary arrays, objects, Maps, Sets and their built-in iterators. A newly
constructed value can point to existing values. Later operations can
read, reorder or remove edges. Any insertion into an existing owner must
have an independently verified scalar source. This includes both the
key and value of a Map. One unresolved store anywhere in the program
prevents this proof. The compiler cannot combine a function that creates
an ordinary array with the more permissive dense-list-only store rule.
Synchronous closures can capture older values in a fresh vector.
New cells can likewise hold earlier values. Every later cell write must
store a verified scalar. Assigning a function to a cell it captures keeps
collection enabled. The verifier also rejects a closure over the startup
function, mismatched captures, generators, user promises, external
bindings and peripheral callbacks. A list of numbers is a leaf, so a
captured variable may hold one.

Screen programs can use the same proofs. Widgets, bindings, event tables
and the display are roots. A bound handler closure is stored only in the
event table of its mount. No heap value can refer to any of them, so they
cannot complete a cycle. The description then carries `screen: true` and
the builder compares it with the declared widgets, display and touch. The
instruction rules still cover every handler and binding. Audio,
interrupts, peripherals and serial callbacks keep collection enabled.

Timers and animation frames follow the same rule. The owner's timer table
is a root that holds each callback, while the program only receives a
number. No heap value can refer to a table entry. The description carries
`timers: true` and the builder compares it with the declared timer jobs.
A callback stored in a cell that it captures is still an unproved cell
write. A named function that schedules itself is one example. An async
callback needs promises. Both keep collection enabled.

A third host proof, `acyclic-records-v1`, also permits assigning one packed
record to a traced field of another. It tracks allocations and copies within
each basic block. At a join it retains only origins that agree for every
definition, including back edges and implicit parameter and exception
writes. The host then builds a graph of possible edges between layouts
across all retained functions. Constructor inputs include the prototype and
all field values. The graph must be acyclic. Unknown stored references,
unresolved branch inputs and edges back to the same layout keep collection
enabled.

The `acyclic-storage-v1` proof also permits storing these records in
ordinary array slots, Map keys and values, Set entries and cells. The host
checks all constructor inputs and traced writes, including on cold paths.
No record in the graph can lead back to a container. A generic property
assignment cannot use this exception because its receiver may itself be
a record. These proofs add no graph or traversal to the MCU.

The separate `acyclic-descriptors-v1` proof handles property and accessor
installation when all stored references are proven leaves. A synchronous
method may read its receiver. A noncapturing callback has no outgoing edge,
and a copied callback must keep its proof through every possible writer.
An ordinary class that installs its constructor on its own prototype or a
closure capturing its own mutable cell retains the collector.

The desktop skips collection for an owner with this proof. Fixed ABI v10
firmware can report `omitted-acyclic-v1` in `firmware.json`. The builder
excludes the collector and the verifier checks the ELF for leftover collector
symbols. The usual allocation and byte quotas still apply.

## Inspecting temporary reference copies

Run `uvm-aot out/app.uvm --describe-lifetimes` on the build host. Each
function's `borrowCandidates` lists temporary copies by instruction index
(`pc`), the last eligible scalar read (`read`), and the source and destination
registers (`owner` and `copy`). The verifier has proved the owner stays live
and the temporary dies at the read. Calls, polls, branches, mutation and
suspension interrupt the proof. These entries are diagnostic only. They
do not change code generation, release times or memory accounting.

## Source warnings

The compiler can issue `SILICTS_CYCLE` for a field with a path back to its
owner or for a stored arrow that captures its receiver. For example, a
`Parent.children` array and an optional `Child.parent` can form a cycle.
The warning refers to possible ownership, including when the application
never assigns the back-reference. Clear the back-reference during cleanup
or keep a stable ID. This diagnostic covers common application declarations.
Its absence never authorizes collector removal.

### Mixed programs

A retained collector can skip individual storage classes. The verified
compiler checks all captured-variable initializers and assignments for
`cells`. For `tables` it checks both Map keys and values and all Set
entries. A scalar copied into a boxed argument slot stays provable only
until an overwrite or alternate control-flow entry. A single unknown
write keeps the corresponding class traceable across the whole program.

The fixed builder records proven classes in `collectorLeaves`. Both the
initial scan and incoming edges exclude those classes, including captures
in immutable closures. Weak registration, outstanding borrow checks,
quota accounting, reset and reference-count destruction still apply.
Thread snapshots, native libraries and unverified descriptions keep the
normal path. The firmware verifier derives this selection again from the
checked package.

## Cost of retained records and collections

Each grouped numeric record has its own identity and logical charge.
Each identity has one counter for all of its owners, so a copy or a release
changes a single word. The final release retires that identity even when
other records on the same page are still live. The page counts its live
records and is released with the last one. A new record sets its own
counter before anything can read it.

A Set that starts at zero and receives consecutive `i32` or `u32` keys
can hold the first 64 entries implicitly. Two 32-bit masks record deletions.
A new insertion after a deletion, a gap or a change of representation
moves the entries back to ordered storage. Existing iterators still see
the correct insertion order. The normal collection quota applies.

Repeated plain JSON strings longer than six bytes can share immutable
storage with an equal field in a preceding live row. Every row is still
validated, charged separately and independently mutable. No slice into
the original JSON input is retained.

## What stays alive

Collection counts the owning references inside each managed graph, then treats
remaining references as roots. This preserves values held by active or suspended
function registers, timers, Promise reactions, native operations, thread joins,
application state and native call arguments. A suspended function keeps
every register needed for success, rejection or cleanup. Verified suspension
masks can release dead references once the awaited or yielded operand is safe.

Tracked edges include object properties, getters and setters, constructors,
prototypes, private fields and brands, arrays, Map keys and values, Set entries,
iterator sources, closure captures, captured-variable cells, Promise results and
AggregateError contents. Duplicate references are counted separately. Buffer
backing stores and packed arrays remain reference counted leaves; releasing a
cycle also releases their storage when no other view or owner retains it.
A function without captures, a built-in iterator or generator method and
an Error without nested errors cannot point back into the graph. The
collector skips those leaves at entry and while scanning edges. Closure
quotas still apply. An immutable closure containing only physical leaves
can be skipped as well. A cell with a scalar payload and a mixed record
with only leaf roots and no hidden references cannot close a cycle. Each
incoming edge gets this check again at the next collection. The registry
keeps both owners, so a later reference store automatically restores
tracing. Mixed payloads visit only the descriptor's actual root slice.
Repeated references in distinct slots still count separately. Promise
resolvers and closures that hold managed owners remain candidates.

On a mixed heap, the collector inspects weak quota entries before
allocating scratch records. An owner with no outgoing managed edges and
no incoming graph edges needs no record. Each pass checks the current
contents, so a Map that later stores a cycle becomes a candidate again.
A node already referenced from a candidate stays pinned during trial
deletion. The `scanned_nodes` statistic counts the trial graph, excluding
quota entries that the initial inspection could discard. Collection
timing, quota accounting and deferral on outstanding borrows are unchanged.

Unhandled rejections remain rooted until the scheduler reports them. Promise
adoption remains a scheduler obligation until processed. Consequently, unresolved
mutual Promise-adoption cycles can remain charged; the collector does not change
Promise scheduling to reclaim them.

## When collection happens

Ordinary allocation counts provide a cheap trigger. A pass normally becomes
eligible after 64 new managed allocations with at least 64 tracked entries. Near
container, closure, cell or Promise quotas, new allocations can trigger an earlier
pass. Managed payload growth at three quarters of the existing 4 MiB quota also
requests a pass. Rewriting a live object property or buffer without growing its
storage does not repeat that request. Async payload checks retry for increasing
bytes or a new async allocation; their quota validation still runs every time.

Ordinary growth well below that threshold is checked against a conservative
upper bound of live managed-value storage, raised by every charged mutation, so
it does not scan the heap. Growth that could reach the threshold or the quota,
and every 256th bounded check, rescans exactly. Released values only lower the
exact figure, so collection requests and quota failures happen at exactly the
points a scan per mutation would give. Between passes, the trigger check compares
the allocation count with a precomputed end of its quiet window: the earliest
allocation at which the count, interval or node-quota rules could start a pass.
An `await` of a scalar or of a private child call keeps its place in the job
order but registers no Promise. It creates nothing to trace and does not count
as an allocation, so a loop of ready awaits polls only as often as it allocates.
Native code can skip a duplicate cycle poll when all incoming paths have
already polled and no intervening operation could change the decision.
Calls, unknown effects, handler entries and resumption break the proof.
Control checkpoints still observe cancellation and watchdog deadlines.
Any cached room allowance expires at the checkpoint. Exact quota checks
include storage retained by workers and external queues.

Passes run on the runtime owner at execution or event boundaries, before managed
operations take their borrows. A heap close to its node quota is not repeatedly
scanned simply because the application reads it. Pure scalar arithmetic does not
run a collection pass. Allocation-heavy programs can still pause for collection;
this is not an incremental or hard real-time collector.

A pass walks at most 4,096 graph nodes and 32,768 owning edges. Its estimated
scratch-capacity budget is 512 KiB. Capacity growth uses fallible reservations;
allocator bookkeeping and temporary reallocation overhead are not included in
that estimate. Node and edge limits bound the traversal independently of the
estimate. Scratch storage is released after each pass.

If a tracked value is borrowed, scratch allocation fails, or a graph exceeds a
bound, the complete pass is deferred before changing application values. The
existing quotas still apply; collection does not turn an oversized graph or an
out-of-memory condition into an unbounded allocation. Deferred cycles remain
charged until a later successful pass or reset/disposal. Reclamation and graph
traversal are iterative, including deep immutable Error/callback ownership chains.

Container headroom uses the same slot count as allocation, including
regular expression instances and replacement plans. These consume slots
even though the collector need not trace them. When a scalar record grows a
reference field near the limit, the next boundary can reclaim a dead cycle
before another allocation reports a full heap.

## Runtime diagnostics

These Rust APIs are available to runtime hosts. There is currently no application
TypeScript `gc()` API.

```rust
let before = runtime.memory_statistics();
let collection = runtime.collect_cycles();
let after = runtime.memory_statistics();

println!("reclaimed nodes: {}", collection.reclaimed_nodes);
println!("retained payload bytes: {} -> {}",
    before.managed_bytes, after.managed_bytes);
if collection.deferred {
    println!("collection deferred: {:?}", collection.reason);
}
```

Call them on the runtime's execution owner, outside application/native borrows.
`collect_cycles()` performs one bounded pass; it does not force pending work to
finish or collect values still owned by the host.

| Statistic | Meaning |
| --- | --- |
| `managed_bytes` | Registered retained payload: managed containers, asynchronous state, binary stores and tracked native/I/O/network/thread payloads. |
| `binary_bytes` | Binary backing-store bytes, included in `managed_bytes`; shared views charge a backing once. |
| `tracked_nodes` | Current registry entries, including weak entries awaiting pruning. Error nodes discovered while tracing are not separate registry entries. |
| `collection_attempts` | Number of automatic and explicit collection attempts. |
| `collections_completed`, `collections_deferred` | Successful passes and safely deferred passes. |
| `reclaimed_nodes` | Cumulative managed graph nodes reclaimed by completed passes. |
| `last_collection` | Nodes scanned/reclaimed, estimated scratch capacity, and any deferral reason for the latest pass. |
| `peak_scratch_bytes` | Largest estimated scratch capacity observed by this runtime. |

These are runtime accounting statistics, not ESP-IDF free-heap measurements.
They exclude allocator overhead, firmware/static storage, native thread stacks,
and execution-register storage accounted separately by the runtime. They should
not be used as a measurement of total device RAM consumption. Taking the memory
snapshot walks bounded registries; polling it in every arithmetic iteration adds
avoidable diagnostic overhead.

## Validation and limits

Focused Rust regressions cover live values across await frames, timers, Promise
reactions, pending native work and pending thread joins; rejection reporting;
prototype/private/accessor graphs; duplicate edges; borrowed-value deferral;
and deep-chain/bounded-graph behavior.

A sustained test creates and retires 20,000 callback/object/cell cycles with binary
payloads while retaining a live repeating-timer callback. Retained payload returns
to the same baseline at each checkpoint, the live callback's data stays intact,
and final timer cleanup releases its remaining cycle. Regressions also check
that 10,000 owner checks near the node quota and 10,000 buffer/object writes above
3 MiB do not repeatedly scan unchanged live storage. Increasing storage still
requests collection, and repeated over-quota checks still reject growth. These
are host correctness and bounded-memory checks, not ESP32 latency or long-duration
device measurements.

The [memory-stability example](../examples/memory-stability/main.ts) exercises
20,000 callback cycles with binary payloads, live timer captures and locals held
across awaits. It yields to the platform every 64 iterations and logs progress
every 1,000. It uses no display, networking, filesystem or application threads.

```powershell
node tools/silicts.mjs build examples/memory-stability/main.ts --target hosyond-esp32s3-2.8cap -o out/memory-stability.uvm
node tools/silicts.mjs firmware out/memory-stability.uvm -o out/memory-stability-device --console usb
npm run upload:binary -- --directory out/memory-stability-device --port COM46
```

A passing run ends with `Memory stability stress complete`; the example verifies
captured values and timer progress, while host/firmware memory diagnostics provide
retained-payload and collector statistics. Completing it establishes bounded
stress behavior for that run, not indefinite operation under every workload.

A physical Hosyond ESP32-S3 run at 240 MHz completed all 20,000 iterations in
225.3 seconds, with 22 live timer callbacks and the expected checksum 2,493,160.
The final console report showed 1,563 completed collections, no deferred passes,
59,973 reclaimed graph nodes, and 8,256 bytes peak estimated collection scratch.
Retained payload was 4,127 bytes, including 640 bytes of binary storage; pressure
collection can leave a small final group until the next pass. Internal free heap
was 265,923 bytes and minimum free main-task stack was 52,240 bytes. No watchdog
or runtime error occurred. This is a bounded device stress result, not a guarantee
of indefinite operation or a hard real-time latency measurement.

Reset, disposal, runtime drop and fatal cleanup remain the final resource-cleanup
boundaries. After native/worker work is cancelled, teardown severs every registered
mutable edge before discarding registries or application roots. It does not use
the ordinary collection graph budget, so graphs deferred for excessive nodes or
edges are still cleaned up. Teardown pins only the bounded registered containers,
cells and callbacks; unique Error chains and callback chains release iteratively.
Regression tests retain weak probes across 64 resets of graphs larger than the
collector limit, and also cover disposal, fatal cleanup and runtime drop.

No weak-reference, finalization-registry, moving-GC or unrestricted JavaScript
heap behavior is implied by this implementation.
