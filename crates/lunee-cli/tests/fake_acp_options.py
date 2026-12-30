"""An ACP agent with a model and a thinking level that only exists for the pro model.
`say: <text>` answers with the text."""

import json
import sys
import uuid


def emit(message):
    print(json.dumps({"jsonrpc": "2.0", **message}), flush=True)


def update(session, data):
    emit({"method": "session/update", "params": {"sessionId": session, "update": data}})


def config_options(model, effort):
    options = [{
        "id": "model",
        "name": "Model",
        "category": "model",
        "type": "select",
        "currentValue": model,
        "options": [{"value": "auto", "name": "Auto"}, {"value": "pro", "name": "Pro"}],
    }]
    if model == "pro":
        options.append({
            "id": "effortLevel",
            "name": "Effort",
            "category": "thought_level",
            "type": "select",
            "currentValue": effort,
            "options": [
                {"value": "low", "name": "Low"},
                {"value": "medium", "name": "Medium"},
                {"value": "high", "name": "High"},
            ],
        })
    return options


sessions = {}
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request or "method" not in request:
        continue
    method, params = request["method"], request.get("params", {})
    result = {}
    if method == "initialize":
        result = {"protocolVersion": 1, "agentCapabilities": {}}
    elif method == "session/new":
        session = str(uuid.uuid4())
        sessions[session] = ("auto", "medium")
        result = {"sessionId": session, "configOptions": config_options("auto", "medium")}
    elif method == "session/set_config_option":
        session = params["sessionId"]
        model, effort = sessions[session]
        config_id, value = params["configId"], params["value"]
        if config_id == "model" and value in ("auto", "pro"):
            model = value
        elif config_id == "effortLevel" and model == "pro" and value in ("low", "medium", "high"):
            effort = value
        else:
            emit({
                "id": request["id"],
                "error": {"code": -32602, "message": f"Invalid config option {config_id}={value}"},
            })
            continue
        sessions[session] = (model, effort)
        result = {"configOptions": config_options(model, effort)}
    elif method == "session/prompt":
        session = params["sessionId"]
        text = "".join(part.get("text", "") for part in params["prompt"])
        line_text = next((line for line in text.splitlines() if "say: " in line), text)
        answer = line_text.partition("say: ")[2] if "say: " in line_text else line_text
        update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": answer}})
        result = {"stopReason": "end_turn"}
    emit({"id": request["id"], "result": result})
