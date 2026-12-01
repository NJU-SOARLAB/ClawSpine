"""Static guards for the acceptance/validation helper scripts.

These scripts import ``rclpy`` at module scope, so they cannot be imported in
the ordinary test environment. That is exactly why they need a static check: a
name that only the ROS-enabled launcher path reaches would otherwise fail for
the first time in the middle of a GPU acceptance run.

The concrete regression: ``ros_probe.main`` called ``_apply_controller(args)``
to bind the run's actuator surface, but the helper was never defined, so every
subcommand raised ``NameError`` before ``rclpy.init``.
"""

from __future__ import annotations

import ast
import builtins
import pathlib

import pytest

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent.parent / "scripts"
VALIDATION_SCRIPTS = sorted((SCRIPTS_DIR / "validation").glob("*.py"))


def _bound_names(tree: ast.Module) -> set[str]:
    """Every name the module can resolve at run time, however it is bound."""
    names: set[str] = set(dir(builtins))
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            names.add(node.id)
        elif isinstance(node, ast.arg):
            names.add(node.arg)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                names.add((alias.asname or alias.name).split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                names.add(alias.asname or alias.name)
        elif isinstance(node, ast.ExceptHandler) and node.name:
            names.add(node.name)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            names.update(node.names)
        elif isinstance(node, ast.comprehension) and isinstance(node.target, ast.Name):
            names.add(node.target.id)
    return names


def test_validation_scripts_exist() -> None:
    assert VALIDATION_SCRIPTS, f"no validation scripts found under {SCRIPTS_DIR / 'validation'}"


@pytest.mark.parametrize("script", VALIDATION_SCRIPTS, ids=lambda path: path.name)
def test_no_undefined_called_names(script: pathlib.Path) -> None:
    tree = ast.parse(script.read_text(encoding="utf-8"), filename=str(script))
    bound = _bound_names(tree)
    called = {
        node.func.id
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
    }
    assert not (called - bound), f"{script.name} calls undefined name(s): {sorted(called - bound)}"


@pytest.mark.parametrize("script", VALIDATION_SCRIPTS, ids=lambda path: path.name)
def test_compiles(script: pathlib.Path) -> None:
    compile(script.read_text(encoding="utf-8"), str(script), "exec")


def test_ros_probe_binds_the_actuator_surface_before_any_handler() -> None:
    """`main` must resolve the controller before it subscribes to anything.

    Each authority gate compares against one module-level tuple. If the
    controller were applied after `rclpy.init` and handler dispatch, a SONIC run
    could watch `/g1/cmd_vel`, see no publisher, and report a pass.
    """
    probe = SCRIPTS_DIR / "validation" / "ros_probe.py"
    tree = ast.parse(probe.read_text(encoding="utf-8"), filename=str(probe))

    functions = {
        node.name: node
        for node in tree.body
        if isinstance(node, ast.FunctionDef)
    }
    assert "_apply_controller" in functions, "ros_probe must define _apply_controller"
    assert "select_actuator_topics" in functions

    apply_globals = [
        name
        for node in ast.walk(functions["_apply_controller"])
        if isinstance(node, ast.Global)
        for name in node.names
    ]
    assert "ACTUATOR_TOPICS" in apply_globals, (
        "_apply_controller must rebind the module-level ACTUATOR_TOPICS"
    )

    main = functions["main"]
    statements = [
        node
        for node in ast.walk(main)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
    ]
    called_in_main = [node.func.id for node in statements]
    assert "_apply_controller" in called_in_main

    def line_of(predicate) -> int:
        for node in ast.walk(main):
            if predicate(node):
                return node.lineno
        raise AssertionError("expected call not found in ros_probe.main")

    apply_line = line_of(
        lambda node: isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "_apply_controller"
    )
    init_line = line_of(
        lambda node: isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "init"
    )
    assert apply_line < init_line, "the controller must be bound before rclpy.init"


def test_ros_probe_controller_choices_stay_exhaustive() -> None:
    """`select_actuator_topics` must refuse an unknown controller, not guess."""
    probe = SCRIPTS_DIR / "validation" / "ros_probe.py"
    source = probe.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(probe))
    selector = next(
        node
        for node in tree.body
        if isinstance(node, ast.FunctionDef) and node.name == "select_actuator_topics"
    )
    raises = [node for node in ast.walk(selector) if isinstance(node, ast.Raise)]
    assert raises, "select_actuator_topics must raise on an unsupported controller"
    assert source.count('choices=("cmd_vel", "sonic")') >= 3, (
        "every actuator-surface subcommand must expose the same controller choices"
    )
