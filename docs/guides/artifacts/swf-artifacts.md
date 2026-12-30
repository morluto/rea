# Flash SWF files

Use `inspect-artifact` or `inspect_artifact` to read a local SWF container and
list vector shapes, event sounds, audio streams, binary data and ActionScript
blocks from the movie and its sprites. The reader inventories FWS (stored),
CWS (zlib) and ZWS (LZMA, SWF 13 and later).
If inspection fails, check `details.format` before interpreting
`details.failure_kind` in the `inspect-artifact --json` error. A
`.swf` extension cannot identify a movie from a single byte.

For example, if the entire file is the ASCII letter `F`, the truncated
header diagnostic names `ntfs-mft`. A lone `C` selects
`android-ota-payload`, and a lone `Z` returns
`details.constraint: "file_format_rejected"`. None of these results
establishes what the original file contained. Recover more bytes from
the source before choosing a reader.

For `details.format: "swf"`, use the failure kind to decide what to retrieve.

- `truncated` means the reader ran out of bytes. REA checks the eight-byte
  file header before reading compression fields. Even a file containing only
  `FW`, `CW`, or `ZW` is recognized as a short SWF file, with
  `details.available_bytes` of 2 and `details.required_bytes` of 8.
  Retrieve the complete file.
- `malformed` can indicate a compression mismatch. For ZWS, the four-byte
  compressed length excludes the five LZMA property bytes. Check that the
  file contains exactly that many bytes after the 17-byte header.

To choose a payload, list its logical path and occurrence ID together. A large
inventory can return a summary without those IDs. Request complete output and
use `jq` to select the inventory step and skip the movie itself.

```sh
rea inspect-artifact ./movie.swf --detail complete --json | jq -er '
  .normalized_result.substeps[].evidence
  | select(.operation == "inventory_artifact")
  | .normalized_result.occurrences[]
  | select(.parent_occurrence_id != null)
  | [.logical_path, .occurrence_id] | @tsv'
```

If the inspection succeeds but there are no payloads, `jq -e` produces no
rows and exits nonzero. Otherwise, replace `occ_EXAMPLE` with the second
column of the row you want, for example the row for `binary-data/7.swf`.
Choose a new output directory under an existing parent.

```sh
rea extract-artifact ./movie.swf --occurrence-id occ_EXAMPLE --output-root /absolute/selected-swf --json
```

Through MCP, use `open_binary` on the file, then `inspect_artifact`. Pass the
selected IDs as `occurrence_ids` and a fresh absolute destination as `output_root` to
`extract_artifact`. For a large inventory, request `detail: "summary"`. Page
the complete parent Evidence with the `inventory` view of
`inspect_analysis_view`.

## Read the evidence

The root `format_metadata` reports the source signature, SWF version,
stage rectangle in twips, declared frame rate and count, and counts by
top-level tag code. The ActionScript 3 flag comes from `FileAttributes`.
A missing tag leaves the flag unknown. Tag counts describe framing, including
script tags at the root. A `DefineSprite` (39) contributes one top-level
tag. Its control tags share the movie's tag allowance and do not increase
the top-level counts.

### Find a script body

