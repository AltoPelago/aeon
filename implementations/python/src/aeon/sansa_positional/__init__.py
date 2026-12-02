"""Experimental, opt-in standalone SANSA Local Positional Resolve."""
from .. import _sansa_properties as properties, sansa
from ._address import FILTERS, MAX_RANK, MAX_SAFE_INTEGER, normalize, parse

_LIMITS = {
    "maxPositionCandidates": (10_000, "CANDIDATE"),
    "maxPositionGroups": (1_000, "GROUP"),
    "maxPositionBufferedBindings": (8_192, "BUFFER"),
}
_NAVIGATION = frozenset({"member", "position", "positionRange", "directExpansion", "descendantExpansion"})


def parse_positional_address(source, options=None):
    """Parse source into a separate, data-only SansaPositionalAddress."""
    try:
        return {"ok": True, "address": parse(source, options)}
    except sansa.SansaParseError as cause:
        return {"ok": False, "errors": [sansa._parse_diagnostic(cause)]}
    except (ValueError, TypeError, UnicodeError):
        return {"ok": False, "errors": [sansa.resolve_error("SANSA_RESOLVE_INVALID_ADDRESS", "Invalid positional source or parse options")]}


def render_positional_address(address, options=None):
    """Validate and render a positional AST in canonical expression spelling."""
    return normalize(address, options)["canonical"]


def resolve_positional_address(source_or_address, namespace, options=None):
    """Resolve against an ordered cooperative traversal facet when ranks are used."""
    options = {} if options is None else options
    if type(options) is not dict:
        return _failure(sansa.resolve_error("SANSA_RESOLVE_INVALID_ADDRESS", "Invalid positional Resolve options"))
    parse_options = options.get("parse")
    if type(source_or_address) is str:
        parsed = parse_positional_address(source_or_address, parse_options)
        if not parsed["ok"]:
            return _failure(parsed["errors"][0])
        address = parsed["address"]
    else:
        try:
            address = normalize(source_or_address, parse_options)
        except (ValueError, TypeError, KeyError, RecursionError, sansa.SansaParseError):
            return _failure(sansa.resolve_error("SANSA_RESOLVE_INVALID_ADDRESS", "Invalid positional address AST"))
    ranked = any(step["type"] == "localRank" for step in address["steps"])
    state = _Execution(options)
    try:
        for key, (default, _) in _LIMITS.items():
            value = options.get(key, default)
            if type(value) is not int or not 0 <= value <= MAX_RANK:
                state.fail("SANSA_RESOLVE_INVALID_POSITION_LIMIT", "Invalid positional Resolve allowance", budget=key)
            state.limits[key] = value
        if ranked and "maxBindings" in options and (
            type(state.binding_limit) is not int or not 0 <= state.binding_limit <= MAX_SAFE_INTEGER
        ):
            state.fail("SANSA_RESOLVE_INVALID_BINDING_LIMIT", "Invalid binding limit")
        if ranked and not properties.valid_limit(state.property_budget["limit"]):
            state.fail("SANSA_RESOLVE_INVALID_PROPERTY_LIMIT", "Invalid property inspection limit")
        if "shouldCancel" in options and not callable(state.cancel):
            state.fail("SANSA_RESOLVE_INVALID_POSITION_CANCELLATION", "Expected a cancellation callback")
        state.checkpoint()
        if ranked:
            return state.resolve(address, namespace, options)
    except _ResolveFailure as cause:
        return _failure(cause.issue)
    except Exception:
        return _failure(sansa.resolve_error("SANSA_RESOLVE_POSITION_ADAPTER_ERROR", "Positional Resolve host callback failed", state.index))
    # The positional parser already validated these ordinary steps, including
    # deeply nested qualifier data. Delegate evaluation without reparsing it.
    ordinary = {
        "type": "SansaAddress", "root": address["root"], "selectors": address["steps"],
        "qualifierExpression": address["qualifierExpression"], "isExact": address["isExact"],
        "canonical": address["canonical"],
    }
    return sansa._resolve_address(ordinary, namespace, options, prepared=True)


