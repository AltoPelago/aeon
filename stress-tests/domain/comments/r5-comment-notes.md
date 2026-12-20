# r5 Comment Notes

The fixture retains the comment delimiters documented in the historical r5 references below. The channel names follow the working AEON v1 Comments and Annotations Reference.

- `specs/03-releases/r5/AEON-spec-r5.md` section 13 (Comments and Annotation Stream)
- `specs/03-releases/r5/AEON-spec-r5.md` section 15 (Grammar)

## Structured channels (line + block)

- `doc`
  - line: `//# ...`
  - block: `/# ... #/`
- `annotation`
  - line: `//@ ...`
  - block: `/@ ... @/`
- `hint`
  - line: `//? ...`
  - block: `/? ... ?/`
- `structure`
  - line: `//{ ...`
  - block: `/{ ... }/`
- `profile`
  - line: `//[ ...`
  - block: `/[ ... ]/`
- `instructions`
  - line: `//( ...`
  - block: `/( ... )/`

## Comments outside the annotation stream

- plain line: `// ...`
- plain block: `/* ... */`
- host directive: `//! ...` (first line or immediately after the initial shebang)

## Stress fixture coverage

- `stress-tests/domain/comments/comment-stress-slash-channels.aeon` exercises all channel variants above.
- Check each structured record by `kind` and `form`. Its payload has no effect on Core validation.