The complete inventory lets you read ActionScript 1, 2 and 3 with one
query. It prints one JSON object per AVM1 action list or AVM2 method
body. Keep the `occurrence_id` for [extraction](#extract-actionscript).

```sh
rea inspect-artifact ./movie.swf --detail complete --json | jq '
  .normalized_result.substeps[].evidence
  | select(.operation == "inventory_artifact")
  | .normalized_result.occurrences[]
  | select(.format_metadata.kind == "swf-script")
  | {logical_path, occurrence_id} + (.format_metadata |
      if .abc == null then {timeline, button, clip, reconstruction}
      elif .abc.status == "decoded" then
        .abc.methods[] | {method_index, code_offset, code_bytes, reconstruction}
      else {abc}
      end)'
```

When `reconstruction.status` is `inferred`, read `reconstruction.source`.
An empty string is a valid listing for a method that just returns.
For ActionScript 1 and 2, the timeline, button or clip identifies the
handler. For ActionScript 3, several methods can share one ABC file and
extraction ID. If REA cannot decode the block, the query shows its
`abc.status` and `abc.offset` instead of method rows.

For ActionScript 3, the name on a class member can survive even when the
method itself has no name. For example, to find `Catalog.select`, match the
trait and look up its method index **in the same ABC block**. Another
block can reuse that index.

```sh
rea inspect-artifact ./movie.swf --detail complete --json |
  jq --arg class Catalog --arg member select '
    .normalized_result.substeps[].evidence
    | select(.operation == "inventory_artifact")
    | .normalized_result.occurrences[] as $row
    | $row.format_metadata.abc
    | select(.status == "decoded")
    | .classes[] as $type
    | select($type.name == $class)
    | $type.instance_traits[] as $trait
    | select($trait.name == $member and $trait.method_index != null)
    | (.methods[], .methods_without_bodies[]?)
    | select(.method_index == $trait.method_index)
    | {path: $row.logical_path, occurrence_id: $row.occurrence_id,
       member: $trait.name, kind: $trait.kind, method: .}'
```

Use the exact class and trait names from the inventory, including any
namespace. For a static member, change `instance_traits` to `class_traits`.
An interface declaration can supply a signature without a body. If the
query returns nothing, check the block's `status` and the names in
`classes` before assuming the method is absent.

A complete inventory can still contain methods without inferred source.
To find these bodies in decoded ABC blocks, keep the extraction ID and
the byte range together.

```sh
rea inspect-artifact ./movie.swf --detail complete --json | jq '
  .normalized_result.substeps[].evidence
  | select(.operation == "inventory_artifact")
  | .normalized_result.occurrences[] as $row
  | $row.format_metadata.abc
  | select(.status == "decoded")
  | .methods[]
  | select(.reconstruction.status != "inferred")
  | {path: $row.logical_path, occurrence_id: $row.occurrence_id,
     method_index, code_offset, code_bytes, reconstruction}'
```

Use `code_offset` and `code_bytes` in the extracted ABC file.
The offset in `reconstruction` is relative to the start of that method’s
code. An interface method without a body has no byte range and does
not appear in this query.

### Extract ActionScript

Select an occurrence with `format_metadata.kind` equal to `swf-script` and use
the same extraction command as above. The number in a script path records
script order, starting at 1. Sprite actions count where the sprite is
defined. Binary data entries do not affect the numbering.

The inventory sorts paths as text, so `scripts/10.avm1` can appear before
`scripts/2.avm1`. Match the path and use its `occurrence_id` for extraction.
A name embedded in the movie never becomes a file path.

For timeline scripts, `format_metadata.timeline.sprite_id` names the owning
sprite or is null on the main timeline. Each timeline starts at frame 1 and
advances after each `ShowFrame`. For example, an action after the first
`ShowFrame` inside sprite 23 has `{"sprite_id":23,"frame":2}`. This records
tag order. It does not predict when a player runs an action or how often
an instance appears. For button definitions, `timeline` is null. Each
button or movie clip event record contributes one action list.

| Tag                | File             | Information outside the extracted bytes |
| ------------------ | ---------------- | --------------------------------------- |
| DoAction (12)      | `scripts/1.avm1` | None                                    |
| DoInitAction (59)  | `scripts/2.avm1` | `init_sprite_id`                        |
| Legacy ABC (72)    | `scripts/3.abc`  | None                                    |
| DoABC (82)         | `scripts/4.abc`  | `abc_flags` and `abc_name`              |
| PlaceObject2 (26)  | `scripts/5.avm1` | `clip` and `timeline`                   |
| PlaceObject3 (70)  | `scripts/6.avm1` | `clip` and `timeline`                   |
| PlaceObject4 (94)  | `scripts/7.avm1` | `clip` and `timeline`                   |
| DefineButton (7)   | `scripts/8.avm1` | `button`                                |
| DefineButton2 (34) | `scripts/9.avm1` | `button`                                |

The AVM1 bytes include any end marker. The ABC bytes exclude the flags and
terminated name when present. The reader preserves the raw flags and checks
name encoding. The offsets refer to the normalized FWS movie. Only stored
FWS blocks have a direct location in the source file. A script tag does
not establish that the player runs it or that the instructions are valid.

### Inspect movie clip handlers

`PlaceObject2`, `PlaceObject3` and `PlaceObject4` can attach event handlers
to a movie clip on the main timeline or inside a sprite. The reader skips
the placement's class name, filters and display settings. It leaves any
`PlaceObject4` data after the event table uninterpreted and outside the
extracted bytecode. Check `format_metadata.clip` for
the display depth, character ID, raw `event_flags` and decoded `events`.
A move or class-only placement can omit the character ID. For an image
without a character ID, the reader skips the class name even when the
separate class-name flag is clear. The `timeline` identifies the placement
frame, which may differ from the frame when an event fires.

Each record has its own action list, even when it handles several events.
For `keyPress`, the key byte appears in `key_code`. Extraction includes
only the action bytes, so the key is never read as an instruction.

### Inspect button handlers

A top-level `DefineButton` (7) supplies a release handler.
`DefineButton2` (34) can supply multiple handlers. Each action list has
its own numbered `.avm1` path. The reader follows the declared action
offset and record sizes without rendering button graphics.

Look at `format_metadata.button` for the character ID and the events
associated with a handler. A conditional record also preserves its raw
16-bit `conditions` value and the optional `key_code`. A record can
specify more than one event. The inferred source covers the handler body.
The extracted bytes omit the button graphics, sizes and conditions.

### Read handler declarations

When the recorded conditions have an ActionScript spelling,
`format_metadata.handler_header` shows the declaration. For example, a
button with the release flag and key code 13 has the header
`on (release, keyPress "<Enter>")`. A clip that listens for each frame has
`onClipEvent (enterFrame)`. Read the body separately in
`reconstruction.source` when available.

The reader omits the header for unrecognized keys, transitions without
a matching event name and combined clip events that require different
declarations. It gives script bodies priority if the shared allowance
runs low. The original event flags and action bytes remain available.

### Read ActionScript 1 and 2

For an AVM1 action list, check `format_metadata.reconstruction`.
An `inferred` result includes source for the whole supported instruction
sequence. For example, a string push followed by Trace and End produces
`trace("hello");`. This is a reconstruction, so the original spelling,
whitespace and comments are unknown.

Frame numbers in a fixed `ActionGotoFrame` record start at zero. For
example, frame index 6 appears as `gotoAndStop(7);`. A separate `play();`
stays on the next line. A stack destination in `ActionGotoFrame2` already
uses the ActionScript value. Its play flag selects `gotoAndPlay` or
`gotoAndStop`. A nonzero scene offset, a numeric label in `ActionGoToLabel`
or a label containing a target path stops reconstruction.

The reader handles timeline commands, literal and constant pool pushes,
variables, member access, common expressions and trace calls. It can also
recover named functions with parameters, returns, forward conditionals,
two-way branches and loops whose back edge reaches the start of the condition.
If two forward branches each leave a single value at the same join,
REA can show a conditional expression such as `return (ready ? 1 : 0);`.
Only the selected arm runs. Both arms must stay free of statements and
leave earlier operands intact. Nested choices follow the same rules.
A call such as `ready ? yes() : no()` can stand on its own when both
arms are calls or deletions. If either arm can select a timeline object,
a computed property read must still avoid generated register names.

A named function appears as an assignment where the action list defines
it. An anonymous function stays in the expression that uses it. For
example, a prototype assignment can appear as
`((Widget)["prototype"])["onRelease"] = function() { ... };`.
This shows the assignment. It does not establish that the handler ran.

Function, method and constructor calls retain their arguments in call order.
For example, a discarded method result may appear as
`(view)["set-label"](42, "blue");`. AVM1 evaluates arguments in reverse order,
before looking up the callee. The reader accepts literal arguments and
`this`, so a startup call can appear as `(Board)["main"](this);`. It stops
when printing a call could reorder reads or side effects.

With `ActionNewMethod`, an empty name or the value `undefined` selects
the receiver itself as the constructor. For example, `new (view)();`
constructs `view` directly. The string `"undefined"` names a property,
so that call appears as `new (view)["undefined"]();`.

For arrays, REA prints the first value popped first. For example,
pushing `30`, `20`, `10` and the count `3` before `InitArray` produces
`[10, 20, 30]`. Literal collections can be nested. Object keys must be
distinct string literals. Movies before version 7 compare keys without
regard to case. A `__proto__` key or an element with a deferred read stops
reconstruction.

When a function builds an array from calls, REA saves each result in
the order the calls run. For example, if the movie calls `right()` and
then `left()`, the array holds the result of `left()` first.

```actionscript
var element2 = right();
var element1 = left();
trace([element1, element2]);
```

This requires a straight-line expression. REA stops if a temporary
would hide another name or a call would move ahead of a pending read.
It leaves calls inside object literals and argument lists unsupported.

If the compiler has already saved the results in function registers,
the array can read those slots directly. Repeated slots keep their
positions. The reader stops when one array mixes register reads with
new calls, or when a surrounding expression requires a constant.

MTASC pushes object properties in source order. REA keeps that order so
recompiling the listing with MTASC preserves the order in which a
`for…in` loop visits the keys.

MTASC rejects quoted keys in an object initializer. REA prints keys
that MTASC accepts as property names without quotes, as in
`{ get: 1, set: 2 }`. A key with a space or a keyword such as `class`
stays quoted. To compile that case, assign the property separately
with brackets, as in `colors["light blue"] = 15;`.

From SWF 5 onward, a local declaration can appear with or without a value.
`ActionDefineLocal2` produces `var temp;`. A later assignment stays on its
own line, even if it immediately follows the declaration.

From SWF 5 onward, `ActionDelete` can remove a member with a computed
key. For example, `trace(delete (cache)["entry"]);` shows the result.
`ActionDelete2` needs a plain name such as `stale` in `delete stale;`.
A variable path such as `clip:stale` stays unsupported.

The reader can show a `for` loop when an assignment immediately before the
test and an increment or decrement at the end of the body use the same
variable. A backward `ActionIf` can produce a `do` loop when it returns to
the start of a statement with an empty stack. For example,
`do { i++; } while ((i < 5));` increments the counter before testing it.
The body must be a straight sequence of statements without a constant
pool change or register store.

MTASC can place a register update before the loop test and skip it on
entry. REA prints the step in a `for` header when the back edge returns
to that exact update. The initializer stays before the loop. A conditional
jump to the step becomes `continue` and a jump past the back edge becomes
`break`. A nested counter first set in the body stays local to that part
of the listing, since the outer loop can run zero times. If a later loop
initializes the same register, its body gets a fresh declaration. A step
that writes back to the same register can appear as `register2++` or `register2--`.

In a function, MTASC can enumerate an object with `ActionEnumerate2`.
REA shows `for (var k in v)` when the loop saves each key in register
zero, tests it against `null` and declares a local key. If the loop
copies the key to another register, REA can show `for (var register2 in v)`
or reuse an existing name. The loop might run zero times, so a new key
register alone cannot justify a read after the loop.

The back edge and any `continue` must return to the same key test.
A `break` must jump to a cleanup loop that discards the remaining keys
through the final `null`. Nested loops keep their own key tests and
cleanup. If a function starts a key loop immediately after a switch
that saved its selector in register zero, the key test overwrites the
selector, even for an empty object. REA requires a fresh store before
reading that register again. Other uses of a live temporary register
at the start of the loop remain unsupported.

Other supported loops appear as `while`. The original source may have
used another loop construct. A standalone increment or decrement
only changes the variable when the bytecode writes the result back.
For example, `other = (i - (-1));` increments the numeric value of `i`
without writing back to `i`. Subtraction converts a string such as `"2"`
to a number even if the movie has replaced the global `Number` function.

A `switch` can appear when each test duplicates one selector, compares a
literal with strict equality and branches to a case that discards the saved
selector. The default and all cases must reach the same exit. Several labels
can share one body. When an arm jumps just past the next case’s selector
pop, it falls through to that case without a `break`. A jump to the pop
itself would discard the selector twice and stays unsupported.

MTASC can instead save the selector in register zero. The first test
uses the value left on the stack and subsequent tests read the saved
register. REA keeps the assignment before the switch and prints the
cases in bytecode order. The default can precede another case. When all
cases return or throw, a shared fallback stays after the switch.

SWF 5 and 6 look up parameter names without regard to case. If a function
declares `Answer` and reads `ANSWER`, the listing uses `Answer` for both.
Two parameters that differ only in case make the listing ambiguous, so
REA leaves it unsupported. SWF 7 and later keep those names distinct.

For `DefineFunction2`, the reader follows parameter registers and preloaded
`this`, `arguments`, `_root`, `_parent` and `_global` values. An unnamed
register parameter gets a positional label such as `arg1`. The first
unconditional write to a free function register gives it a name such as
`register2`. REA also follows these writes in SWF 6 movies where MTASC
emits `DefineFunction2`. In a function with local registers, a store
to slot 0 is local. A zero in the parameter table still means the argument
has no assigned register. REA skips the listing if a generated name
would hide a parameter. In SWF 6, this includes names that differ
only by case, such as `Register2` and `register2`.

If the active constant pool already contains `register2`, REA names
the new function register `register2_`. This keeps a loop key called
`register2` separate from a counter in slot 2. The name stays with the
register if the pool changes. If a parameter or variable also uses the
alternate name, reconstruction stops.

A store leaves the saved value on the stack.
A following read can use that name without repeating the expression.
For stores inside a loop test, the listing puts the writes and an explicit
exit check inside `while (true)` so they run on every pass.

SWF 5 and later have four global registers, numbered 0 through 3. REA tracks
a value after a store in the same action list. A startup
script can save a value in `register0` without sharing that binding with a
nested function or another script. A generated name can also be a property
on the timeline. REA skips the listing if a member access would collide
with the name or if a computed timeline key could refer to it.

A class initializer can assign its constructor to a register and a member
in one expression, such as `(_global)["Board"] = (register0 = function() {});`.
The receiver and key are evaluated before the constructor. A direct
function call such as `ASSetPropFlags(register1, null, 1);` can use a
previously saved prototype. If a guard skips the assignment, REA does
not assume the new register has a value after the guard.

The reader declines untracked reads, writes to preloaded values and name
collisions. It also stops when name-based access to a
register-only parameter could change which binding a reference uses.

SWF 7 and later can include a terminal `throw` and protected blocks.
For a `try` with a `catch` or a `finally`, the reader uses each declared
byte length to locate the next block. A handler can name its catch variable
or use a free register inside `DefineFunction2`. For example, a handler
that receives the exception in register 2 can appear as
`catch (caught2) { trace(caught2); }`. The binding is visible only inside
that catch. Register numbers run from 1 through `RegisterCount`, inclusive.
With three registers, a handler can use register 3 if it is free.
A conflict with a parameter or saved value, a read of the exception in
`finally`, an escaping jump or a constant pool change in a protected block
prevents reconstruction.

Blocks must have balanced operand stacks and consistent constant pools.
The reader stops after 32 nested blocks with `limited`. Unsupported jumps,
reserved names or deferred reads across side effects
return `unsupported`. A broken action
record or stack underflow returns `malformed`. The zero-based `offset` is
relative to the extracted bytes. Both results omit partial source and leave
the original bytes available for extraction.

### Read ActionScript 3 methods

For both ABC tag forms, inspect `format_metadata.abc`. A decoded
[ABC 46.16](https://github.com/adobe-flash/avmplus/blob/master/doc/abcFormat-46-16.txt)
block lists class names, base classes, interfaces, class and instance
initializers and script initializers. In each `classes` entry, `kind` distinguishes
a class from an interface. `base` gives the superclass. `interfaces` lists
the interfaces a class implements or an interface extends. `is_sealed`
and `is_final` preserve the declaration flags. Older records can omit
these flags and `kind`. Look at `instance_traits` and
`class_traits` for slots, constants, accessors, functions, methods and
nested classes. Method, getter and setter traits preserve `is_final` and
`is_override`. When a script declares any traits, `script_traits[i]` lists
the traits for `script_initializers[i]`. A class trait's `class_index`
points into `classes`. Scripts without traits keep their position with
an empty list. Follow `method_index` to a body, even when the method
itself has no recorded name. An unresolved name is null.
`method_count` counts all declarations. When a method has no body, look
up its `method_index` in `methods_without_bodies` for its name, parameters
and return type. This includes interface methods. These entries have no
code range or inferred source. The list is absent when all methods have
bodies and can be absent in older results.

A script initializer that exports one public class or interface can
produce a declaration such as
`final class Catalog extends Base implements NumericLabels`. The reader
checks the export, the class record and the entire instruction sequence.
It also recognizes Apache Royale ASC exports that read the script global
from scope zero and reuse a single lookup of the base class. The script
must start with an empty scope stack for that scope lookup.
Source file, line and local debug records can appear before the global
scope lookup and after the export. Byte offsets still include those
records. A file record must refer to an existing string.
Look up the class in `classes` for its members and their method indexes.
A compiler can install functions on the class before exporting it. A line
such as `static var trace:Function = AVM2.newfunction(12);` inside the
declaration identifies a public slot and its initial function. Follow
method 12 to read that body. The script may replace the function later.
When a class export continues with a lexical lookup, the listing can also
show assignments, calls and function references in order. For example,
`(Settings).label = "welcome";` after the declaration gives you a value
that may be missing from the slot record. The sequence must reach a
void return without branching or changing the scope. If any instruction
cannot be reconstructed, the reader withholds the entire listing.

A `swap` exchanges the two top values on the stack. When two calls or
getters supply those values, the listing saves their results in evaluation
order before using them in reverse order. When a value precedes a scope
search, the listing can save the value and then look up the receiver
for an immediate write to the same property. If a branch or an earlier
operand prevents a safe rewrite, the method stays unsupported.

Each entry in `methods` gives a method index and its code range in the
extracted ABC file. `parameters` lists names and declared types in register
order. `return_type` gives the result type. Missing names and unresolved
types are null. A trailing optional parameter can have a `default_value`
with the recorded `kind` byte and `index`. Its `source` shows the literal
when the reader can resolve it, including quotes around strings. The
literal `null` appears as the string `"null"`. A JSON null leaves the
value unresolved, for example when the index is zero or refers to a
namespace. Slots and constants with explicit values use the same field.
A slot with no recorded value omits it. Check the initializer for later
assignments. Older results can omit defaults.

When `argument_array` is present, the method reserves one register after
the declared parameters. With `"arguments"`, the listing uses
`arguments` for the array of all supplied arguments. With `"rest"`, it
uses `rest` for the extra arguments only. For example, a method with
one declared parameter can read `(rest)[0]` for the next argument.
If a method sets both `NEED_ARGUMENTS` and `NEED_REST`, the single
register holds `rest`. The array does not add an entry to `parameters`.
These names come from the reader. A collision with a parameter name
prevents reconstruction.
Older results can omit `argument_array`.

Inferred source labels unnamed parameters `arg1`, `arg2` and
so on. The first unconditional write to a local creates a name based on
its register number, such as `local3`. Later reads, assignments and integer
updates use the same name. A read before initialization, a first write
inside a branch or a name collision can prevent reconstruction. When
an integer update leaves the old value for an immediate return, local
write, indexed read or comparison, a temporary such as `saved22` preserves it. The
number identifies the update's byte offset in the method. For
`items[i++]`, a separate temporary holds the collection before the
increment, even when a call supplies the collection. For a comparison
such as `limit() > i++`, the listing evaluates `limit()` once before
saving and updating `i`. The branch compares the two saved values.
The same order matters with a counter stored on an object. In
`items[other.pos++]`, the listing evaluates `items` first, updates
`other.pos` once and uses the saved index for the read. The register
that supplies the index must match the one saved by the update.
A method call such as `text.charCodeAt(other.pos++)` uses the same order
when the method name is static and the old value is its only argument.

When a prefix update reloads the same register immediately, it can
stay inside an argument list. For example, `sum(i, ++i, i)` can read
`sum(i, (i = int(int(i) + 1)), i)`. The first argument sees the old
value and the other two see the new value. The explicit conversions
preserve AVM2 signed integer arithmetic. When the same register already
supplied the receiver or index of an assignment, a temporary can keep
that earlier operand across the update.

An initializer can look up a class before preparing a field's value inside
an `if`. A temporary saves that receiver while the code updates a local.
The final `initproperty` must use the same register at the end of the guard.

When a call immediately follows a copied update, the listing saves its
callee, receiver and earlier arguments before changing the register.
In `fn(value, value--)`, both arguments use the old value. The function
runs after the decrement.

An update such as `load().count++` can reuse a single receiver for the
read and the write. A temporary such as `receiver4` keeps the result of
`load()` in the branch or loop body where the call occurs. When
the loop test needs the receiver on every pass, the listing places the
lookup and exit check inside `while (true)`.

For a direct return such as `return value++`, a temporary holds the
value from before the update. In `return ++value` the increment comes
first. If the compiler converts only the copy assigned to a register,
the listing keeps that conversion out of the returned value.

The compiler can save a receiver before reading a field or save the
result of an assignment before writing it back. A `kill` instruction
retires that temporary register. A value already on the stack can still
be returned. Reading the register again or reusing its name leaves the
method unsupported. The reader also stops if a jump back to a loop test
would repeat the `kill` on the next pass.

A field or indexed update can also duplicate a value before copying it to
a fresh register. For example, a getter in `return item.n++` must run only
once. A temporary holds the original value when the copy needs an integer
conversion. The write can then use the original value and the method can
return the converted copy. This pattern requires a direct return or store
and a receiver and key that can stay on the stack without repeating work.
A conditional field assignment such as `if (empty) return value = load();`
can also reuse a local declared before the branch. The listing keeps the
lookup, call and write inside the condition. It will not introduce a new
local for the copy on only one path or overwrite a parameter.

When the target comes from a scope lookup, the listing saves it before
evaluating the right side. In `AVM2.findproperty(1)` and `AVM2.findpropstrict(1)`,
the number is the original ABC multiname index. For a chain such as
`return m = n = read()`, the listing can save both targets left to right,
evaluate the call once, then write `n` before `m`. This requires the same
temporary register on both writes.

Object literals can also use the stored value. In
`{ item: load(), key: pos++ }`, a temporary holds the result of `load()`
before the lookup and update of `pos`. The `key` field gets the old value.
The reader requires literal field names and a reload of the saved register
after the write. For `{ key: pos, item: load()[pos++] }`, the listing
saves the key and the result of `load()` before incrementing `pos`.
The indexed read uses the saved position. Dynamic and duplicate field
names stay unsupported.

`reconstruction` describes that body alone. The reader
can infer calls, property reads and writes, literal values, arithmetic,
constructors, superclass calls and returns. It preserves the order of
array elements and object fields. Object keys must be distinct string
literals and cannot be `__proto__`. For example, a call to `trace` with
a pooled string can produce `trace("hello");`. Unary integer operations
use `int(...)` casts. For binary integer operations the listing uses
`AVM2.add_i`, `AVM2.subtract_i` and `AVM2.multiply_i` as notation for the
bytecode instructions. Both operands are evaluated before the instruction
converts them to integers. For example, in `AVM2.add_i(a, f())` the call
to `f` happens before the conversion of `a`.

For property enumeration, `AVM2.hasnext(obj, pos)` returns the next index.
`AVM2.hasnext2(obj, pos)` updates both local variables and returns a Boolean.
The listing shows this operation in a branch condition, a return or a
local assignment. A Boolean conversion stays visible. For example,
`var local4 = Boolean(AVM2.hasnext2(obj, pos));` advances the iterator
before the next read of `obj` or `pos`.
`AVM2.nextname(obj, pos)` reads the current key and `AVM2.nextvalue(obj, pos)`
reads its value. A loop body can introduce a local for the current key or
value, as in `var local4 = AVM2.nextname(obj, pos);`. The assignment must
be outside any conditional arm within the loop. REA stops tracking the
new local at the loop test, which can run before the first iteration.

An XML filter such as `rows.(@key == "yes")` can compile to a loop.
`AVM2.checkfilter(rows)` checks the input. Each iteration saves the
current row, then `AVM2.pushwith(local4)` adds it to the lookup scope.
For example, `AVM2.getlex(AVM2.attribute(2, "key"))` reads the attribute
named by ABC entry 2. A child named `key` would use a different entry
and omit the `attribute` wrapper.

A matching row can produce
`AVM2.setproperty(local5, AVM2.multinameL(3, local3), local4);`.
The destination is `local5`, entry 3 supplies the namespace set,
`local3` supplies the runtime index and `local4` holds the row.
`AVM2.popscope()` restores the previous scope before the next loop test.
REA requires the write to use the saved row and the filter branches to
meet at the scope exit. It leaves the namespace choice to the runtime.

For a call through a function value, `AVM2.call(fn, receiver, value)`
preserves the receiver and argument order. `AVM2.global` denotes the global
scope. `AVM2.newfunction(11)` creates a closure over the current scope.
Look up method index 11 in the same ABC block to read its body.

A method that returns a closure can copy parameters into slots in its
activation object. For example, `var amount = arg1;` before
`return AVM2.newfunction(6);` means that the new function can read
`amount`. The slot IDs determine which names receive the values. The
listing preserves the order of the writes, even if the declaration order
differs. Source positions and debug records can appear before the activation
setup, between slot instructions and before the closure return.

A closure can start with a local value such as `var count = 0;` even if
its enclosing method takes no parameters. Signed byte, short and integer
values fit an `int` slot. Unsigned pool values fit a `uint` slot. A closure
can also start with a Boolean flag, a string prefix or a `Number` such as
`1.5`. These values fit a matching or untyped slot. Strings retain
their quotes and escapes, and negative zero stays distinct from zero.

A counter declared as `Number` can start with an integer. The listing
also shows empty arrays and objects, and an untyped value can start
as `null`. When the bytecode names a type for a null coercion, it must
match the slot's public `String`, `Object` or `Array` name exactly.

A captured calculation such as `var factor = (arg1 * 0.5);` keeps the
operand order. For `+`, `-`, `*`, `/` and `%`, both operands must be
numeric literals or parameters declared as `Number`, `int` or `uint`.
The result fits a `Number` or untyped slot.

Integer addition, subtraction and multiplication keep the explicit
operation, as in `var total = AVM2.add_i(arg1, 1);`. Their results also
fit an `int` slot. Every slot needs a unique public name and a single
compatible write.

The listing also shows numeric and Boolean conversions, unary operators
and type checks. A named reference such as `String` or `model.Item` can
appear after `is` or `as`. When the type comes from a parameter or local
variable, `AVM2.istypelate(value, type)` and `AVM2.astypelate(value, type)`
preserve the runtime lookup without guessing which class it selects.
If a parameter hides the type name or the printed conversion function,
the reader stops at that instruction.

Fields and method signatures retain the qualified Vector type from the
ABC pool, including nested elements and a wildcard such as
`__AS3__.vec.Vector.<*>`. The reader follows both earlier and later
references. An ambiguous element or an unknown generic base leaves
the type unresolved. A cycle or an invalid pool index makes the block
malformed. You can still extract the original bytes.

Type tests, casts and coercions can use these same static types. For
a runtime application of one type argument, the listing keeps the
operation explicit. For example,
`AVM2.applytype(__AS3__.vec.Vector, int)` applies the argument before
the constructor runs. The reader leaves the runtime result unknown.

On XML, `data.item` looks for direct children. A descendant search such
as `data..item` also includes matches below those children. For the same
name in pool entry 1, compare `AVM2.getproperty(data, 1, "item")` with
`AVM2.getdescendants(data, 1, "item")`. Each search in `data..section..item`
keeps its own pool index.

For a named XML attribute, `AVM2.getproperty(data, AVM2.attribute(2, "id"))`
reads `data.@id`. A descendant search such as `data..@id` uses
`AVM2.getdescendants(data, AVM2.attribute(2, "id"))`. The number identifies
the original `QNameA` or `MultinameA` entry, including its namespace or
namespace set. The attribute name alone cannot identify that entry.

A static name with exactly one package namespace in its lookup set can
identify a type, member or class. For a read on an explicit receiver with
several possible namespaces, the listing can show
`AVM2.getproperty(value, 1, "label")`. The number is the original ABC
multiname index and the string is the local name. The listing leaves the
selected namespace, type names and direct `getlex` lookups unresolved.

An explicit namespace can distinguish two methods with the same local
name. For example, `AVM2.callproperty(map, AVM2.qname(1, "haxe:IMap", "get"), key)`
calls the method named by ABC pool entry 1. The two strings retain the
namespace URI and local name, even if either contains a dot. The URI
does not identify a package or establish the type of `map`.

For a private name, `AVM2.getlex(AVM2.privateName(2, 3, "_amount"))`
looks up multiname 2 with private namespace 3 and local name `_amount`.
The namespace index matters because two private namespaces in one ABC
block can have the same URI. Compare these indexes within that block.

When the receiver comes from a scope search, both operations must use
the same multiname index. For example,
`AVM2.callproperty(AVM2.findpropstrict(1), 1, "Number", value)` keeps
the strict lookup visible. The name alone cannot establish that the
call used the built-in conversion. A non-strict lookup uses
`AVM2.findproperty(1)`.

The same notation keeps the original operation on that receiver. For
example, `AVM2.callproperty(value, 1, "paint", 1, 2)` passes two arguments,
and `AVM2.setproperty(value, 1, "label", "ok")` writes a value. The other
operations are `callpropvoid`, `constructprop`, `initproperty` and
`deleteproperty`. A parameter or local binding named `AVM2` prevents the
reader from using this notation.

Class slot reads and writes use `AVM2.getslot(value, 1)` and
`AVM2.setslot(value, 1, nextvalue)`. The slot number is the non-zero
index stored in the instruction and matches the trait `slot_id`.
The write keeps the receiver before the stored value.

A package reference can retain its full name. For example, a
method that looks up `flash.Lib` and calls its public `trace` method can
produce `(flash.Lib).trace("hello");`. A public member with a reserved
name uses brackets, as in `(items)["each"](callback);` or
`new (items)["class"]();`. This requires an
explicit receiver and the empty package namespace. A dot inside a single
name never creates a package path. Calls in the built-in AS3 namespace retain their
qualifier, as in `(text).AS3::toUpperCase()`. A parameter that shadows the
package or qualifier can prevent reconstruction.

A method can set the default XML namespace with a string from the constant
pool (`dxns`) or a value from the stack (`dxnslate`). For example, the
listing can show `default xml namespace = "urn:catalog";` or
`default xml namespace = arg1;`. Both instructions require the method's
`SET_DXNS` flag. A missing flag marks that body as malformed. The flag
itself consumes no extra bytes in the method signature.

The reader follows forward boolean and comparison branches, paired jumps
around an alternate arm and back edges to the start of a condition.
If an alternate arm contains only debug positions, the listing omits
`else {}` and keeps the next shared statement after the condition.
It can also recover a `while` loop that begins with a jump to the test
below the body. The conditional branch must jump back to the label
immediately after that initial jump. Either arm of an `if`/`else` can
contain such a loop. Its test and the complete branch back to the label
must fit inside the same arm. Inside the loop, forward branches can form
nested conditions, alternatives and conditional expressions.
A guarded jump to the test appears as `continue`. A jump out of the
body appears as `break` only when all such jumps reach the instruction
immediately after the branch back to the body. A conditional jump
straight to that exit keeps the condition on the `break`. A guarded
jump can have debug records before the next statement. Other branches
in the body must finish by the start of the test. The test itself can contain
choices, including a short-circuit call such as
`while (ready ? check() : false)`. These paths must each supply one
value and rejoin before the branch back to the body. A nested loop
must finish before its enclosing test and stay within its conditional
arm. A jump between loop bodies prevents reconstruction. More than
32 nested loops return `limited`.
If the initial jump skips only the label, the first iteration begins
before the test. When the loop has statements, the listing shows
`do { ... } while (condition);` so those statements run at least once.
A guarded `break` in that body skips the test. Its target must follow the
conditional branch back to this loop's label, even when another jump
separates the two arms of an `if`/`else`.

For a branch that jumps when `x >= 5` is false, the fallthrough arm reads
`if ((x >= 5))`. Keeping the original comparison preserves its behavior
when either operand is `NaN`.

A test such as `while (++i < limit)` updates the counter even on the
last comparison. When the test reloads the same integer register right
after updating it, the listing keeps the assignment inside the condition.
A test can start with debug records. A `continue` still targets the
original start of the test, before those records.

Apache Royale can place strict comparisons after the case bodies.
REA follows a table that tests one register against distinct numbers
or strings in case order. Numeric labels can be signed bytes, signed
shorts, integers, unsigned integers or finite doubles. Two encodings
of the same number count as a duplicate label.
The table can jump to a default label
or fall through to the shared exit. Without a default, the last case
must jump directly over the table to that exit. Strict comparisons
keep the number 10 separate from the string `"10"`. REA reads at most
4,096 case values per table. Each case must reach the next label or
break to the same exit. Adjacent labels such as `case 50` and `case 60`
can share a body.

For sparse case values, Haxe can emit a chain of comparisons instead
of a switch table. A matching arm can leave the loop or continue to
its test. If a second jump follows that exit, it must reach the same
join as the preceding arm.

Some compilers turn a group of string case labels into equality tests
that jump to one body. If the last comparison skips that body on a
mismatch, the listing joins the tests with `||` in their original order.
The first match skips the remaining tests. Each test must leave an
empty stack, with no statements between comparisons.

A pair of branches that each leave one value can form a conditional
expression, such as `trace((flag ? "ok" : "no"));`. Neither arm may emit
statements or replace an earlier operand, such as the receiver of a call.
The listing can also keep a boolean default when only one path replaces
it, as in `flag ? Boolean(x) : false`. When this expression controls a
loop, the back edge must reach the start of the full test or its label.
A jump into either arm leaves the loop unsupported.
Statement branches must balance the operand stack. Both forms leave the
scope stack alone.

A `return` or `throw` at the end of an arm stays inside the condition.
Inside a loop with a trailing test, the exit must end a condition in the
body. The other path can continue through the body or reach the next
test. A compiler may leave one unreachable jump after the exit. REA
skips that jump only if it ends the arm and targets the start of this
loop’s test. Outside the loop, the reader can skip an unreachable
jump ending that arm when it leads to the end of an enclosing arm, a final
void return or the method end. A jump can also reach the enclosing arm's
own exit jump when that jump follows another return or throw.

In a chain of top-level guards, several exits can point to the same
default expression. The reader accepts that destination only when it
matches the end of a later guard that returns or throws. A final jump
with zero displacement must confirm that same boundary. Conflicting
targets or a jump into a guard leave the method opaque.

A single `returnvoid` immediately after the method's final `returnvalue`
or `throw` adds no statement to the listing.
A property deletion such as `return delete (items)[key];` keeps its
Boolean result. A discarded call or deletion still appears as a statement.
Other discarded expressions appear as `void (expression);` to preserve
observable effects such as a getter call.
More than 32 nested branches return `limited`.

For indexed reads, writes and calls such as `(items)[key](value)`, bracket
notation means the runtime name uses the single public namespace. A read
that searches several namespaces keeps the pool index and key together,
as in `AVM2.getproperty(items, AVM2.multinameL(3, key))`. A computed XML
attribute uses `AVM2.multinameLA(4, key)` instead. On a read, the enclosing
`getproperty` or `getdescendants` tells you where the search starts.

For a write such as `row.@[key] = value`, the listing shows
`AVM2.setproperty(row, AVM2.multinameLA(4, key), value)`. It evaluates
the receiver, key and replacement in that order. A deletion such as
`delete row.@id` uses `AVM2.deleteproperty(row, AVM2.attribute(2, "id"))`.
Its Boolean result can appear in a condition or a return value.

For `RTQName`, a literal `pushnamespace` can supply the public or built-in
AS3 namespace. For `RTQNameL`, the key also comes from the stack and the
namespace must be public. Computed namespaces, unstructured jumps and
exception handlers can leave a method unsupported.

A single catch-all range can produce a `try` and `catch` when each path
ends in a value return or a throw. A rethrow such as `throw caught3;` stays
inside the handler. The reader labels the caught value by its register, as in
`catch (caught3:*)`. The reader checks the protected byte range, scope setup
and handler entry. Both paths retain the original method table and the
scope available after setup. After a return or throw, a redundant jump may point
to the final void return or to the fallback after scope restoration.
For a typed handler such as `catch (caught3:RangeError)`, the exception
table must name a unique public type. The activation setup and the
handler must refer to that same type when they prepare and store the
caught value. The reader keeps the package name where present. If a
handler overwrites a typed catch register, the new value may have a
different type. The reader leaves that handler opaque. A hidden
type name or multiple handlers can prevent reconstruction. A compiler can
also record an empty `try` as a range that protects no bytes. That method
reports `unsupported`, and the rest of the block stays readable.

For a handler built with `newcatch`, the ABC exception table can supply
both the original binding and a public exception type. For example, a
listing can show `catch (problem:*) { return problem; }` or
`catch (problem:events.Issue) { throw problem; }`. The binding cannot hide
the type or its package. The reader checks that the handler
stores the exception in the first slot of the catch object, then reads that
slot from the same scope. It also checks the scope cleanup and the register
that held the object. A private or ambiguous name, a different slot or an
unverified jump leaves the handler unsupported.

A compiler may copy parameters into the activation object before `try`.
When each parameter has one matching slot, the listing uses the parameter
name or its `arg1`, `arg2`, … label in either arm. The slot can be untyped
or refer to the same unique public type entry as the parameter. Its ID
determines the parameter position even if the traits appear in another
order. The first slot of the catch object still refers to the exception.
A write to a copied register or slot leaves the method unsupported.

If the protected range falls through, the jump over the handler identifies
where the paths meet. Instructions between the catch register assignment
and that destination belong to the handler. The handler can be empty,
update an initialized local, call a function, return early or rethrow.
REA prints the shared statements once, outside the protected range. In this
example, the return can run even if the call throws a matching error.

```actionscript
try {
  void (AVM2.call(arg1, AVM2.global));
} catch (caught3:Error) {}
return 11;
```

A jump into the scope setup or the middle of an instruction prevents
this reconstruction. The operand stack must be empty where the paths
meet. The shared statements cannot read the catch binding.

When the protected code always returns, the compiler can still emit a jump
over the catch setup. If only debug records separate the catch binding
from the jump target, a return there stays inside `catch` and can read the
caught value.

A protected return can also have a fallback after the handler. When the
handler sets a variable and falls through, the listing shows the assignment
inside the catch and the fallback after it. Only the error path reaches
that fallback. A jump into the operand of a handler instruction prevents
reconstruction.

The handler's assignment identifies the catch register. Its matching null
initializer can appear before, between or after other local initializers.
Debug records can separate these initializers or appear between scope
restoration and the catch conversion. Each record must end within the
same region. The reader decodes these initializers before looking for a conditional
return. A type or register number inside an initializer cannot introduce
a branch. A missing or repeated catch initializer keeps the method opaque. Both
paths can refer to the remaining locals in their original order. For example, `var local4 = null;`
before `try` and `local4 = caught3;` inside `catch` name the same register.
The reader accepts signed bytes and shorts, booleans, `NaN` and null
initializers with a matching conversion. For example, Apache Royale can
encode `-32768` as a five-byte `pushshort` operand. REA reads both that
sign-extended form and the shorter encoding in expressions, closures and
catch initializers. A local can also start with a public property
read followed by a coercion, or an integer calculation on a known register
and a signed byte. The calculation must use `add_i`, `subtract_i` or
`multiply_i` followed by conversion to `int`. The listing keeps these
expressions before `try` so a property read that throws stays outside
the protected range. Neither path can introduce a new local register.

A loop can contain a protected block. The initial jump must skip the
entire `try` and its handler. Both paths must rejoin in the loop body
or at its test, outside any unfinished condition.

Calls and completed conditions can precede a protected block.
For a catch-all handler with a separate body, REA keeps that setup
outside `try`. An exception from a preceding call still escapes the
handler. Both paths can update existing locals, and only the handler
can read the exception register. When an update inside either path needs
the old value, REA can save it in a temporary such as `saved16`. The name
must be free across the setup, both paths and the following statements.
If REA cannot check the whole scope, it leaves that method opaque.

A condition can guard a single protected return, including inside a loop.
The branch and the jump over the handler must lead to the same next
instruction. Debug records can sit between the guard and the protected
range, or between the handler's assignment and the join.
If the catch-all handler only restores the scope and saves
the exception, the listing shows both the catch binding and the original
local. For example, `local3 = caught3;` keeps the value visible to code
after the condition. When the condition is false, the local keeps its
earlier value. Some compilers also push and discard a null value in
the handler. The listing preserves that sequence as `void (null);`.

A closure in the handler could capture the generated catch binding.
With initialized locals, a closure on either path could capture one of
their names. In these cases, the reader checks the referenced method after
reading all bodies. If the method reads the outer scope, creates another
closure or cannot be reconstructed, the surrounding method stays opaque.
The listing never runs the protected code.

The failure offset inside a method is relative to `code_offset`. A failure
for the block itself uses an offset from the start of the ABC file.
An unsupported version, incomplete structure or exhausted allowance still
leaves the original ABC available.

The instructions `coerce_b`, `coerce_i`, `coerce_d` and `coerce_u` print as
`Boolean(value)`, `int(value)`, `Number(value)` and `uint(value)`, just like
their corresponding conversions. This also applies to an integer
conversion after a counter update or before a `try` block.

A `Number` increment or decrement keeps the numeric conversion visible.
For example, `inclocal` can print as `value = (Number(value) + 1);`.
The integer variant `inclocal_i` still prints as
`value = int(int(value) + 1);`.

A string conversion prints as `String(value)`. An object conversion prints
as `AVM2.convert_o(value)`. It throws for `null` or `undefined` and leaves
other values unchanged.

In an XML literal, `AVM2.esc_xelem(value)` escapes element content and
`AVM2.esc_xattr(value)` escapes an attribute value. Before an XML filter,
`AVM2.checkfilter(rows)` keeps the input if it is an `XML` or `XMLList`
and throws a `TypeError` otherwise. These helpers describe the bytecode.
REA does not evaluate the XML or run the filter.

A coercion to a string or object maps both `null` and `undefined` to `null`.
The listing keeps
`AVM2.coerce_s(value)` or `AVM2.coerce_o(value)` as pseudocode when that
distinction matters. A known string, such as `"hello " + name`, passes
through either coercion unchanged. For other named types, a listing such
as `AVM2.coerce(value, model.Item)` records the bytecode operation. A failed
type check can throw, so replacing it with `value as model.Item` would change
the behavior.

A compiler can place file, line or local debug records before the first
case or between a return and the next case. REA checks each record up to
the case target. A target inside a record is malformed.

A `lookupswitch` can produce a `switch` when an arm returns, throws,
falls through or jumps to a shared exit after the last arm. A jump appears as
`break` only at the end of an arm with an empty operand stack. The reader
continues at that instruction once, so a fallback return or a shared
call stays outside the switch. The last arm can end there after a
statement without a jump if its operand stack is empty. Earlier arms can
fall through to the next label after a statement when the stack is empty
and all branches within the arm have closed. An arm can contain
a condition or a conditional expression when its branches rejoin inside
that arm, before the next label or shared exit. In the last arm, a guard
can also end at a shared exit, including the final void return, when
an earlier `break` proves its target. REA ignores a redundant jump after
a guarded return or throw if the jump lands immediately at that exit.
A conditional return or throw stays inside its guard. Any jump skipped after that
exit must lead to a verified join. If a skipped jump leads to a shared
continuation, a reachable break must confirm the target, even in a later arm.
In nested switches, a skipped jump can also land on the enclosing arm's
own verified jump immediately before the next label. The final inner case
can end at that jump when an earlier outer `break` proves the destination.
A label that points directly at the jump has an empty body.
Labels that share a target share one body. A table with more than 4,096
cases returns `limited`. An arm may end in another switch if every path
through the inner table returns or throws. An inner `break` resumes the
enclosing arm at a shared continuation. Inner labels must stay strictly
inside the enclosing arm. The final cases of two nested switches can
resume at the same instruction when earlier cases in both switches jump
to it. More than 32 nested switches returns `limited`.

A switch table can appear inside an `if` branch or a comparison in a
sparse switch. Its labels must stay inside that branch. Haxe can leave
two jumps in the bytecode. One follows a return in an earlier case.
The other skips the `else` branch. When the first targets the second
and the last case ends there, REA keeps the `else` outside the switch.

If the switch and the branch end at the same instruction, the listing
closes the switch first and shows the shared code once. That includes a
shared final `returnvoid`. If every case returns or throws, the listing
resumes at the branch end only if the last case ends there. A jump left
after a return can confirm that boundary but cannot set it.
A condition inside a case can also guard a second switch. Its last
label and exit must fit inside the condition. The outer case can then
continue with statements that run whether the condition holds or not.
When the last case ends in another condition, REA can close both
conditions at one instruction if an earlier jump after a return points
there too. A jump after a return alone does not establish the exit.

A loop body can end in a switch. When the cases jump to the loop test,
`break` ends the switch. A `continue` before the switch skips all the cases.
Every label must precede the test and the switch must close by that point.
A guard or nested case that jumps directly to the test can use `continue`
to skip the statements between the switch and the test. A final case can
do this when an earlier case identifies the next instruction as the switch
exit. The listing resumes the enclosing case there.
A guard inside a case can choose between `continue` and a labeled
`break`. The jump between the two branches must skip exactly the other
jump and any debug records that precede it.

If a jump leaves the loop as well as the switch, the listing names
the loop. For example, `break loop4;` exits the loop whose bytecode
label is at offset 4. A plain `break;` in the same case exits only the
switch. The reader checks that the loop's conditional back edge ends
exactly at the labeled break's target.
A case can have a loop of its own. The loop body and test must both fit
before the next case or shared exit, and the test must branch back to
the loop's label.

### Reconstruction limits

Across a movie, the reader gives reconstruction a separate allowance equal
to `symbol_bytes`, charging input blocks, ABC metadata, property name lookups and generated expression and
statement text. If it runs out, look for `limited`. Increase
`artifact_limits.swf.symbol_bytes` within the documented range and retry.
Reconstruction never executes a script.

### Extract embedded images

Early movies can share one set of JPEG tables. For
[`DefineBits`](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=139),
REA joins each image to the movie's single `JPEGTables` record.
`conversion: "jpeg"` identifies the assembled file. It has no physical
`source_location`. The normalized offset points to the image's start
marker in the movie. The media allowance counts the full size of every
assembled JPEG, including the reused tables. Missing, duplicate or
invalid tables leave the image tag payload in `.bin`. Every 8-bit or 16-bit
[quantization value](https://www.w3.org/Graphics/JPEG/itu-t81.pdf#page=44)
must be nonzero. A
[Huffman table](https://www.w3.org/Graphics/JPEG/itu-t81.pdf#page=54)
must leave the all-ones code unused at every length.

Each top-level [`DefineBitsJPEG2`](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=140)
tag gets an occurrence such as `images/1.jpeg` in definition order.
SWF 8 and later can also carry PNG or GIF89a data here. Select the
occurrence by its `occurrence_id` to save the encoded bytes directly.
REA checks the image header, dimensions and end marker without decoding
the pixels. This does not establish that every scan or frame is intact.

For `conversion: "embedded"`, the payload starts at the image signature.
A JPEG can have a stray end and start marker pair before the real start.
REA skips that pair. The pair can also sit inside the JPEG, between its
tables and its frame header, where most image viewers stop reading. REA
leaves those four bytes out of the saved image, records their position in
`normalized_removed_markers_offset` and reports no `source_location`. The
assembled JPEG counts toward the shared media allowance before any opacity
mask. If it does not fit, the whole tag payload stays in a `.bin` file with
`conversion: "limited"` and `conversion_limits`. Skipping a leading pair
alone needs no copy. An uncompressed movie can still report a direct
`source_location` for those bytes.

The minimum movie versions are SWF 2 for `DefineBitsJPEG2`, SWF 3 for
`DefineBitsJPEG3` and SWF 10 for `DefineBitsJPEG4`. In an older movie,
a complete image tag stays in one file such as `images/1.bin` with
`conversion: "unsupported"`. It includes the character ID and any
opacity data. A missing image payload still reports `malformed`.

An unrecognized format or invalid header
leaves the complete tag payload in a `.bin` file with `conversion` set to
`unsupported` or `malformed`. At matching paths, artifact comparison
checks the tag code, character ID, bitmap format and any JPEG4 deblocking
setting. It ignores the offset. For separate opacity data, it also checks dimensions.

[`DefineBitsJPEG3`](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=141)
and [`DefineBitsJPEG4`](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=145)
may store opacity separately from the JPEG. Select both `images/1.jpeg`
and `images/1.alpha.zlib` to preserve the two parts. The alpha occurrence
contains the original compressed bytes. Its declared dimensions come from
the JPEG. A valid stream expands to one opacity byte per pixel, in row order.
Use the matching `images/1.alpha.png` as a grayscale mask. Black means
transparent and white means opaque. REA keeps the original `.alpha.zlib`
even when it cannot generate a mask. The PNG has no physical
`source_location`. Its normalized offset points to the compressed plane.

The `encoding` field distinguishes `png` from `zlib`. If the compressed stream is
incomplete, has trailing data or produces the wrong pixel count, the
original reports `conversion: "malformed"`. The inflated plane, unfiltered
PNG rows and encoded file count against the movie's shared media
allowance. If the next step would exceed it, `conversion: "limited"` and
`conversion_limits` explain which limits to raise. Compression stops at
the remaining allowance. In that case, `required_at_least` is a lower
bound because the complete PNG size is still unknown.

The image's `deblock_raw` preserves the JPEG4 filter setting. Divide it by
256 for the fixed-point value. REA does not apply this filter. A split
outside the tag or an extra alpha plane on a PNG or GIF leaves the full
tag payload available as `.bin`. The filter setting remains available on a
rejected image if both bytes are present.

For [`DefineBitsLossless`](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=142)
and [`DefineBitsLossless2`](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=144),
`bitmap_format: 5` gives one four-byte record per pixel. With
`bitmap_format: 3`, each pixel selects one of up to 256 palette entries.
REA skips padding at the end of each row and keeps the original tag
if a pixel refers outside the palette. The older `DefineBitsLossless`
also supports `bitmap_format: 4` (RGB555). REA scales each five-bit
channel to the nearest eight-bit value and omits row padding. Flash
Professional sets the reserved byte of each opaque 24-bit pixel to 255
where the specification asks for zero. REA ignores the reserved bits in
both opaque formats.

All three formats produce an RGB or RGBA PNG in the same definition
order as embedded images. For RGBA pixels, REA reverses
premultiplication and rounds to the nearest
channel value. A fully transparent pixel becomes transparent black.

A generated PNG reports `conversion: "png"` and no physical
`source_location`. Its normalized payload offset points to the compressed
pixels. The same byte limits apply as for opacity masks. An invalid
pixel, unsupported format or exhausted limit leaves the complete tag
payload in `.bin`.

### Extract vector shapes

At matching paths, artifact comparison checks the tag code and character
ID. It ignores the shape’s offset. An unreadable ID stays unknown,
even when both shapes are missing one.

Each top-level `DefineShape`, `DefineShape2`, `DefineShape3` or
`DefineShape4` tag has an occurrence in definition order. If REA can
convert the first shape, select `shapes/1.svg` by its `occurrence_id`.
Its `character_id` identifies the symbol inside the movie.

The SVG represents the shape in its local coordinate system. The view box
uses [SWF twips](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=14)
and its size uses 20 twips per logical pixel. Straight and quadratic edges,
solid fills, alpha and winding rules are supported. `DefineShape4` strokes
can use round, flat or square caps, round, bevel or miter joins, and
solid or gradient paint. Matching endpoints can stay open. A stroke
with scaling disabled on both axes uses a fixed width in pixels.
Different caps at opposite ends, pixel hinting and scaling on just one
axis require the raw shape.

A new [style table](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=129)
starts a drawing layer. REA draws each layer's fills before its strokes.
A fill in a later layer can cover a stroke in an earlier one.

For linear and radial gradients, REA maps the
[gradient square](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=136)
through the shape's matrix. `DefineShape4` can also specify a focal point,
repeat or reflect the gradient, and interpolate in linear RGB. The SVG
viewer determines the final color interpolation.
The SVG omits placement, animation and effects. Its `source_location` is
null. The normalized offsets refer to the original tag and its payload.

For a shape that needs another paint style, has incomplete geometry or
exceeds a limit, extract `shapes/1.bin` instead. It contains the complete
tag payload, starting with the character ID. The `conversion` field reports
`unsupported`, `malformed` or `limited` respectively. Styles and records
share a separate `tag_count` allowance across shapes. SVGs share the media
allowance with WAVs, joined MP3 streams, opacity masks and lossless images.

For a limited shape, `conversion_limits` lists each control that blocked
the next operation. Each entry gives its `parameter`, the `effective`
maximum and the `required_at_least` value for that operation. Increase the
listed fields in `artifact_limits` and rerun inspection. The full shape
may need more room. The byte counts include earlier media, and the
expansion count also includes the decoded body of a compressed movie.

For `DefineMorphShape` (46) and `DefineMorphShape2` (84), extract the
two endpoints separately. For example, `morphs/1.start.svg` and
`morphs/1.end.svg` show the first morph at ratios 0 and 65535. Both
carry the same character ID. Check `morph_endpoint` to tell them apart.
REA applies the shared style changes to each endpoint's geometry and
uses its own bounds, line widths and colors. Each SVG keeps its endpoint's
matrix, stop positions and colors for [linear and radial gradients](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=151).
Both tags support gradient fills. Tag 84 also supports gradient strokes.
Each endpoint keeps the spread method (pad, reflect or repeat) and the
color interpolation (sRGB or linear RGB). REA reads up to eight paired
stops. A reserved mode keeps the original payload as `malformed`.
REA does not interpolate intermediate frames.

If either endpoint cannot be converted, `morphs/1.bin` holds the complete
tag payload. Morph numbering is independent of the static shapes above.
Both endpoints count toward the same work and output limits as static shapes.

### Extract event sounds

A `DefineSound` tag (14) has one occurrence named by its character ID.
Use its `occurrence_id` with the extraction command above. For example,
`audio/42.mp3` contains the stored MP3 frames. The two-byte signed
`seek_samples` count belongs to the SWF header for that sound and appears
in `format_metadata`.

For 8-bit PCM or little-endian 16-bit PCM, `audio/42.wav` wraps the
original samples in a WAV header. `wave_rate_hz` gives the rate in that
header. The normalized payload offset still points to the samples in the
movie. The generated file has no physical `source_location`.

For [Flash ADPCM](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=187),
REA decodes 2- to 5-bit codes into signed 16-bit WAV samples. Stereo
channels have independent predictors. Each packet starts with a fresh
sample and step index. If the packet size does not match the declared
sample count or the sound does not declare 16-bit samples, the original
encoded data stays available as a `.bin` file.

Native-endian 16-bit PCM, a mismatched sample count and other codecs keep
their original sound data in `audio/42.bin`. The same fallback applies
when generating a WAV would exceed the movie's shared media allowance.
That allowance is the smaller of `movie_bytes` and the `expanded_bytes`
remaining after decompressing the movie.
When the WAV would exceed that allowance, `conversion_limits` on the
original sound lists each blocking parameter, its effective value and
the minimum needed for this sound, including earlier conversions and WAV
padding. Raise the listed values within the supported range and inspect
again. Defined codecs without a converter and mismatched sample counts
keep their raw data without a limit warning. REA rejects a movie with a
reserved event sound format (7–10 or 12–15) and reports the format number.

`sound_format`, `rate_code`, `sample_bits`, `channels` and `sample_count`
describe the [SWF declaration](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=180).
Artifact comparison checks these fields and `seek_samples` at matching
logical paths. A codec may ignore some of these fields. REA does not
validate individual MP3 frames or apply playback effects. Only stored
media in an uncompressed FWS movie gets a physical `source_location`.

### Extract streaming audio

For a combined file, artifact comparison checks the header code, sprite ID,
format, rate code, sample size, channels, samples per block, latency, first
and last frames, block count and total sample count.

For each block, artifact comparison checks the header code, sprite ID,
frame, format, rate code, sample size, channels, samples per block,
latency, sample count and seek count. Offsets can differ.

For Flash ADPCM, REA starts each block with its own channel predictors
and decodes the blocks into one 16-bit WAV. The header gives an average
sample count. Padding at the end of a block can make several counts fit.
If a block is incomplete or its length does not identify a single count,
REA keeps all original blocks and omits the combined WAV.

For 8-bit or little-endian 16-bit PCM, `audio/streams/1.wav` combines the
blocks in order when each contains whole sample frames. REA counts the
stored frames to set `sample_count`. The file uses the same WAV rates and
shared media allowance as event sounds. Native-endian 16-bit PCM, partial
sample frames and empty streams stay as blocks.

For MP3, `audio/streams/1.mp3` contains the stream's stored frames in order.
The file omits SWF block headers. It does not apply seek counts, insert
silence for missing blocks or mix sprite audio. Its `source_location` is
null. A short MP3 prefix, duplicate block in a frame or empty stream
prevents assembly. The reader still exposes the blocks it kept.

If a combined file exceeds the shared media allowance, check
`conversion_limits` on its first block for the minimum needed. Individual
blocks remain available. Event sounds use the allowance first, followed
by combined streams in header order, images in tag order and then
shapes.

Select `audio/streams/1/3.bin` to extract the first stream's block for
frame 3. The first number counts readable
`SoundStreamHead` and `SoundStreamHead2` tags in definition order across all
timelines, starting at 1. A sprite has
its own stream and frame count. Check `sprite_id` for the sprite's
character ID. A null value identifies the main timeline.

Each entry contains the [stored codec data](https://open-flash.github.io/mirrors/swf-spec-19.pdf#page=185)
from one `SoundStreamBlock`. MP3 entries exclude the four bytes for
`sample_count` and signed `seek_samples`. Read those fields in the block's
`format_metadata`. The stream header declares an average `samples_per_block`
and, for MP3, a signed `latency_seek`. A block may contain zero samples.

If an MP3 block has fewer than four bytes, REA keeps the entire block.
Missing counts are null and artifact comparison marks those fields as
unreadable.

A header with an invalid length, nonzero reserved bits or a reserved compression
format (7–10 or 12–15) ends the previous stream. So does a `SoundStreamHead2`
tag that declares 5.5 kHz for MP3 data.
The playback rate is advisory and can differ from the data rate.
The limitation names the reason. REA skips blocks
without a readable header on their timeline and keeps only the first block
per frame in each stream. These cases mark coverage as `unknown` and leave
later entries available when the tag boundaries are intact.

### Extract binary data

Each top-level `DefineBinaryData` payload has its own occurrence, with its
character ID, matching `SymbolClass` names and normalized offsets. Logical
paths use the character ID. Artifact comparison compares SymbolClass names
at matching logical paths.

When the entire payload is an [AMF packet](https://ossrs.io/lts/en-us/assets/files/amf0_spec_121207-ac97fd4db9408706cd816b681ca3918c.pdf)
with at least one message, `format_metadata.amf` lists its headers and messages.
Each body has its own `values` array in wire order. A child points to its
parent by zero-based index and has a property name or array position in
`key`. A reference points to another entry in the same array. This keeps
repeated keys and cycles intact. A typed object carries its class name and
a date carries milliseconds since the Unix epoch. Negative zero and
non-finite numbers use strings.

Packet versions 0 and 3 use AMF0 framing. An AVM+ marker switches a
value to [AMF3](https://ossrs.net/lts/en-us/assets/files/amf3_spec_121207-5ec039969edc9d9b7cd53607ec3253d9.pdf).
These values have `encoding` 3. The reader handles signed 29-bit integers,
dense and associative arrays, sealed and dynamic objects, dates, XML,
and string, trait and object references. A `byte-array` value is hexadecimal.
An externalizable class needs an application-specific decoder. The reader
omits the preview when it encounters one.

[AMF3 vectors and dictionaries](https://rtmp.veriskope.com/pdf/amf3-file-format-spec.pdf#page=12)
store their element or pair count in `value`. A vector keeps its `fixed`
flag. An object vector also keeps the declared `type_name`. A dictionary
keeps its `weak_keys` flag. To read dictionary pair zero, select its direct
children with `key` 0 and 1. Each subsequent pair uses the next two
positions. Keys can themselves be objects or references.

REA only reads packet data. It never visits a target URI or interprets XML.
A packet can contain up to 4,096 values with up to 32 levels below the
root. Packets and their combined JSON previews must fit a separate
`symbol_bytes` allowance for the movie. If a packet is unsupported,
incomplete or too large, the occurrence still contains the original bytes
and omits `amf`.

The `.swf` suffix requires all three signature bytes. A two-byte prefix
can still identify a truncated SWF when inspected separately. For example,
a movie containing these two payloads can have complete inventory coverage.

| Payload bytes | Logical path        | `format_metadata.nested_swf_signature` |
| ------------- | ------------------- | -------------------------------------- |
| `FW`          | `binary-data/1.bin` | `null`                                 |
| `FWS`         | `binary-data/2.swf` | `"FWS"`                                |

After extraction, `inspect-artifact` reports both files as truncated SWF
headers with eight bytes required. The same distinction applies to
`CW` and `CWS`, and to `ZW` and `ZWS`. If you are looking for incomplete
movies, include short `.bin` members in your search.

Equal payloads with different character IDs can share a digest and still
have distinct paths such as `binary-data/7.bin` and `binary-data/8.bin`.
Reusing ID 7 in a second top-level `DefineBinaryData` tag makes the whole
inventory fail as malformed, even if the payloads match. For this error,
check each tag's six-byte header inside the tag body. The first two bytes
must give a nonzero little-endian ID unique among these tags, and the
remaining four reserved bytes must be zero.

Reusing an ID in `SymbolClass` has a different effect. Suppose one
`DefineBinaryData` tag declares ID 7 and stores the text `data`. A
`SymbolClass` tag before it associates ID 7 with `First`, and another
after it associates ID 7 with `Other`. Look for one occurrence at
`binary-data/7.bin` with `format_metadata.symbol_names` equal to
`["First", "Other"]`.

Both tags count toward `artifact_limits.swf.symbol_bytes`. Each payload
uses two bytes for the count, two for the ID and six for the name and
its terminating NUL. This example requires 20 bytes even though the
names contain only ten letters.

The inventory retains the SHA-256 of the original file and a separate
`normalized_sha256` of its FWS representation. Equivalent FWS, CWS and ZWS files
share the normalized digest. Normalized offsets include the eight-byte
header. Only FWS payloads also have a physical `source_location` in the
original file. Extraction writes the payload bytes as held in the tag,
independent of the outer container's compression.

An FWS or CWS file can have bytes after the movie, such as data appended by
another program. An FWS movie ends at its declared length, and a CWS movie ends
with its zlib stream. The inventory still lists the movie's payloads. A
limitation gives the number of extra bytes and their offset, and coverage is
unknown. A ZWS file with extra bytes is refused.

## Follow a character ID into an embedded movie

Character IDs are local to each movie. Suppose the outer movie lists
`binary-data/7.swf`. Its inventory can be complete without listing the
embedded movie's own payloads. Set `outer_id` to the occurrence ID for
that path and extract it into a fresh directory.

```sh
rea extract-artifact ./movie.swf --occurrence-id "$outer_id" --output-root "$PWD/selected-swf" --json
rea inspect-artifact ./selected-swf/binary-data/7.swf --detail complete --json
```

The second inventory can list `binary-data/7.bin`. Both movies use ID 7
without a duplicate in either movie. Set `inner_id` to the occurrence ID
from the second inventory and use the extracted movie as the input.

```sh
rea extract-artifact ./selected-swf/binary-data/7.swf --occurrence-id "$inner_id" --output-root "$PWD/inner" --json
```

The payload is now at `./inner/binary-data/7.bin`.

## Preview a trusted movie with Ruffle

**This runs the movie's ActionScript.** Only use a local movie you trust and
have permission to run. For an unfamiliar file, stay with the inspection
and extraction steps above. The preview is a separate script in the REA
checkout. Neither the installed CLI nor MCP starts it.

Use a trusted local Chromium executable and an unpacked copy of
[@ruffle-rs/ruffle 0.8.0](https://www.npmjs.com/package/@ruffle-rs/ruffle/v/0.8.0).
Point `--ruffle` at the directory containing `ruffle.js` and both WASM files.
The script verifies all three files before launching the browser.
After installing the checkout's dependencies, run

```sh
npm run build:cached
node scripts/preview-swf.mjs --trusted-movie ./sample.swf \
  --ruffle ./package --chromium /usr/bin/chromium --output ./preview
```

Choose a new output directory. `frame.png` is a 640 × 400 screenshot taken
after about half a second of playback. `trace.json` records input, normalized
movie and frame hashes, runtime versions and the movie's own trace messages.
`truncated` means the trace exceeded 128 messages or 8 KiB of UTF-8 text.
Treat these messages as movie output. Keep both files private if they
contain sensitive material.

The script accepts one file up to 8 MiB and a normalized movie up to
16 MiB. It rejects trailing data. It launches a fresh sandboxed headless
browser and supplies the movie from memory. The page runs offline, with
host scripting, network access and downloads disabled. The preview has a
20-second timeout and closes the browser on exit. The preview requests
WebGL because Ruffle's Canvas renderer can darken translucent bitmaps.
Ruffle may render differently from Flash Player. Movies that need external assets or user
input may show a blank or incomplete frame.

## Limits

Pass `artifact_limits.swf` to adjust reader admission for the next call
(CLI `--artifact-limits` with JSON). Each field accepts a positive integer.

| Field               | Default | Maximum | Applies to                                                             |
| ------------------- | ------: | ------: | ---------------------------------------------------------------------- |
| `movie_bytes`       |  64 MiB | 128 MiB | Source and normalized movie, individually                              |
| `tag_count`         | 100,000 | 200,000 | Movie and sprite tags including End, and separately, script blocks     |
| `binary_data_count` |   8,192 |  16,384 | Extractable DefineBinaryData occurrences                               |
| `symbol_bytes`      |   1 MiB |   4 MiB | Combined SymbolClass payloads and DoABC name bytes without terminators |

The reader checks the declared decoded length before decompression. CWS and
ZWS bodies also obey `artifact_limits.expanded_bytes`. Each stream must
produce the declared number of bytes, and a ZWS stream must also use the entire
compressed body. Both known-size LZMA blocks and blocks with an end marker are
supported.

On a limit refusal, read `details.reader_limit` in CLI JSON or
`error.details.reader_limit` in the MCP error text after parsing it as JSON.
Both report the active parameter and effective value.
For `movie_bytes` and compressed movies’ `expanded_bytes`,
`required_value` gives the bytes needed at that boundary. For `tag_count`,
`binary_data_count` and `symbol_bytes`, the reader stops before it knows
the total and omits `required_value`. If `can_increase` is true, raise the
named limit within its range and retry the complete file. Paging the result
does not raise the reader limit.

REA reports malformed framing and capacity refusals through the artifact
error contract. Reading and extracting use local bytes and do not execute
ActionScript.

[Adobe SWF File Format Specification, version 19](https://open-flash.github.io/mirrors/swf-spec-19.pdf).
