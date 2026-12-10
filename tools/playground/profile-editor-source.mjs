// Use parser spans to update a contract without reformatting its surroundings.
export function indexProfileSource(source, { parse, tokenize }) {
  const { tokens: allTokens, errors: lexErrors } = tokenize(source, { includeComments: true });
  const comments = allTokens.filter(token => token.comment);
  const tokens = allTokens.filter(token => !token.comment);
  const { document, errors } = parse(tokens);
  if (!document || lexErrors.length || errors.length) throw new Error("Fix the profile syntax in Source first.");

  const fields = new Map();
  const bindingsByPath = new Map();
  function visit(bindings, parent = "") {
    for (const binding of bindings) {
      const path = parent ? `${parent}.${binding.key}` : binding.key;
      fields.set(path, binding.value);
      bindingsByPath.set(path, binding);
      if (binding.value.type === "ObjectNode") visit(binding.value.bindings, path);
    }
  }
  visit(document.bindings);
  return { fields, bindingsByPath, tokens, comments };
}

export function hasProfileFieldComments(value, comments) {
  return value && comments.some(token => token.span.start.offset >= value.span.start.offset
    && token.span.end.offset <= value.span.end.offset);
}

export function writeProfileField(source, index, path, value) {
  const previous = index.fields.get(path);
  const literal = JSON.stringify(value);
  if (!previous) {
    // Only optional top-level fields can be added from the form.
    if (!["description", "mode_default", "datatype_policy_default"].includes(path)) {
      throw new Error(`Add ${path} in Source first.`);
    }
    return appendTopLevel(source, `${path} = ${literal}`);
  }
  if (hasProfileFieldComments(previous, index.comments)) {
    throw new Error(`Edit ${path} in Source to retain its comments.`);
  }
  const authoredValue = previous.type === "ListNode"
    ? previous.elements.map(element => element.value) : previous.value;
  if (JSON.stringify(authoredValue) === literal) return source;
  const { start, end } = previous.span;
  const replacement = Array.isArray(value) ? `[${value.map(item => JSON.stringify(item)).join(", ")}]` : literal;
  return source.slice(0, start.offset) + replacement + source.slice(end.offset);
}

function newlineOf(source) {
  return source.match(/\r\n|\n|\r/)?.[0] ?? "\n";
}

function appendTopLevel(source, entry) {
  const newline = newlineOf(source);
  const separator = /[\r\n]$/.test(source) ? "" : newline;
  return `${source}${separator}${entry}${newline}`;
}

function startOfLine(source, offset) {
  return Math.max(source.lastIndexOf("\r", offset - 1), source.lastIndexOf("\n", offset - 1)) + 1;
}

function appendInContainer(source, container, entry) {
  const close = container.span.end.offset - 1;
  const line = startOfLine(source, close);
  const beforeClose = source.slice(line, close);
  const indent = beforeClose.match(/^[\t ]*/)[0];
  const newline = newlineOf(source);
  if (indent === beforeClose) {
    return source.slice(0, line) + `${indent}  ${entry}${newline}` + source.slice(line);
  }
  return source.slice(0, close) + `${newline}${indent}  ${entry}${newline}${indent}` + source.slice(close);
}

function formatProfileBinding(key, value) {
  const literal = value !== null && typeof value === "object" && !Array.isArray(value)
    ? `{ ${Object.entries(value).map(([name, item]) => formatProfileBinding(name, item)).join(", ")} }`
    : JSON.stringify(value);
  const field = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? key : JSON.stringify(key);
  return `${field} = ${literal}`;
}

export function addProfileEntry(source, index, path, key, value) {
  if (path === "" && key !== undefined) {
    if (index.bindingsByPath.has(key)) throw new Error(`${key} already exists.`);
    return appendTopLevel(source, formatProfileBinding(key, value));
  }
  const container = index.fields.get(path);
  if (key === undefined) {
    if (container?.type !== "ListNode") throw new Error(`Expected a list at ${path}.`);
    return appendInContainer(source, container, JSON.stringify(value));
  }
  if (container?.type !== "ObjectNode") throw new Error(`Expected an object at ${path}.`);
  if (container.bindings.some(binding => binding.key === key)) throw new Error(`${key} already exists.`);
  return appendInContainer(source, container, formatProfileBinding(key, value));
}

export function removeProfileEntry(source, index, entry) {
  if (hasProfileFieldComments(entry, index.comments)) {
    throw new Error("Remove this entry in Source to review its comments.");
  }
  const { start, end } = entry.span;
  const after = index.tokens.findIndex(token => token.span.start.offset >= end.offset);
  const before = index.tokens.findLast(token => token.span.end.offset <= start.offset);
  const next = index.tokens[after];
  const comma = next?.type === "Comma" ? next : before?.type === "Comma" ? before : undefined;
  let text = source;
  let from = start.offset;
  let to = end.offset;
  if (comma) {
    const { start: commaStart, end: commaEnd } = comma.span;
    // Delimiters can sit on the other side of a comment. Delete only the token.
    text = text.slice(0, commaStart.offset) + text.slice(commaEnd.offset);
    if (commaStart.offset < from) {
      from -= commaEnd.offset - commaStart.offset;
      to -= commaEnd.offset - commaStart.offset;
    }
  }
  const line = startOfLine(text, from);
  const trailing = text.slice(to).match(/^[\t ]*(?:\r\n|\n|\r|$)/);
  if (trailing && /^[\t ]*$/.test(text.slice(line, from))) {
    from = line;
    to += trailing[0].length;
  }
  return text.slice(0, from) + text.slice(to);
}
