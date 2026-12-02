"""Experimental read-only SANSA projection of complete portable AES documents.

Body and header are separate namespace instances. AEOS rule selectors keep their
existing default-off namespace; this module does not grant consumer admission.
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping

from .aeos import create_aeos_sansa_resolve_namespace
from ._sansa_cursor import MAX_POSITION_INDEX
from .portable import adapt_python_assignment_events_to_portable_aes
from .telex import AEON_DOCUMENT_PROJECTION, TelexLimits, parse_canonical_path, validate_telex_records


class SansaNamespaceError(ValueError):
    def __init__(self, diagnostics: list[dict[str, object]]) -> None:
        self.diagnostics = diagnostics
        self.code = str(diagnostics[0]["code"])
        super().__init__(f"{self.code}: {diagnostics[0]['message']}")


def namespace_from_portable_records(
    records: Iterable[Mapping[str, object]],
    *,
    scope: str = "payload",
    projection: str | None = None,
    limits: TelexLimits | Mapping[str, object] | None = None,
    registered_fields: Iterable[str] = (),
    position_traversal: bool = False,
) -> dict[str, object]:
    """Snapshot one plane of validated complete AES records for read-only Resolve.

    Use scope='header' with the existing AEON document projection declaration.
    There is no combined plane that could collapse equal physical addresses.
    Validation retains AEON's document-wide identity rules; generic SANSA
    namespaces still need to detect ambiguity independently.
    """
    if scope not in {"payload", "header"}:
        raise ValueError("scope must be 'payload' or 'header'")
    # Copy record envelopes before validation, then retain only scalar projected
    # metadata. Later changes to the input records cannot retarget this namespace.
    items = [dict(record) for record in records]
    validation = validate_telex_records(
        items, projection=projection, limits=limits, registered_fields=registered_fields,
    )
    if not validation["valid"]:
        raise SansaNamespaceError(validation["diagnostics"])
    address_field = "path" if scope == "payload" else "header"
    events = {
        record[address_field]: {
            "type": record["kind"],
            "datatype": record.get("datatype"),
            "structuralId": record.get("identity"),
            "nodeTag": record.get("tag") if record["kind"] == "NodeLiteral" else None,
        }
        for record in items if address_field in record
    }
    namespace = create_aeos_sansa_resolve_namespace({})
    by_path = {"$": namespace["root"]}
    for path, info in events.items():
        details = parse_canonical_path(path)
        current = namespace["root"]
        for prefix, (kind, value) in zip(details.prefixes, details.segments):
            if kind == "index" and value > MAX_POSITION_INDEX:
                raise SansaNamespaceError([{
                    "code": "SANSA_RESOLVE_UNSUPPORTED_NAMESPACE_PATH",
                    "message": "Record position exceeds the portable SANSA index limit",
                    "path": path,
                }])
            if kind == "attribute":
                if "attributeSpace" not in current:
                    current["attributeSpace"] = {"path": current["path"] + ".@", "children": []}
                current = current["attributeSpace"]
            if prefix not in by_path:
                child = {"path": prefix, "children": []}
                child["index" if kind == "index" else "name"] = value
                current["children"].append(child)
                by_path[prefix] = child
            current = by_path[prefix]
        current["info"] = info
    # Numeric positions describe structural order, independent of record order.
    # Object members retain their first represented occurrence order.
    pending = [namespace["root"]]
    owned = {}
    parents = {id(namespace["root"]): None}
    while pending:
        binding = pending.pop()
        owned[id(binding)] = binding
        if "info" not in binding:
            binding["info"] = {"type": "ObjectNode"}
        children = binding["children"]
        if children and all("index" in child for child in children):
            children.sort(key=lambda child: child["index"])
        pending.extend(children)
        for child in children:
            parents[id(child)] = binding
        if "attributeSpace" in binding:
            parents[id(binding["attributeSpace"])] = binding
            pending.append(binding["attributeSpace"])
    namespace["identityScope"] = lambda binding: owned.get(id(binding)) is binding
    namespace["identity"] = lambda binding: binding.get("info", {}).get("structuralId")
    namespace["root"]["info"] = {"type": "ObjectNode"}
    # Retain authored metadata independently of mutable presentation dictionaries.
    metadata = {key: (binding.get("name"), binding["info"].get("type"), binding["info"].get("nodeTag"))
                for key, binding in owned.items()}

    def inside(binding, root):
        if owned.get(id(binding)) is not binding or owned.get(id(root)) is not root:
            return False
        current = binding
        while current is not None:
            if current is root:
                return True
            current = parents[id(current)]
        return False

    def scope_role(binding, context):
        if not inside(binding, context["scopeRoot"]) or not inside(context["evaluationRoot"], context["scopeRoot"]):
            return "outside"
        return "root" if binding is context["scopeRoot"] else "inside"

    def observed(binding):
        from .sansa import SansaPropertyAccessError
        if owned.get(id(binding)) is not binding:
            raise SansaPropertyAccessError("scopeViolation")
        return metadata[id(binding)]

    def node_kind(binding, context):
        kind = observed(binding)[1]
        return "NodeLiteral" if kind == "NodeLiteral" else "Other"

    namespace["parent"] = lambda binding: parents.get(id(binding)) if owned.get(id(binding)) is binding else None
    namespace["properties"] = {
        "scope": scope_role,
        "key": lambda binding, context: observed(binding)[0],
        "nodeKind": node_kind,
        "nodeTag": lambda binding, context: observed(binding)[2],
    }
    if position_traversal:
        # Borrow these fixed arrays at Resolve time. The exposed legacy bindings
        # remain mutable presentation objects, so they do not supply metadata
        # or structural order to the ordered traversal facet.
        ordered = {key: tuple(binding["children"]) for key, binding in owned.items()}
        members = {
            key: {child["name"]: child for child in children if "name" in child}
            for key, children in ordered.items()
        }
        positions = {
            key: {child["index"]: child for child in children if "index" in child}
            for key, children in ordered.items()
        }
        structural = {
            key: (binding.get("index"), binding["info"].get("datatype"), binding["info"].get("type"))
            for key, binding in owned.items()
        }
        namespace["positionTraversal"] = {
            "ordered": True,
            "scope": namespace["identityScope"],
            "children": lambda binding: iter(ordered[id(binding)]),
            "member": lambda binding, name: members[id(binding)].get(name),
            "position": lambda binding, index: positions[id(binding)].get(index),
            "index": lambda binding: structural[id(binding)][0],
            "semanticType": lambda binding: structural[id(binding)][1],
            "representationKind": lambda binding: structural[id(binding)][2],
        }
    return namespace


def namespace_from_assignment_events(
    events: Iterable[dict[str, object]],
    *,
    header: dict[str, object] | None = None,
    scope: str = "payload",
    limits: TelexLimits | Mapping[str, object] | None = None,
    position_traversal: bool = False,
) -> dict[str, object]:
    """Project native Python assignment events using the existing portable adapter."""
    projected = adapt_python_assignment_events_to_portable_aes(
        events, header=header, include_headers=True,
    )
    return namespace_from_portable_records(
        projected["events"], scope=scope, projection=AEON_DOCUMENT_PROJECTION, limits=limits,
        position_traversal=position_traversal,
    )
