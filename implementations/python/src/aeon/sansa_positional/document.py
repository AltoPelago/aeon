"""Source-only ordered traversal over the existing Python document projection."""
from .. import sansa_document


def namespace_from_assignment_events(events, *, header=None, scope="payload", limits=None):
    """Construct an experimental positional namespace from assignment events."""
    return _ordered(sansa_document.namespace_from_assignment_events(
        events, header=header, scope=scope, limits=limits,
    ))


def namespace_from_portable_records(records, *, scope="payload", projection=None, limits=None, registered_fields=()):
    """Construct an experimental positional namespace from complete AES records."""
    return _ordered(sansa_document.namespace_from_portable_records(
        records, scope=scope, projection=projection, limits=limits, registered_fields=registered_fields,
    ))


def _ordered(namespace):
    # Borrow fixed child arrays during Resolve. The original document bindings
    # are presentation objects. Their mutable children and metadata grant no
    # traversal authority once the namespace has been constructed.
    children = {}
    members = {}
    positions = {}
    metadata = {}
    intervals = {}
    visited = 0
    pending = [(namespace["root"], False)]
    while pending:
        binding, leaving = pending.pop()
        key = id(binding)
        if leaving:
            intervals[key] = (intervals[key], visited)
            continue
        intervals[key] = visited
        visited += 1
        direct = tuple(binding["children"])
        children[key] = direct
        members[key] = {child["name"]: child for child in direct if "name" in child}
        positions[key] = {child["index"]: child for child in direct if "index" in child}
        metadata[key] = (binding.get("index"), binding["info"].get("datatype"), binding["info"].get("type"))
        pending.append((binding, True))
        if "attributeSpace" in binding:
            pending.append((binding["attributeSpace"], False))
        pending.extend((child, False) for child in reversed(direct))

    def scope_role(binding, context):
        key = id(binding)
        root = id(context["scopeRoot"])
        evaluation = id(context["evaluationRoot"])
        if key not in intervals or root not in intervals or evaluation not in intervals:
            return "outside"
        start, end = intervals[root]
        if not (start <= intervals[key][0] < end and start <= intervals[evaluation][0] < end):
            return "outside"
        return "root" if key == root else "inside"

    namespace["properties"] = {**namespace["properties"], "scope": scope_role}
    namespace["positionTraversal"] = {
        "ordered": True,
        "scope": namespace["identityScope"],
        "children": lambda binding: iter(children[id(binding)]),
        "member": lambda binding, name: members[id(binding)].get(name),
        "position": lambda binding, index: positions[id(binding)].get(index),
        "index": lambda binding: metadata[id(binding)][0],
        "semanticType": lambda binding: metadata[id(binding)][1],
        "representationKind": lambda binding: metadata[id(binding)][2],
    }
    return namespace
