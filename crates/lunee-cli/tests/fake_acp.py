"""An ACP agent that echoes its prompt. `delegate: <task>` hands the task to `lunee run` in a shell call.
`say: <text>` answers with the text, `slow: <text>` does so after a second. `\\n` stands for a line break, `\\a` for `@`."""

import json
import os
import re
import subprocess
import sys
import time
import uuid


STORE = os.environ.get("FAKE_ACP_STORE")


def emit(message):
    print(json.dumps({"jsonrpc": "2.0", **message}), flush=True)


def update(session, data):
    emit({"method": "session/update", "params": {"sessionId": session, "update": data}})


def keep(session, role, text):
    """With FAKE_ACP_STORE set, sessions can be loaded again, without times."""
    if STORE:
        with open(os.path.join(STORE, session), "a") as file:
            file.write(json.dumps([role, text]) + "\n")


def say(session, text):
    keep(session, "agent", text)
    update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}})


for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request or "method" not in request:
        continue
    method, params = request["method"], request.get("params", {})
    result = {}
    if method == "initialize":
        result = {"protocolVersion": 1, "agentCapabilities": {"loadSession": True} if STORE else {}}
    elif method == "session/new":
        result = {"sessionId": str(uuid.uuid4())}
    elif method == "session/load" and STORE:
        with open(os.path.join(STORE, params["sessionId"])) as file:
            for role, text in map(json.loads, file):
                chunk = {"sessionUpdate": f"{role}_message_chunk", "content": {"type": "text", "text": text}}
                update(params["sessionId"], chunk)
    elif method == "session/prompt":
        session = params["sessionId"]
        text = "".join(part.get("text", "") for part in params["prompt"])
        keep(session, "user", text)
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
        elif "split: " in text.split("\n\n[Lunee team context]", 1)[0]:
            line = next(line for line in text.split("\n\n[Lunee team context]", 1)[0].splitlines() if "split: " in line)
            _, _, answers = line.partition("split: ")
            for answer in answers.split("|"):
                text_out = re.sub(r"\\(.)", lambda found: {"n": "\n", "a": "@"}.get(found[1], found[1]), answer)
                keep(session, "agent", text_out)
                update(session, {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": f"split-{uuid.uuid4()}",
                    "content": {"type": "text", "text": text_out},
                })
        elif "say: " in text or "slow: " in text:
            line = next(line for line in text.splitlines() if "say: " in line or "slow: " in line)
            command, _, answer = line.partition(": ")
            if command.endswith("slow"):
                time.sleep(1)
            say(session, re.sub(r"\\(.)", lambda found: {"n": "\n", "a": "@"}.get(found[1], found[1]), answer))
        else:
            say(session, "echo ")
            say(session, text)
    elif method not in ("session/close", "session/set_mode"):
        emit({"id": request["id"], "error": {"code": -32601, "message": method}})
        continue
    emit({"id": request["id"], "result": result})
