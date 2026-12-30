"""An ACP agent that echoes its prompt. `delegate: <task>` hands the task to `lunee run` in a shell call."""

import json
import os
import subprocess
import sys
import uuid


def emit(message):
    print(json.dumps({"jsonrpc": "2.0", **message}), flush=True)


def update(session, data):
    emit({"method": "session/update", "params": {"sessionId": session, "update": data}})


def say(session, text):
    update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}})


for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request or "method" not in request:
        continue
    method, params = request["method"], request.get("params", {})
    result = {}
    if method == "initialize":
        result = {"protocolVersion": 1, "agentCapabilities": {}}
    elif method == "session/new":
        result = {"sessionId": str(uuid.uuid4())}
    elif method == "session/prompt":
        session = params["sessionId"]
        text = "".join(part.get("text", "") for part in params["prompt"])
        result = {"stopReason": "refusal" if text == "refuse" else "end_turn"}
        if text.startswith("delegate: "):
            task = text.removeprefix("delegate: ")
            command = f'lunee run helper "{task}"'
            call = {"toolCallId": "call-1", "title": command, "kind": "execute", "rawInput": {"command": command}}
            update(session, {"sessionUpdate": "tool_call", "status": "in_progress", **call})
            done = subprocess.run([os.environ["LUNEE_BIN"], "run", "helper", task], capture_output=True, text=True)
            output = done.stderr + done.stdout
            update(session, {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call-1",
                "status": "completed" if done.returncode == 0 else "failed",
                "content": [{"type": "content", "content": {"type": "text", "text": output}}],
            })
            say(session, "Helper said: " + done.stdout.strip())
        else:
            say(session, "echo ")
            say(session, text)
    elif method not in ("session/close", "session/set_mode"):
        emit({"id": request["id"], "error": {"code": -32601, "message": method}})
        continue
    emit({"id": request["id"], "result": result})
