---
name: mcp-builder
description: Build a Model Context Protocol (MCP) server that gives agents tools — design the tools and their input schemas, write it with the official TypeScript SDK or the Python SDK, test it over stdio with a real tools/list and tools/call, and add it to a foldrun agent at a pinned version. Use when asked to make an MCP server, wrap an API or internal system as MCP tools, or connect a service to agents through MCP.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-11-30"
---

# Building an MCP server

An MCP server is a program that lists tools (name, description, JSON
Schema for the input) and runs them when a client calls. The model never
sees your code, only the list: **the names, descriptions and schemas are
the interface**, and they decide whether the tools get used well.

Before you build one, check whether it is needed: a plain HTTP API is
usually simpler as an `apis:` block or a script tool in foldrun; an
existing MCP server for the service may already exist (use it pinned).
Build a server when several agents or apps (Claude Desktop, Cursor,
`foldrun code`) should share the same tools.

## Design the tools first

- **One tool per task a person would name**, not one per endpoint:
  `find_customer(query)` beats `get_customers_page(offset, limit, filter)`.
  Few, well-chosen tools beat many thin ones.
- **Names** in `verb_noun` snake case (`create_invoice`, `search_orders`),
  unique and stable. Keep a prefix when the server joins others
  (`crm_search_contacts`).
- **Descriptions** say what it does, when to use it, what it returns, and
  any limit ("at most 50 results, newest first"). Each parameter gets its
  own description.
- **Schemas** are strict: required fields marked, enums for fixed choices,
  formats and ranges (`minimum`, `maxLength`), no free-form object where a
  few named fields will do.
- **Results** are for a model to read: short, the fields that matter,
  human-readable ids and dates. Paginate or truncate large answers and say
  so in the result. Offer structured output (JSON) when another program
  reads it.
- **Errors are results, not crashes.** A bad id returns a message that
  says what was wrong and how to fix the call; reserve exceptions for the
  server's own faults.
- **Mark the effect**: annotations `readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`, so a client can ask before a tool that
  changes things.
- **Secrets come from the environment** (`process.env.X`, `os.environ["X"]`),
  never from a tool argument or the code.

## Python (the official `mcp` SDK)

```yaml
runtime:
  packages: ["mcp==2.3.0"]
```

`mcp` 2.x names the high-level server `MCPServer`
(`mcp.server.mcpserver`); 1.x called it `FastMCP` (`mcp.server.fastmcp`).
Pin the major version you write for. The SDK is MIT.

```python file=server.py
"""Unit conversion over MCP (stdio). mcp 2.x."""
from typing import Literal

from mcp.server.mcpserver import MCPServer

mcp = MCPServer("units", instructions="Converts lengths and temperatures. Read-only, no network.")

FACTORS = {"m": 1.0, "km": 1000.0, "mi": 1609.344, "ft": 0.3048}
Unit = Literal["m", "km", "mi", "ft"]

@mcp.tool()
def convert_length(value: float, from_unit: Unit, to_unit: Unit) -> float:
    """Convert a length between metres (m), kilometres (km), miles (mi) and feet (ft)."""
    return value * FACTORS[from_unit] / FACTORS[to_unit]

@mcp.tool()
def celsius_to_fahrenheit(celsius: float) -> float:
    """Convert a temperature from degrees Celsius to degrees Fahrenheit."""
    return celsius * 9 / 5 + 32

if __name__ == "__main__":
    mcp.run()   # stdio. Never print() to stdout here: stdout is the protocol. Log to stderr.
```

The type hints become the input schema (a `Literal` becomes an enum) and
the docstring becomes the description. Return a dict or a Pydantic model
for structured output.

## TypeScript (`@modelcontextprotocol/sdk`)

```yaml
runtime:
  npm: ["@modelcontextprotocol/sdk@1.32.2", "zod@4.6.7"]
```

Both MIT. Packages declared under `runtime: npm:` reach a program through
`NODE_PATH`, which only `require` reads (an `import` ignores it), so the
server is CommonJS (`.cjs`). In a project with its own `package.json` and
`node_modules`, an ES module works the same way with `import`.

