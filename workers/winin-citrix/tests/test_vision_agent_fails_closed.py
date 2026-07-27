"""VisionAgent must refuse at construction when this box has no credential.

ops/run_worker.py strips ANTHROPIC_* from the sidecar on purpose: this deployment
is deterministic RPA + local OCR by hard requirement. Before this, the constructor
succeeded and anthropic.Anthropic() blew up at REQUEST time with

    TypeError: Could not resolve authentication method

from deep inside the SDK's _validate_headers. All five VisionAgent call sites in
http_server.py catch VisionAgentError; none catches TypeError, so it escaped as an
unhandled 500 — which is what the agents container got from /list-recent-deposits
all day on 2026-07-27.
"""
import pytest

from winin_worker.vision_agent import VisionAgent, VisionAgentError


def test_refuses_without_a_credential(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    with pytest.raises(VisionAgentError) as e:
        VisionAgent()
    # the message has to tell a caller where the data actually lives, not just "no"
    assert "iwcs_ledger" in str(e.value)


def test_raises_VisionAgentError_not_TypeError(monkeypatch):
    """The type is the whole point: the call sites only catch VisionAgentError."""
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    try:
        VisionAgent()
    except VisionAgentError:
        pass
    except TypeError:                       # the pre-fix behaviour, one layer down
        pytest.fail("TypeError escapes every call site's except clause")


def test_injected_client_bypasses_the_guard(monkeypatch):
    """Tests supply a fake client; that is the only supported way to run this
    agent on a box with no credential."""
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    assert VisionAgent(client=object()).client is not None


def test_configured_env_still_constructs(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-test")
    assert VisionAgent() is not None


def test_auth_token_alone_is_enough(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "tok-test")
    assert VisionAgent() is not None