def _failure(issue):
    return {"ok": False, "bindings": [], "errors": [issue]}


class _ResolveFailure(Exception):
    def __init__(self, issue):
        self.issue = issue


class _Execution:
    def __init__(self, options):
        self.limits = {}
        self.cancel = options.get("shouldCancel")
        self.binding_limit = options.get("maxBindings")
        self.property_budget = {"inspected": 0, "limit": options.get("maxPropertyInspections", properties.DEFAULT_INSPECTIONS)}
        self.index = None
        self.candidates = 0
        self.groups = 0
        self.retained = 0

    def fail(self, code, message, **details):
        raise _ResolveFailure({**sansa.resolve_error(code, message, self.index), **details})

    def checkpoint(self):
        if self.cancel is None:
            return
        try:
            cancelled = self.cancel()
        except StopIteration as cause:
            raise RuntimeError("Cancellation callback failed") from cause
        if cancelled:
            self.fail("SANSA_RESOLVE_POSITION_CANCELLED", "Positional Resolve was cancelled")

    def call(self, callback, *args):
        self.checkpoint()
        result = callback(*args)
        self.checkpoint()
        return result

    def enforce(self, budget, observed):
        limit = self.limits[budget]
        if observed > limit:
            kind = _LIMITS[budget][1]
            self.fail(f"SANSA_RESOLVE_POSITION_{kind}_LIMIT_EXCEEDED", "Positional Resolve limit exceeded",
                      budget=budget, limit=limit, observed=observed)

    def add_group(self):
        self.checkpoint()
        self.groups += 1
        self.enforce("maxPositionGroups", self.groups)

    def inspect(self):
        self.checkpoint()
        self.candidates += 1
        self.enforce("maxPositionCandidates", self.candidates)

    def retain(self):
        self.enforce("maxPositionBufferedBindings", self.retained + 1)
        self.retained += 1

    def check_bindings(self, observed):
        if self.binding_limit is not None and observed > self.binding_limit:
            self.fail("SANSA_RESOLVE_BINDING_LIMIT_EXCEEDED", "Resolve binding limit exceeded",
                      limit=self.binding_limit, observed=observed)

    def root(self, address, namespace, options):
        if not issubclass(type(namespace), dict):
            self.fail("SANSA_RESOLVE_EXPECTED_NAMESPACE", "Expected SANSA resolve namespace")
        contextual = address["root"]["kind"] == "contextual"
        name = "contextualRoot" if contextual else "root"
        root = options[name] if contextual and name in options else self.call(namespace.get, name)
        if callable(root):
            root = self.call(root)
        if root is None:
            if contextual:
                self.fail("SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT", "Contextual root requires a contextualRoot binding")
            self.fail("SANSA_RESOLVE_MISSING_ROOT", "SANSA resolve namespace does not expose a root binding")
        return root

    def prepare_traversal(self, namespace, steps):
        kinds = {step["type"] for step in steps}
        for index, step in enumerate(steps):
            kind = step["type"]
            if kind not in _NAVIGATION and kind not in FILTERS and kind != "localRank":
                self.index = index
                self.fail("SANSA_RESOLVE_UNSUPPORTED_POSITION", "The pilot does not admit this navigation selector")
        facet = self.call(namespace.get, "positionTraversal")
        if not issubclass(type(facet), dict) or self.call(facet.get, "ordered") is not True:
            self.fail("SANSA_RESOLVE_UNSUPPORTED_POSITION", "Positional Resolve requires an ordered bounded traversal facet")
        hooks = {}

        def snapshot(container, *names):
            for name in names:
                method = self.call(container.get, name)
                if callable(method):
                    hooks[name] = method

        if "member" in kinds:
            snapshot(facet, "member")
            if "member" not in hooks:
                snapshot(facet, "name")
        if "position" in kinds:
            snapshot(facet, "position")
        if ("position" in kinds and "position" not in hooks) or "positionRange" in kinds:
            snapshot(facet, "index")
        for index, step in enumerate(steps):
            kind = step["type"]
            if kind in _NAVIGATION and kind not in hooks:
                snapshot(facet, "children")
                if "children" not in hooks:
                    self.index = index
                    self.fail("SANSA_RESOLVE_UNSUPPORTED_POSITION", "The namespace does not supply bounded child traversal")
                break
        for selector, metadata in (("semanticTypeFilter", "semanticType"), ("representationKindFilter", "representationKind")):
            if selector in kinds:
                snapshot(facet, metadata)
                if metadata not in hooks:
                    snapshot(namespace, metadata + "Matches", metadata)
                    hooks[metadata + "Legacy"] = True
        snapshot(facet, "scope")
        return hooks

    def resolve(self, address, namespace, options):
        steps = address["steps"]
        root = self.root(address, namespace, options)
        hooks = self.prepare_traversal(namespace, steps)
        property_hooks = {}
        if any(step["type"] == "propertyFilter" for step in steps):
            property_hooks, issue = properties.prepare(namespace, steps, self.checkpoint)
            if issue is not None:
                raise _ResolveFailure(issue)
        if "scope" in hooks and self.call(hooks["scope"], root) is not True:
            self.fail("SANSA_RESOLVE_UNSUPPORTED_POSITION", "Effective root is outside the ordered traversal scope")
        self.add_group()
        self.retain()
        context = properties.frame(root)
        bindings, ends = [root], [1]
        for self.index, step in enumerate(steps):
            self.checkpoint()
            if step["type"] in _NAVIGATION:
                bindings, ends = self.navigate_stage(bindings, step, hooks)
            else:
                self.compact(bindings, ends, step, hooks, property_hooks, context)
            if not bindings:
                break
        self.checkpoint()
        return {"ok": True, "bindings": bindings, "diagnostics": []}

    def navigate_stage(self, bindings, step, hooks):
        following, ends = [], []

        def commit(binding):
            self.checkpoint()
            self.check_bindings(len(following) + 1)
            self.retain()
            following.append(binding)

        for binding in bindings:
            self.add_group()
            self.navigate(binding, step, hooks, commit)
            ends.append(len(following))
        self.retained -= len(bindings)
        return following, ends

    def navigate(self, binding, step, hooks, commit):
        kind = step["type"]
        lookup = hooks.get(kind) if kind in ("member", "position") else None
        if lookup is not None:
            selected = self.call(lookup, binding, step["name" if kind == "member" else "index"])
            if selected is not None:
                self.inspect()
                commit(selected)
            return
        if kind == "descendantExpansion":
            self.descendants(binding, hooks["children"], commit)
            return
        lower = step.get("start")
        lower = 0 if lower is None else lower
        upper = step.get("end")
        if kind == "positionRange" and upper is not None and lower > upper:
            return
        cursor = _Children(self)
        missing = object()
        fallback = missing
        try:
            cursor.open(hooks["children"], binding)
            for ordinal, child in enumerate(cursor):
                if kind == "directExpansion":
                    commit(child)
                elif kind == "member":
                    name = self.metadata(child, hooks, "name", ("name", "key"))
                    if type(name) is str and name == step["name"]:
                        commit(child)
                else:
                    index = self.metadata(child, hooks, "index", ("index",))
                    if kind == "positionRange":
                        position = index if type(index) is int else ordinal
                        if position >= lower and (upper is None or position <= upper):
                            commit(child)
                    elif type(index) is int and index == step["index"]:
                        commit(child)
                        break
                    elif ordinal == step["index"]:
                        self.retain()
                        fallback = child
            else:
                if fallback is not missing:
                    commit(fallback)
        except BaseException:
            cursor.close(suppress=True)
            raise
        else:
            cursor.close()
        finally:
            if fallback is not missing:
                self.retained -= 1

    def descendants(self, binding, children, commit):
        stack = []

        def open_cursor(parent):
            self.retain()
            cursor = _Children(self)
            stack.append(cursor)
            cursor.open(children, parent)

        try:
            open_cursor(binding)
            while stack:
                try:
                    child = next(stack[-1])
                except StopIteration:
                    stack.pop()
                    self.retained -= 1
                else:
                    commit(child)
                    open_cursor(child)
        finally:
            # Any cursor still open here belongs to a failed traversal.
            for cursor in reversed(stack):
                cursor.close(suppress=True)
                self.retained -= 1

    def compact(self, bindings, ends, step, hooks, property_hooks, context):
        start = written = 0
        for group, end in enumerate(ends):
            if step["type"] == "localRank":
                self.checkpoint()
                chosen = start + step["rank"] - 1 if step["direction"] == "first" else end - step["rank"]
                if start <= chosen < end:
                    self.check_bindings(written + 1)
                    bindings[written] = bindings[chosen]
                    written += 1
            else:
                for offset in range(start, end):
                    self.inspect()
                    if self.matches(bindings[offset], step, hooks, property_hooks, context):
                        self.checkpoint()
                        self.check_bindings(written + 1)
                        bindings[written] = bindings[offset]
                        written += 1
            start = end
            ends[group] = written
        self.retained -= len(bindings) - written
        del bindings[written:]

    def metadata(self, binding, hooks, hook, fields, *, fallback_after_hook=False):
        if hook in hooks:
            value = self.call(hooks[hook], binding)
            if value is not None or not fallback_after_hook:
                return value
        if issubclass(type(binding), dict):
            for field in fields:
                value = self.call(binding.get, field)
                if value is not None:
                    return value
        return None

    def matches(self, binding, step, hooks, property_hooks, context):
        kind = step["type"]
        if kind == "propertyFilter":
            matched, issue = properties.select(binding, context, property_hooks, step, self.index,
                                                self.property_budget, self.checkpoint)
            if issue is not None:
                raise _ResolveFailure(issue)
            return matched
        expected = step["name"]
        if kind == "semanticTypeFilter":
            matcher, hook = "semanticTypeMatches", "semanticType"
            fields = ("semanticType", "datatype")
            normalize = sansa.datatype_base_name
        else:
            matcher, hook = "representationKindMatches", "representationKind"
            fields = ("representationKind", "kind", "type")
            normalize = sansa.lower_first
        if matcher in hooks:
            return self.call(hooks[matcher], binding, expected) is True
        value = self.metadata(binding, hooks, hook, fields, fallback_after_hook=hook + "Legacy" in hooks)
        return type(value) is str and (value == expected or normalize(value) == expected)


class _Children:
    """One cursor, with ownership transferred at each acquisition boundary."""
    def __init__(self, state):
        self.state = state
        self.resource = None
        self.exhausted = False

    def open(self, children, binding):
        self.state.checkpoint()
        self.resource = children(binding)
        self.state.checkpoint()
        self.resource = iter(self.resource)
        self.state.checkpoint()

    def __iter__(self):
        return self

    def __next__(self):
        self.state.checkpoint()
        try:
            child = next(self.resource)
        except StopIteration:
            self.exhausted = True
            self.state.checkpoint()
            raise
        self.state.inspect()
        if child is None:
            self.state.fail("SANSA_RESOLVE_POSITION_ADAPTER_ERROR", "Expected an opaque binding handle")
        return child

    def close(self, *, suppress=False):
        if self.resource is not None and not self.exhausted:
            try:
                close = getattr(self.resource, "close", None)
                if callable(close):
                    close()
            except BaseException:
                # An existing failure still owns the result and must allow
                # surrounding cursors to finish their own cleanup.
                if not suppress:
                    raise
