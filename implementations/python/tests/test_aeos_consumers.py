from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import aeon


class ConsumerTests(unittest.TestCase):
    def test_new_claim_check_and_independent_header(self):
        closed = dict(world="closed", rules=[])
        result = aeon.validate_aeos_document(':mode=|strict|\nx=>`text`', closed, mode="transport")
        self.assertFalse(result["schema_checked"])
        self.assertEqual(result["diagnostic"]["code"], "UNTYPED_VALUE_IN_STRICT_MODE")
        events = [dict(header="$.x", kind="ProseLiteral", value="😀")]
        self.assertTrue(aeon.validate_aeos_stream(events, closed, projection="aeon.document.v1")["ok"])
        rule = dict(path='$.<"aeon">.x', constraints=dict(required=True, type="ProseLiteral", max_length=1))
        result = aeon.validate_aeos_stream(events, dict(rules=[rule]), projection="aeon.document.v1")
        self.assertEqual(result["errors"][0]["path"], rule["path"])

    def test_composer_moves_value_constraints(self):
        first = dict(type="StringLiteral", datatype="string", min_length=7)
        second = dict(type="ProseLiteral")
        rule = aeon.add_aeos_alternative(dict(path="$.x", constraints=dict(required=True, **first)), second)
        self.assertEqual(rule["constraints"], dict(required=True, any_of=[first, second]))
        self.assertTrue(aeon.validate_aeos_document("x=>`hi`", dict(rules=[rule]))["validation"]["ok"])
