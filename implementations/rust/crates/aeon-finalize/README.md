# AltoPelago AEON Finalize

`altopelago-aeon-finalize` materializes compiled AEON events into typed Rust
values, JSON, and projection-aware document forms.

Most applications should depend on the `altopelago-aeon` facade instead.

`from_aeon_str` uses the revised Core grammar by default. Header and full
scopes use complete header events, including field attributes. Payload scope
omits header values. Prose materializes as normalized text and stays a
`ProseLiteral` in path maps. Use `CompileOptions::legacy()` to replay older
source and its separate header representation.

## Path maps

`finalize_map` retains each selected entry and its descendants at their
canonical source paths. Selecting `$.card.label.@.lang` returns the attribute
alone. Selecting `$.card.label` also includes its attributes and children.
The result keeps source order and original indices. Overlapping selectors
visit an occurrence once.

Use `result.document.get(path)` for exact lookup and
`result.document.subtree(path)` to iterate the retained entries at and below
a path. Each structural value carries only its own metadata. Empty native
child vectors represent separately indexed children. References remain
symbolic even when the target lies outside the result.
