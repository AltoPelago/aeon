"""Preparation shared by the experimental positional parser and resolver."""
from . import sansa
from ._sansa_properties import MAX_CANONICAL_SCALARS
from ._sansa_property_address import property_limit, render_property_address

MAX_RANK = 1_000_000
MAX_SOURCE_UNITS = 131_072
MAX_SAFE_INTEGER = 9_007_199_254_740_991
FILTERS = frozenset({"propertyFilter", "semanticTypeFilter", "representationKindFilter"})
RANK_NAMES = {"first": "first", "last": "last", "fromFirst": "first", "fromLast": "last"}


def _parse_options(options):
    if options is None:
        options = {}
    if type(options) is not dict:
        raise ValueError("Invalid parse options")
    maximum = options.get("maxPositionIndex", sansa.MAX_POSITION_INDEX)
    if type(maximum) is not int or not 0 <= maximum <= MAX_SAFE_INTEGER:
        raise ValueError("Invalid positional index ceiling")
    return {"maxPositionIndex": maximum}


def _rank_text(step, maximum, index=0):
    direction, rank = step.get("direction"), step.get("rank")
    if type(direction) is not str or direction not in ("first", "last") or type(rank) is not int or rank < 1:
        raise sansa.SansaParseError("Expected a positive local rank and valid direction", index, "SANSA_POSITION_INVALID_RANK")
    if rank > MAX_RANK or rank - 1 > maximum:
        raise sansa.SansaParseError("Local rank exceeds the configured ceiling", index, "SANSA_POSITION_RANK_LIMIT_EXCEEDED")
    if rank == 1:
        return "&" + direction
    return f"&from{direction.capitalize()}({rank})"


class _PositionalParser(sansa.AddressParser):
    def __init__(self, source, options):
        super().__init__(source, options, bounded=True)
        self.ranked = False
        self.recursive = False

    def parse_selector(self, char):
        offset = self.index
        step = super().parse_selector(char)
        kind = step["type"]
        if kind == "localRank":
            if self.ranked or self.recursive:
                self.fail("This group cannot accept a local rank", "SANSA_POSITION_INVALID_COMBINATION", offset)
            self.ranked = True
        elif kind in FILTERS:
            if self.ranked:
                self.fail("Filters must precede the local rank", "SANSA_POSITION_INVALID_COMBINATION", offset)
        else:
            self.ranked = False
            self.recursive = kind == "descendantExpansion"
        return step

    def parse_property_selector(self):
        name = self.parse_ampersand_name(9)
        if name not in RANK_NAMES:
            return self.parse_property_filter(name)
        offset = self.index
        rank = 1
        if name.startswith("from"):
            if not self.match("("):
                self.fail("Expected a parenthesized local rank", "SANSA_POSITION_INVALID_RANK")
            offset = self.index
            while sansa.is_digit(self.peek()):
                self.index += 1
            length = self.index - offset
            if not length or self.input[offset] == "0" or self.peek() != ")":
                self.fail("Expected an unsigned local rank without leading zeros or layout", "SANSA_POSITION_INVALID_RANK", offset)
            if length > 7:
                self.fail("Local rank exceeds the configured ceiling", "SANSA_POSITION_RANK_LIMIT_EXCEEDED", offset)
            rank = int(self.input[offset:self.index])
            self.index += 1
        elif self.peek() == "(":
            self.fail("Bare local rank does not accept an argument", "SANSA_POSITION_INVALID_RANK")
        step = {"type": "localRank", "direction": RANK_NAMES[name], "rank": rank}
        _rank_text(step, self.options["maxPositionIndex"], offset)
        return step

    def finish_address(self, root, selectors, qualifier_expression):
        address = {
            "type": "SansaPositionalAddress", "root": root, "steps": selectors,
            "qualifierExpression": qualifier_expression,
            "isExact": all(sansa.is_exact_selector(step) for step in selectors),
        }
        address["canonical"] = render_property_address(address, self.options, render_rank=_rank_text)
        return address


def parse(source, options=None):
    if type(source) is not str:
        raise ValueError("Expected positional address source text")
    if len(source) > MAX_SOURCE_UNITS or len(source) + sum(ord(ch) > 0xFFFF for ch in source) > MAX_SOURCE_UNITS:
        raise property_limit("sourceCodeUnits", MAX_SOURCE_UNITS)
    return _PositionalParser(source, _parse_options(options)).parse()


def normalize(address, options=None):
    # Built-in dictionaries may contain custom keys whose equality runs code
    # during lookup. Walk bounded plain data before accessing any named field.
    pending = [iter((address,))]
    inspected = 0
    seen = set()
    while pending:
        for node in pending[-1]:
            inspected += 1
            if inspected > MAX_CANONICAL_SCALARS:
                raise ValueError("Positional AST data limit exceeded")
            if type(node) in (dict, list):
                if id(node) in seen:
                    continue
                seen.add(id(node))
            if type(node) is dict:
                if len(node) > 16 or any(type(key) is not str for key in node):
                    raise ValueError("Invalid positional AST fields")
                pending.append(iter(node.values()))
                break
            if type(node) is list:
                pending.append(iter(node))
                break
            if type(node) not in (int, str, bool, type(None)):
                raise ValueError("Expected plain positional AST data")
        else:
            pending.pop()
    source = render_property_address(address, _parse_options(options), render_rank=_rank_text)
    return parse(source, options)
