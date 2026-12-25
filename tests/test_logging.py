"""Tests for the logging setup.

These tests ensure that calling ``configure_logging`` initialises the root
logger with the expected level and that subsequent calls do not add
duplicate handlers.
"""

import logging
from pathlib import Path

import pytest

from multicam_editor import logging_setup
from multicam_editor.logging_setup import configure_logging


def test_configure_logging_idempotent() -> None:
    """Calling configure_logging multiple times should not duplicate handlers."""
    # Reset logging configuration by removing handlers from the root logger.
    root_logger = logging.getLogger()
    for handler in list(root_logger.handlers):
        root_logger.removeHandler(handler)

    configure_logging()
    initial_handlers = list(logging.getLogger().handlers)
    assert logging.getLogger().level == logging.INFO

    # A second call should leave the handlers unchanged.
    configure_logging()
    assert list(logging.getLogger().handlers) == initial_handlers
    
@pytest.mark.parametrize(
    ("platform", "expected_parts"),
    [
        ("darwin", ("Library", "Logs", "Zelqivo")),
        ("linux", (".zelqivo", "logs")),
        ("win32", ("AppData", "Local", "Zelqivo", "logs")),
    ],
)
def test_get_log_directory_by_platform(
    monkeypatch, tmp_path, platform, expected_parts
):
    """Each platform should use its expected log directory."""
    home = tmp_path / "home"

    monkeypatch.setattr(logging_setup.sys, "platform", platform)
    monkeypatch.setattr(Path, "home", lambda: home)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)

    actual = logging_setup._get_log_directory()
    expected = home.joinpath(*expected_parts)

    assert actual == expected