```js file=server.cjs
// Unit conversion over MCP (stdio). @modelcontextprotocol/sdk 1.x.
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = require("zod");

const FACTORS = { m: 1, km: 1000, mi: 1609.344, ft: 0.3048 };
const unit = z.enum(["m", "km", "mi", "ft"]).describe("m, km, mi or ft");

const server = new McpServer({ name: "units", version: "1.0.0" });

server.registerTool(
  "convert_length",
  {
    title: "Convert a length",
    description: "Convert a length between metres, kilometres, miles and feet.",
    inputSchema: { value: z.number().describe("the length to convert"), from_unit: unit, to_unit: unit },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ value, from_unit, to_unit }) => ({
    content: [{ type: "text", text: String((value * FACTORS[from_unit]) / FACTORS[to_unit]) }],
  }),
);

server.connect(new StdioServerTransport());   // log with console.error: stdout is the protocol
```

A tool that fails on bad input returns
`{ content: [{ type: "text", text: "no customer 42: search by name first" }], isError: true }`.
The SDK already refuses arguments that do not match the schema.

For a server reached over the network, both SDKs offer the Streamable HTTP
transport (`mcp.run(transport="streamable-http")`,
`StreamableHTTPServerTransport`); put authentication in front of it and
never expose a tool that changes things without it.

## Test it as a client would

Do not stop at "it starts". Talk to it over stdio: initialize, list the
tools, call one with good and bad arguments.

```python file=probe.py
"""python probe.py <command…> '<call as JSON>' — e.g. python probe.py python server.py '{"name": "...", "arguments": {}}'"""
import json, subprocess, sys

command, call = sys.argv[1:-1], json.loads(sys.argv[-1])
server = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

def send(message):
    server.stdin.write(json.dumps(message) + "\n")
    server.stdin.flush()

def result(want):
    for line in server.stdout:
        message = json.loads(line)
        if message.get("id") == want:
            if "error" in message:
                sys.exit(f"error: {message['error']}")
            return message["result"]
    sys.exit("the server closed stdout")

send({"jsonrpc": "2.0", "id": 1, "method": "initialize",
      "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "probe", "version": "0"}}})
hello = result(1)
print("server:", hello["serverInfo"], "protocol:", hello["protocolVersion"])
send({"jsonrpc": "2.0", "method": "notifications/initialized"})
send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
for tool in result(2)["tools"]:
    print("tool:", tool["name"], "-", tool.get("description", "(NO DESCRIPTION)"),
          "required:", tool["inputSchema"].get("required", []))
send({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": call})
answer = result(3)
print("isError:" if answer.get("isError") else "result:", json.dumps(answer["content"]))
server.stdin.close()
server.wait(timeout=10)
```

```sh
python probe.py python server.py '{"name": "convert_length", "arguments": {"value": 5, "from_unit": "km", "to_unit": "mi"}}'
python probe.py node server.cjs '{"name": "convert_length", "arguments": {"value": "five", "from_unit": "km", "to_unit": "mi"}}'
```

Check that every tool has a description, the required fields are right, a
good call answers and a bad one comes back as a readable error.

## Give it to a foldrun agent

As a tool in the project (`tools/units.md`), so any agent can grant it by
name:

```yaml
---
transport: mcp
name: units
description: Unit conversion
command: python3
args: [workspace/tools/units/server.py]
env:
  UNITS_API_KEY: ${UNITS_API_KEY}     # only if it needs a key: from the vault, never written here
---
```

and in the agent: `tools: [units]`, with the server's packages under its
`runtime:` and the key under its `secrets:`. Or inline in the agent itself,
the same fields under `mcpServers: { units: {…} }`. A server published to a
registry runs at a **fixed version**:
`command: npx`, `args: ["-y", "some-mcp-server@1.4.2"]`, or
`command: uvx`, `args: ["some-mcp-server==1.4.2"]`. `foldrun check` flags
an `npx`/`uvx` server with no version (`supply-chain/unpinned-mcp`),
because it would run whatever was published last.

A remote server is `url:` (Streamable HTTP) with `headers:`; bind its key to
the server's host (`foldrun secrets sites NAME host`) so the value never
enters the sandbox.

Then run `foldrun check`. Test the server itself with `probe.py` above;
on the hosted platform a `command:` server runs only inside a step's
sandbox (the Test button and `foldrun tool test` say so rather than start
it), so prove it there with a test run of an agent that grants it.
