"""The import package reads its version from the installed ``tidegap`` dist,
on first use: ``import tidegap`` does not read the package metadata."""

import subprocess
import sys
import tomllib
from pathlib import Path

import tidegap


def _expected() -> str:
    pyproject = Path(__file__).resolve().parent.parent / "pyproject.toml"
    return str(tomllib.loads(pyproject.read_text())["project"]["version"])


def test_version_matches_pyproject() -> None:
    assert tidegap.__version__ == _expected()


def test_from_import_reads_the_same_version() -> None:
    from tidegap import __version__

    assert __version__ == _expected()


def test_import_reads_no_metadata_until_the_version_is_asked_for() -> None:
    # A fresh interpreter: count the metadata reads of the ``tidegap`` dist.
    code = (
        "import importlib.metadata as m\n"
        "calls = []\n"
        "real = m.version\n"
        "m.version = lambda name: calls.append(name) or real(name)\n"
        "import tidegap\n"
        "assert 'tidegap' not in calls, calls\n"
        "assert '__version__' not in vars(tidegap)\n"
        "v = tidegap.__version__\n"
        "assert calls.count('tidegap') == 1, calls\n"
        "assert tidegap.__version__ == v and calls.count('tidegap') == 1, calls\n"
        "print(v)\n"
    )
    run = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=False)
    assert run.returncode == 0, run.stderr
    assert run.stdout.strip() == _expected()


def test_an_unknown_attribute_still_raises() -> None:
    try:
        tidegap.no_such_name  # noqa: B018
    except AttributeError as err:
        assert "no_such_name" in str(err)
    else:
        raise AssertionError("tidegap.no_such_name did not raise")


def test_dir_lists_the_version_before_it_is_read() -> None:
    code = "import tidegap\nassert '__version__' in dir(tidegap)\nassert '__version__' not in vars(tidegap)\n"
    run = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=False)
    assert run.returncode == 0, run.stderr
