"""Check that the reconstructed patches are unambiguous and isolated."""
import importlib.util
from pathlib import Path
import shutil
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("mutations", Path(__file__).with_name("run-mutations.py"))
mutations = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mutations)


class MutationTests(unittest.TestCase):
    def test_every_case_is_a_single_isolated_edit(self):
        self.assertEqual(len(mutations.MUTATIONS), 10)
        self.assertEqual(len({case[0] for case in mutations.MUTATIONS}), 10)
        for case in mutations.MUTATIONS:
            name, module, old, new = case
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                relative = Path("core") / module / "src/lib.rt"
                source = mutations.ROOT / relative
                original = source.read_text()
                target = root / relative
                target.parent.mkdir(parents=True)
                shutil.copy2(source, target)
                mutations.mutate(root, case)
                self.assertEqual(target.read_text(), original.replace(old, new, 1))
                self.assertEqual(source.read_text(), original)

    def test_changed_source_is_rejected(self):
        case = mutations.MUTATIONS[0]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "core" / case[1] / "src/lib.rt"
            target.parent.mkdir(parents=True)
            target.write_text("unexpected source")
            with self.assertRaises(ValueError):
                mutations.mutate(root, case)
            self.assertEqual(target.read_text(), "unexpected source")


if __name__ == "__main__":
    unittest.main()
